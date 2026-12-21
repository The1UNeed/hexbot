//! What one WebSocket connection writes, and how it survives a bad link.
//!
//! A connection used to write every frame in turn and wait for each: one
//! large answer on a slow link held back every event, answer and ping behind
//! it, and a client that fell 2048 events behind was closed. Three things
//! replace that, all negotiated in the socket's address so older apps see no
//! change (`DESIGN.md, "Architecture"`, "Connection"):
//!
//! - an [`Outbox`] the connection fills without waiting. While the link is
//!   slow, text the bot streams collects into fewer frames; a large frame
//!   goes as pieces, compressed, so the client sees it arrive; an answer the
//!   client asked for in the background waits behind everything else.
//! - [`Replies`], the answers to requests that carry a key, kept briefly so a
//!   client that lost its socket can ask again without the request running
//!   twice.
//! - resuming: a client names the last event it saw and gets the rest
//!   (`EventHub::since_all`), instead of reading everything again.

use axum::extract::ws::Message;
use futures_util::{Sink, SinkExt};
use serde_json::Value;
use std::{
    collections::{HashMap, VecDeque},
    future::poll_fn,
    io::Write,
    sync::{Arc, Mutex},
    task::Poll,
    time::{Duration, Instant},
};
use tokio::sync::watch;

/// One piece of a large frame.
const PIECE: usize = 16 * 1024;
/// Frames at least this large go as pieces.
const LARGE: usize = 32 * 1024;
/// Most lists, short histories and visuals fit in a single message, but are
/// already worth compressing over a remote link.
const COMPRESS_FROM: usize = 1024;
/// Background bytes sent and not yet reported received. It bounds how long a
/// background answer can hold up anything else: this much, at the link's speed.
const BACKGROUND_WINDOW: u64 = 256 * 1024;
/// A client that says nothing for this long gets the next window anyway: a
/// lost report must not leave an answer waiting forever.
const BACKGROUND_PATIENCE: Duration = Duration::from_secs(15);
/// While background answers wait, they get one piece for every this much
/// the main lane sends, so a read the app is now waiting on, such as a chat
/// opened while it was being fetched ahead, never stalls behind a busy link.
const BACKGROUND_SHARE: usize = 4 * PIECE;
/// A client this far behind on events is closed and resumes from the event log.
const EVENT_BACKLOG: usize = 32 * 1024 * 1024;
/// While this much of answers waits to be written, no further request is
/// read: a client that asks without reading is slowed down, as it always was.
const ANSWER_BACKLOG: usize = 64 * 1024 * 1024;
/// Streamed text collects into one frame up to this size.
const MERGED_TEXT: usize = 64 * 1024;
/// The first byte of a binary message that carries one piece of a frame.
const PIECE_KIND: u8 = 1;
const LAST: u8 = 1;
const GZIP: u8 = 2;
/// A piece the client counts and reports back (`gateway.received`).
const BACKGROUND: u8 = 4;
/// Bytes in flight before the client's read rate is known: enough to start
/// quickly on a fast link, little enough to sit behind on a slow one.
const WINDOW_START: usize = 64 * 1024;
/// Bytes in flight however slow the link: a few frames.
const WINDOW_MIN: usize = 16 * 1024;
const WINDOW_MAX: usize = 16 * 1024 * 1024;
/// The least free window worth sending into.
const WINDOW_GAP: usize = 8 * 1024;
/// How much queue beyond the round trip the window allows.
const QUEUE_TIME: Duration = Duration::from_millis(500);
/// How long one rate sample spans.
const RATE_SPAN: Duration = Duration::from_millis(1000);
/// The shortest round trip is forgotten this often, so a changed route counts.
const RTT_SPAN: Duration = Duration::from_secs(10);
/// How long a lone streamed delta waits for the next tokens to join it.
/// On compact links the first text of each message goes immediately.
const DELTA_HOLD: Duration = Duration::from_millis(50);

/// What the client's read reports (`gateway.ack`) say about the link.
///
/// The socket alone cannot say the link is slow: the kernel's buffers, a
/// proxy or Hex Connect's tunnel take everything at once and hold it for
/// the slow part of the path, so nothing waits in the outbox and streamed
/// text goes one token per frame. A client that reports how many messages
/// it has read lets the daemon keep about half a second in flight beyond the
/// round trip, from the rate the client reads at; the rest waits here, where
/// text merges. A client that never reports is never held back.
#[derive(Default)]
struct Flow {
    enabled: bool,
    /// Data messages (text and binary) handed to the socket so far.
    sent: u64,
    /// (message number, bytes, when) of each message not yet acknowledged.
    unacked: VecDeque<(u64, usize, Instant)>,
    unacked_bytes: usize,
    /// Bytes acknowledged since `rate_since`, and the last full span's rate.
    delivered: usize,
    rate_since: Option<Instant>,
    rate: f64,
    min_rtt: Option<(Duration, Instant)>,
}
impl Flow {
    fn window(&self) -> usize {
        if self.rate == 0.0 {
            return WINDOW_START;
        }
        let rtt = self.min_rtt.map_or(Duration::ZERO, |(rtt, _)| rtt);
        let bytes = self.rate * (rtt + QUEUE_TIME).as_secs_f64();
        (bytes as usize).clamp(WINDOW_MIN, WINDOW_MAX)
    }
    /// One message may always be in flight, however large. Otherwise send
    /// only once a useful part of the window is free: sending into every gap
    /// an acknowledgement frees would send each token on its own again.
    fn open(&self) -> bool {
        let window = self.window();
        !self.enabled
            || self.unacked.is_empty()
            || window.saturating_sub(self.unacked_bytes) >= (window / 2).min(WINDOW_GAP)
    }
    fn sent(&mut self, bytes: usize, now: Instant) {
        self.sent += 1;
        self.unacked.push_back((self.sent, bytes, now));
        self.unacked_bytes += bytes;
        // A client that never reports keeps only a short record.
        while !self.enabled && self.unacked.len() > 1024 {
            if let Some((_, old, _)) = self.unacked.pop_front() {
                self.unacked_bytes -= old;
            }
        }
    }
    /// The client has read `count` messages.
    fn ack(&mut self, count: u64, now: Instant) {
        self.enabled = true;
        let since = *self.rate_since.get_or_insert(now);
        while let Some(&(number, bytes, at)) = self.unacked.front() {
            if number > count {
                break;
            }
            self.unacked.pop_front();
            self.unacked_bytes -= bytes;
            self.delivered += bytes;
            let rtt = now - at;
            match self.min_rtt {
                Some((best, measured)) if best <= rtt && now - measured < RTT_SPAN => {}
                _ => self.min_rtt = Some((rtt, now)),
            }
        }
        let span = now - since;
        if span >= RATE_SPAN {
            let rate = self.delivered as f64 / span.as_secs_f64();
            // A busy link shows its rate; a quiet one only shows how little
            // there was to send, so the window shrinks slowly.
            self.rate = if rate >= self.rate {
                rate
            } else {
                self.rate * 0.5 + rate * 0.5
            };
            self.delivered = 0;
            self.rate_since = Some(now);
        }
    }
}

/// What the client said it understands, from the socket's address.
#[derive(Clone, Debug, Default, PartialEq)]
pub(super) struct Link {
    /// Large frames may go as pieces (`v=2`).
    pub pieces: bool,
    /// Pieces may be gzip (`gz=1`).
    pub gzip: bool,
    /// Consecutive deltas may reuse the preceding message's fields.
    compact: bool,
    /// The process and the last event this client saw (`resume=<epoch>.<seq>`).
    pub resume: Option<(String, u64)>,
}
impl Link {
    pub fn from_query(query: &HashMap<String, String>) -> Self {
        let pieces = query.get("v").is_some_and(|v| v == "2");
        Self {
            pieces,
            gzip: pieces && query.get("gz").is_some_and(|v| v == "1"),
            compact: pieces && query.get("delta").is_some_and(|v| v == "1"),
            resume: query
                .get("resume")
                .filter(|_| pieces)
                .and_then(|value| value.rsplit_once('.'))
                .and_then(|(epoch, seq)| Some((epoch.to_owned(), seq.parse().ok()?))),
        }
    }
}

/// A frame ready to write.
pub(super) enum Encoded {
    Text(String),
    Pieces { bytes: Vec<u8>, gzip: bool },
}
impl Encoded {
    fn len(&self) -> usize {
        match self {
            Self::Text(text) => text.len(),
            Self::Pieces { bytes, .. } => bytes.len(),
        }
    }
}
fn encode_text(text: String, link: &Link) -> Encoded {
    if !link.pieces || text.len() < COMPRESS_FROM {
        return Encoded::Text(text);
    }
    if link.gzip {
        // Fast compression: JSON history shrinks to about a fifth, and the
        // link, not the processor, is what a far client waits for.
        let mut gzip = flate2::write::GzEncoder::new(
            Vec::with_capacity(text.len() / 4),
            flate2::Compression::new(3),
        );
        if gzip.write_all(text.as_bytes()).is_ok()
            && let Ok(bytes) = gzip.finish()
            && bytes.len() + 6 < text.len()
        {
            return Encoded::Pieces { bytes, gzip: true };
        }
    }
    if text.len() < LARGE {
        return Encoded::Text(text);
    }
    Encoded::Pieces {
        bytes: text.into_bytes(),
        gzip: false,
    }
}
/// Serialises a frame for this client. A large one is compressed off the
/// async threads, since many arrive together when an app starts.
pub(super) async fn encode(frame: Value, link: Link) -> Encoded {
    let text = format!("{frame}\n");
    if !link.pieces || !link.gzip || text.len() < COMPRESS_FROM {
        return encode_text(text, &link);
    }
    tokio::task::spawn_blocking(move || encode_text(text, &link))
        .await
        .unwrap_or_else(|_| Encoded::Text(String::new()))
}

struct Pieces {
    id: u32,
    bytes: Vec<u8>,
    sent: usize,
    gzip: bool,
    background: bool,
    /// An event with a large payload, counted with the events that wait.
    event: bool,
}
impl Pieces {
    fn next(&mut self) -> (Message, usize) {
        let end = (self.sent + PIECE).min(self.bytes.len());
        let last = end == self.bytes.len();
        let mut message = Vec::with_capacity(6 + end - self.sent);
        message.push(PIECE_KIND);
        message.push(
            if last { LAST } else { 0 }
                | if self.gzip { GZIP } else { 0 }
                | if self.background { BACKGROUND } else { 0 },
        );
        message.extend_from_slice(&self.id.to_be_bytes());
        message.extend_from_slice(&self.bytes[self.sent..end]);
        let size = end - self.sent;
        self.sent = end;
        (Message::Binary(message.into()), size)
    }
    fn done(&self) -> bool {
        self.sent == self.bytes.len()
    }
}
enum Item {
    /// An event still waiting, so later text for the same message can join
    /// it, and when it was queued.
    Event(Value, usize, Instant),
    Text(String),
    Pieces(Pieces),
}

/// Everything a connection still has to write, in the order it goes.
pub(super) struct Outbox {
    link: Link,
    /// Last full delta sent to this socket. Reconnects always start fresh.
    delta: Option<Value>,
    /// Pings and their answers: before everything, since they carry no order.
    urgent: VecDeque<Message>,
    /// Events and answers, in the order they happened.
    main: VecDeque<Item>,
    /// Answers the client asked for in the background, a piece at a time
    /// whenever nothing else waits.
    background: VecDeque<Pieces>,
    streams: u32,
    /// Bytes of events, and of answers, not yet handed to the socket.
    events_waiting: usize,
    answers_waiting: usize,
    background_sent: u64,
    background_received: u64,
    /// When the last background piece went out or the last report came in.
    background_moved: Instant,
    /// Bytes the main lane sent since the last background piece.
    main_since_background: usize,
    flushing: bool,
    flow: Flow,
    hold: Duration,
    /// The connection stopped reading, so read reports cannot arrive: the
    /// window must not wait for them.
    paused: bool,
}
impl Outbox {
    pub fn new(link: Link) -> Self {
        Self {
            link,
            delta: None,
            urgent: VecDeque::new(),
            main: VecDeque::new(),
            background: VecDeque::new(),
            streams: 0,
            events_waiting: 0,
            answers_waiting: 0,
            background_sent: 0,
            background_received: 0,
            background_moved: Instant::now(),
            main_since_background: 0,
            flushing: false,
            flow: Flow::default(),
            hold: DELTA_HOLD,
            paused: false,
        }
    }
    pub fn urgent(&mut self, message: Message) {
        self.urgent.push_back(message);
    }
    /// One event. Text a bot streams joins the event before it while that one
    /// still waits: on a fast link nothing waits and nothing changes, on a
    /// slow one a hundred words go as one frame.
    pub fn event(&mut self, frame: &Value) {
        if let Some(Item::Event(waiting, size, _)) = self.main.back_mut()
            && let Some(added) = merge(waiting, frame)
        {
            *size += added;
            self.events_waiting += added;
            return;
        }
        // Streamed text is counted by its text, as merges add to it; anything
        // else, a tool's result say, by all of it.
        let size = crate::events::delta_text(frame)
            .map_or_else(|| frame.to_string().len(), |text| text.len() + 256);
        self.events_waiting += size;
        self.main
            .push_back(Item::Event(frame.clone(), size, Instant::now()));
    }
    /// `gateway.ack`: the client has read `count` data messages.
    pub fn latency(&self) -> Option<Duration> {
        self.flow.min_rtt.map(|(rtt, _)| rtt)
    }
    pub fn ack(&mut self, count: u64) {
        self.flow.ack(count, Instant::now());
    }
    /// A data message went to the socket another way (a request to this
    /// app's computer), so the client's count includes it.
    pub fn sent_elsewhere(&mut self, bytes: usize) {
        self.flow.sent(bytes, Instant::now());
    }
    /// Whether the connection has stopped reading from the client.
    pub fn set_paused(&mut self, paused: bool) {
        self.paused = paused;
    }
    /// When a lone streamed delta, held for the next tokens, is due to go.
    pub fn held_until(&self) -> Option<Instant> {
        match (self.urgent.is_empty(), self.main.len(), self.main.front()) {
            (true, 1, Some(Item::Event(frame, _, since)))
                if crate::events::delta_text(frame).is_some()
                    && (!self.link.compact || self.continues_delta(frame)) =>
            {
                Some(*since + self.hold)
            }
            _ => None,
        }
    }
    fn window_open(&self) -> bool {
        self.paused || self.flow.open()
    }
    fn main_open(&self) -> bool {
        !self.main.is_empty()
            && self.window_open()
            && self.held_until().is_none_or(|due| due <= Instant::now())
    }
    /// An answer to a request. One asked for in the background never holds
    /// back an event or another answer.
    pub fn reply(&mut self, encoded: Encoded, background: bool) {
        self.answers_waiting += encoded.len();
        match encoded {
            Encoded::Pieces { bytes, gzip } if background => {
                let pieces = self.pieces(bytes, gzip, true, false);
                self.background.push_back(pieces);
            }
            Encoded::Pieces { bytes, gzip } => {
                let pieces = self.pieces(bytes, gzip, false, false);
                self.main.push_back(Item::Pieces(pieces));
            }
            Encoded::Text(text) => self.main.push_back(Item::Text(text)),
        }
    }
    /// The client's count of background bytes it has received.
    pub fn received(&mut self, bytes: u64) {
        self.background_received = self
            .background_received
            .max(bytes.min(self.background_sent));
        self.background_moved = Instant::now();
    }
    /// True once the client is too far behind on events to keep queueing
    /// for. Answers never count: a large one is not a slow client.
    pub fn overloaded(&self) -> bool {
        self.events_waiting > EVENT_BACKLOG
    }
    /// False while so much of answers waits that asking for more must wait too.
    pub fn takes_requests(&self) -> bool {
        self.answers_waiting <= ANSWER_BACKLOG
    }
    pub fn pending(&self) -> bool {
        self.flushing || self.has_next()
    }
    fn pieces(&mut self, bytes: Vec<u8>, gzip: bool, background: bool, event: bool) -> Pieces {
        self.streams = self.streams.wrapping_add(1);
        Pieces {
            id: self.streams,
            bytes,
            sent: 0,
            gzip,
            background,
            event,
        }
    }
    fn written(&mut self, size: usize, event: bool) {
        let waiting = if event {
            &mut self.events_waiting
        } else {
            &mut self.answers_waiting
        };
        *waiting = waiting.saturating_sub(size);
    }
    fn background_open(&self) -> bool {
        !self.background.is_empty()
            && self.window_open()
            // Nor do background reports arrive while nothing is read.
            && (self.paused
                || self.background_sent - self.background_received < BACKGROUND_WINDOW
                || self.background_moved.elapsed() > BACKGROUND_PATIENCE)
    }
    fn has_next(&self) -> bool {
        !self.urgent.is_empty() || self.main_open() || self.background_open()
    }
    /// The next message to write, counted when the client counts it.
    fn next(&mut self) -> Option<Message> {
        let message = self.take()?;
        let bytes = match &message {
            Message::Text(text) => Some(text.len()),
            Message::Binary(bytes) => Some(bytes.len()),
            _ => None,
        };
        if let Some(bytes) = bytes {
            self.flow.sent(bytes, Instant::now());
        }
        Some(message)
    }
    fn take(&mut self) -> Option<Message> {
        if let Some(message) = self.urgent.pop_front() {
            return Some(message);
        }
        if !self.main_open()
            || (self.main_since_background >= BACKGROUND_SHARE && self.background_open())
        {
            return self.take_background();
        }
        match self.main.pop_front() {
            Some(Item::Text(text)) => {
                self.written(text.len(), false);
                self.main_sent(text.len());
                return Some(Message::Text(text.into()));
            }
            Some(Item::Event(frame, size, _)) => {
                self.written(size, true);
                self.main_sent(size);
                let text = self.event_text(frame);
                return match encode_text(text, &self.link) {
                    Encoded::Text(text) => Some(Message::Text(text.into())),
                    // An event with a large payload, such as a tool's output.
                    Encoded::Pieces { bytes, gzip } => {
                        self.events_waiting += bytes.len();
                        let pieces = self.pieces(bytes, gzip, false, true);
                        self.main.push_front(Item::Pieces(pieces));
                        self.take()
                    }
                };
            }
            Some(Item::Pieces(mut pieces)) => {
                let (message, size) = pieces.next();
                self.written(size, pieces.event);
                self.main_sent(size);
                if !pieces.done() {
                    self.main.push_front(Item::Pieces(pieces));
                }
                return Some(message);
            }
            None => {}
        }
        self.take_background()
    }
    fn continues_delta(&self, frame: &Value) -> bool {
        self.delta
            .as_ref()
            .is_some_and(|base| crate::events::same_message(base, frame))
    }
    /// Only the wire form changes. The replay log retains the full event, so
    /// a replacement socket needs no previous state to continue from a seq.
    fn event_text(&mut self, frame: Value) -> String {
        if self.link.compact
            && let Some(text) = crate::events::delta_text(&frame)
        {
            if self.continues_delta(&frame) {
                let seq = &frame["params"]["seq"];
                return format!(
                    "{}\n",
                    serde_json::json!({
                        "jsonrpc":"2.0", "method":"delta", "params":{"seq":seq,"text":text}
                    })
                );
            }
            let full = format!("{frame}\n");
            self.delta = Some(frame);
            return full;
        }
        self.delta = None;
        format!("{frame}\n")
    }
    /// Counts what the main lane sent while background answers wait.
    fn main_sent(&mut self, size: usize) {
        if !self.background.is_empty() {
            self.main_since_background += size;
        }
    }
    fn take_background(&mut self) -> Option<Message> {
        if !self.background_open() {
            return None;
        }
        self.main_since_background = 0;
        // Background answers take turns, so a short one is not stuck behind a long one.
        let mut pieces = self.background.pop_front()?;
        if self.background_sent - self.background_received >= BACKGROUND_WINDOW {
            // Nothing was reported for too long: start a new window.
            self.background_received = self.background_sent;
        }
        let (message, size) = pieces.next();
        self.written(size, false);
        self.background_sent += size as u64;
        self.background_moved = Instant::now();
        if !pieces.done() {
            self.background.push_back(pieces);
        }
        Some(message)
    }
    /// Writes what waits, until nothing does or the socket fails. Dropping
    /// this future loses nothing: what was not handed to the socket stays queued.
    pub async fn drive<S>(&mut self, sink: &mut S) -> Result<(), ()>
    where
        S: Sink<Message> + Unpin,
    {
        poll_fn(|cx| {
            while self.has_next() {
                match sink.poll_ready_unpin(cx) {
                    Poll::Ready(Ok(())) => {
                        let Some(message) = self.next() else { break };
                        if sink.start_send_unpin(message).is_err() {
                            return Poll::Ready(Err(()));
                        }
                        self.flushing = true;
                    }
                    Poll::Ready(Err(_)) => return Poll::Ready(Err(())),
                    Poll::Pending => return Poll::Pending,
                }
            }
            match sink.poll_flush_unpin(cx) {
                Poll::Ready(Ok(())) => {
                    self.flushing = false;
                    Poll::Ready(Ok(()))
                }
                Poll::Ready(Err(_)) => Poll::Ready(Err(())),
                Poll::Pending => Poll::Pending,
            }
        })
        .await
    }
}
/// Adds `next`'s text to `waiting` when both are the same message's streamed
/// text. Answers the bytes added.
fn merge(waiting: &mut Value, next: &Value) -> Option<usize> {
    let (a, b) = (&waiting["params"], &next["params"]);
    if !matches!(
        a["type"].as_str(),
        Some("message.delta" | "reasoning.delta")
    ) || a["type"] != b["type"]
        || a["session_id"] != b["session_id"]
    {
        return None;
    }
    let (held, more) = (a["payload"].as_object()?, b["payload"].as_object()?);
    let (text, added) = (held.get("text")?.as_str()?, more.get("text")?.as_str()?);
    // Anything else the two carry, such as the message they belong to, must agree.
    if text.len() + added.len() > MERGED_TEXT
        || held.len() != more.len()
        || held
            .iter()
            .any(|(key, value)| key != "text" && more.get(key) != Some(value))
    {
        return None;
    }
    let joined = format!("{text}{added}");
    let size = added.len();
    waiting["params"]["payload"]["text"] = Value::String(joined);
    // The client keeps the newest position it saw; the joined frame is both.
    waiting["params"]["seq"] = b["seq"].clone();
    Some(size)
}

/// Requests whose answer belongs to the connection that asked, so a client
/// that reconnects must ask again.
pub(super) fn connection_scoped(method: &str) -> bool {
    matches!(
        method,
        "hexbot.files.read"
            | "hexbot.files.thumbnail"
            | "hexbot.devices.routes"
            | "hexbot.computers.attach"
            | "hexbot.computers.reply"
            | "hexbot.apps.report"
            | "hexbot.apps.list"
            | "hexbot.devices.list"
            | "gateway.ping"
    )
}

/// An answer larger than this is not kept: it is a read, and reads run again.
const KEPT_REPLY: usize = 256 * 1024;
const KEPT_BYTES: usize = 16 * 1024 * 1024;
const KEPT_FOR: Duration = Duration::from_secs(180);
type ReplyKey = (String, String);
type Shared = watch::Receiver<Option<Arc<Value>>>;
enum Kept {
    Running(Shared),
    Done(Arc<Value>),
}
#[derive(Default)]
struct Keeping {
    entries: HashMap<ReplyKey, Kept>,
    done: VecDeque<(ReplyKey, Instant, usize)>,
    bytes: usize,
}
impl Keeping {
    fn expire(&mut self, now: Instant) {
        while let Some((_, at, _)) = self.done.front()
            && (now.duration_since(*at) > KEPT_FOR || self.bytes > KEPT_BYTES)
        {
            let (key, _, size) = self.done.pop_front().unwrap();
            self.bytes -= size;
            if matches!(self.entries.get(&key), Some(Kept::Done(_))) {
                self.entries.remove(&key);
            }
        }
    }
}
/// Answers to requests that carried a key, by device. A client whose socket
/// dropped sends its unanswered requests again under the same keys: one that
/// already ran answers from here, one still running is waited for, and only
/// one the daemon never saw runs.
#[derive(Default)]
pub(super) struct Replies(Mutex<Keeping>);
pub(super) enum Begin {
    /// It already ran: this is what it answered.
    Done(Arc<Value>),
    /// It is running for an earlier connection.
    Wait(Shared),
    /// It has not run: run it, then `finish`.
    Run(Running),
}
pub(super) struct Running {
    replies: Arc<Replies>,
    key: ReplyKey,
    answer: watch::Sender<Option<Arc<Value>>>,
    finished: bool,
}
impl Replies {
    pub fn begin(self: &Arc<Self>, device: &str, key: &str) -> Begin {
        let mut keeping = self.0.lock().unwrap_or_else(|e| e.into_inner());
        keeping.expire(Instant::now());
        let key = (device.to_owned(), key.to_owned());
        match keeping.entries.get(&key) {
            Some(Kept::Done(reply)) => return Begin::Done(reply.clone()),
            // A sender that is gone was cancelled with its connection.
            Some(Kept::Running(shared)) if shared.has_changed().is_ok() => {
                return Begin::Wait(shared.clone());
            }
            _ => {}
        }
        let (answer, shared) = watch::channel(None);
        keeping.entries.insert(key.clone(), Kept::Running(shared));
        Begin::Run(Running {
            replies: self.clone(),
            key,
            answer,
            finished: false,
        })
    }
}
impl Running {
    pub fn finish(mut self, reply: &Value) {
        self.finished = true;
        let reply = Arc::new(reply.clone());
        let mut keeping = self.replies.0.lock().unwrap_or_else(|e| e.into_inner());
        let mut budget = KEPT_REPLY;
        if fits(&reply, &mut budget) {
            let size = KEPT_REPLY - budget;
            keeping
                .entries
                .insert(self.key.clone(), Kept::Done(reply.clone()));
            keeping
                .done
                .push_back((self.key.clone(), Instant::now(), size));
            keeping.bytes += size;
            keeping.expire(Instant::now());
        } else {
            keeping.entries.remove(&self.key);
        }
        drop(keeping);
        // Whoever waited gets it either way.
        let _ = self.answer.send(Some(reply));
    }
}
impl Drop for Running {
    fn drop(&mut self) {
        if !self.finished {
            // Cancelled with its connection: whoever waits runs it instead.
            let mut keeping = self.replies.0.lock().unwrap_or_else(|e| e.into_inner());
            if matches!(keeping.entries.get(&self.key), Some(Kept::Running(_))) {
                keeping.entries.remove(&self.key);
            }
        }
    }
}
/// Whether `value` serialises within `budget` bytes, without serialising it.
fn fits(value: &Value, budget: &mut usize) -> bool {
    let cost = match value {
        Value::Null | Value::Bool(_) => 5,
        Value::Number(_) => 20,
        Value::String(text) => text.len() + 2,
        Value::Array(items) => {
            return spend(budget, 2 + items.len()) && items.iter().all(|item| fits(item, budget));
        }
        Value::Object(fields) => {
            return spend(budget, 2 + fields.len() * 2)
                && fields
                    .iter()
                    .all(|(key, item)| spend(budget, key.len() + 2) && fits(item, budget));
        }
    };
    spend(budget, cost)
}
fn spend(budget: &mut usize, cost: usize) -> bool {
    match budget.checked_sub(cost) {
        Some(left) => {
            *budget = left;
            true
        }
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    /// An outbox that sends a lone delta at once, for tests about order.
    fn unheld(link: Link) -> Outbox {
        let mut outbox = Outbox::new(link);
        outbox.hold = Duration::ZERO;
        outbox
    }

    fn delta(seq: u64, text: &str, message: &str) -> Value {
        json!({"jsonrpc":"2.0","method":"event","params":{"type":"message.delta","session_id":"s","seq":seq,"payload":{"text":text,"message_id":message}}})
    }
    fn link(pieces: bool, gzip: bool) -> Link {
        Link {
            pieces,
            gzip,
            compact: false,
            resume: None,
        }
    }
    fn texts(outbox: &mut Outbox) -> Vec<Value> {
        std::iter::from_fn(|| outbox.next())
            .map(|message| match message {
                Message::Text(text) => serde_json::from_str(text.as_str()).unwrap(),
                other => panic!("not text: {other:?}"),
            })
            .collect()
    }
    /// Puts pieces back together the way the client does.
    fn assemble(messages: Vec<Message>) -> Vec<(u32, Value)> {
        let mut parts: HashMap<u32, Vec<u8>> = HashMap::new();
        let mut whole = Vec::new();
        for message in messages {
            let Message::Binary(bytes) = message else {
                panic!("not a piece: {message:?}")
            };
            assert_eq!(bytes[0], PIECE_KIND);
            let id = u32::from_be_bytes(bytes[2..6].try_into().unwrap());
            assert!(bytes.len() - 6 <= PIECE);
            let part = parts.entry(id).or_default();
            part.extend_from_slice(&bytes[6..]);
            if bytes[1] & LAST != 0 {
                let data = parts.remove(&id).unwrap();
                let text = if bytes[1] & GZIP != 0 {
                    let mut text = String::new();
                    std::io::Read::read_to_string(
                        &mut flate2::read::GzDecoder::new(data.as_slice()),
                        &mut text,
                    )
                    .unwrap();
                    text
                } else {
                    String::from_utf8(data).unwrap()
                };
                whole.push((id, serde_json::from_str(&text).unwrap()));
            }
        }
        assert!(parts.is_empty());
        whole
    }
    #[test]
    fn the_address_says_what_a_client_understands() {
        let query = |pairs: &[(&str, &str)]| {
            Link::from_query(
                &pairs
                    .iter()
                    .map(|(key, value)| ((*key).to_owned(), (*value).to_owned()))
                    .collect(),
            )
        };
        assert_eq!(query(&[("ticket", "t")]), Link::default());
        assert_eq!(query(&[("v", "2")]), link(true, false));
        assert_eq!(query(&[("v", "2"), ("gz", "1")]), link(true, true));
        // An app from before pieces never gets them, whatever else it says.
        assert_eq!(query(&[("gz", "1"), ("resume", "abc.7")]), Link::default());
        assert_eq!(
            query(&[("v", "2"), ("resume", "abc.def.42")]).resume,
            Some(("abc.def".into(), 42))
        );
        assert_eq!(query(&[("v", "2"), ("resume", "abc")]).resume, None);
        assert_eq!(query(&[("v", "2"), ("resume", "abc.x")]).resume, None);
    }
    #[test]
    fn streamed_text_waiting_on_a_slow_link_goes_as_one_frame() {
        let mut outbox = unheld(link(false, false));
        outbox.event(&delta(1, "Hel", "m1"));
        outbox.event(&delta(2, "lo ", "m1"));
        outbox.event(&delta(3, "there", "m1"));
        // Another message's text, and anything that is not text, stay apart and in order.
        outbox.event(&delta(4, "Next", "m2"));
        outbox.event(&json!({"jsonrpc":"2.0","method":"event","params":{"type":"message.complete","session_id":"s","seq":5,"payload":{"text":"Next"}}}));
        outbox.event(&delta(6, "After", "m2"));
        let frames = texts(&mut outbox);
        assert_eq!(frames.len(), 4);
        assert_eq!(frames[0]["params"]["payload"]["text"], "Hello there");
        assert_eq!(frames[0]["params"]["seq"], 3);
        assert_eq!(frames[0]["params"]["payload"]["message_id"], "m1");
        assert_eq!(frames[1]["params"]["payload"]["text"], "Next");
        assert_eq!(frames[2]["params"]["type"], "message.complete");
        assert_eq!(frames[3]["params"]["payload"]["text"], "After");
        assert_eq!(outbox.events_waiting, 0);
        assert!(!outbox.pending());
    }
    #[test]
    fn text_already_handed_to_the_socket_is_never_changed() {
        let mut outbox = unheld(link(false, false));
        outbox.event(&delta(1, "a", "m1"));
        let first = texts(&mut outbox);
        outbox.event(&delta(2, "b", "m1"));
        let second = texts(&mut outbox);
        assert_eq!(first[0]["params"]["payload"]["text"], "a");
        assert_eq!(second[0]["params"]["payload"]["text"], "b");
    }
    #[test]
    fn compact_text_is_opt_in_and_scoped_to_one_message_on_one_socket() {
        let link = Link::from_query(&HashMap::from([
            ("v".into(), "2".into()),
            ("delta".into(), "1".into()),
        ]));
        let mut out = unheld(link.clone());
        let send = |out: &mut Outbox, event: &Value| {
            out.event(event);
            texts(out).pop().unwrap()
        };
        let first = delta(1, "First", "m");
        assert_eq!(send(&mut out, &first), first);
        let next = delta(2, " 你好", "m");
        assert_eq!(
            send(&mut out, &next),
            json!({"jsonrpc":"2.0","method":"delta","params":{"seq":2,"text":" 你好"}})
        );
        let mut other = delta(3, "Other", "m");
        other["params"]["session_id"] = json!("other");
        assert_eq!(send(&mut out, &other), other);
        let mut different = delta(4, "Private", "m");
        different["params"]["session_id"] = json!("other");
        different["params"]["type"] = json!("reasoning.delta");
        assert_eq!(send(&mut out, &different), different);
        let mut resumed = unheld(link);
        assert_eq!(send(&mut resumed, &next), next);
    }
    #[test]
    fn a_large_answer_goes_as_compressed_pieces_only_to_a_client_that_takes_them() {
        let answer = json!({"jsonrpc":"2.0","id":"r1","result":{"messages":vec!["the bot reads a page and keeps what matters"; 4000]}});
        let text = format!("{answer}\n");
        // An app from before pieces gets the same frame as ever.
        assert!(
            matches!(encode_text(text.clone(), &link(false, false)), Encoded::Text(same) if same == text)
        );
        // A small frame is never split.
        assert!(matches!(
            encode_text("{\"id\":1}\n".into(), &link(true, true)),
            Encoded::Text(_)
        ));
        let Encoded::Pieces { bytes, gzip } = encode_text(text.clone(), &link(true, true)) else {
            panic!("a large frame goes as pieces")
        };
        assert!(gzip);
        assert!(bytes.len() * 4 < text.len());
        let mut outbox = unheld(link(true, true));
        outbox.reply(Encoded::Pieces { bytes, gzip }, false);
        let whole = assemble(std::iter::from_fn(|| outbox.next()).collect());
        assert_eq!(whole.len(), 1);
        assert_eq!(whole[0].1, answer);
        // Without gzip the pieces are the frame itself.
        let Encoded::Pieces { bytes, gzip } = encode_text(text.clone(), &link(true, false)) else {
            panic!("a large frame goes as pieces")
        };
        assert!(!gzip);
        assert_eq!(bytes.len(), text.len());
    }
    #[tokio::test]
    async fn ordinary_history_and_visual_frames_shrink_and_round_trip() {
        let rows: Vec<_> = (0..24)
            .map(|i| {
                json!({
                    "role": if i % 2 == 0 { "user" } else { "assistant" },
                    "text": format!("Report #{i} for today's tasks — 已完成"),
                    "row_id": format!("row-{i}"), "timestamp": 1700000000 + i
                })
            })
            .collect();
        let history = json!({"jsonrpc":"2.0","id":"r1","result":{"messages":rows}});
        let visual = json!({"jsonrpc":"2.0","method":"event","params":{"type":"tool.start",
            "payload":{"name":"hexbot_show_html","args":{"title":"Report","html":
                (0..100).map(|i| format!("<p>Task {i}</p>")).collect::<String>()}}}});
        let mut out = unheld(link(true, true));
        let mut raw = 0;
        for frame in [&history, &visual] {
            let text = format!("{frame}\n");
            assert!(text.len() < LARGE);
            raw += text.len();
            assert!(matches!(
                encode_text(text, &link(true, false)),
                Encoded::Text(_)
            ));
        }
        out.reply(encode(history.clone(), out.link.clone()).await, false);
        out.event(&visual);
        let messages: Vec<_> = std::iter::from_fn(|| out.next()).collect();
        let wire: usize = messages
            .iter()
            .map(|m| match m {
                Message::Binary(bytes) => bytes.len(),
                _ => panic!("expected a compressed piece"),
            })
            .sum();
        println!(
            "History and visual: {raw} uncompressed bytes, {wire} compressed bytes including piece headers"
        );
        assert!(wire < raw / 2);
        assert_eq!(assemble(messages), vec![(1, history), (2, visual)]);
    }
    #[test]
    fn a_background_answer_never_holds_back_events_or_other_answers() {
        let mut outbox = unheld(link(true, false));
        let big = |id: &str| Encoded::Pieces {
            bytes: format!("{}\n", json!({"id":id,"result":"x".repeat(100_000)})).into_bytes(),
            gzip: false,
        };
        outbox.reply(big("slow"), true);
        // One piece of it has gone when an event and a small answer arrive.
        let first = outbox.next().unwrap();
        assert!(matches!(&first, Message::Binary(bytes) if bytes[1] & BACKGROUND != 0));
        outbox.event(&delta(1, "now", "m1"));
        outbox.reply(Encoded::Text("{\"id\":\"quick\"}\n".into()), false);
        assert!(
            matches!(outbox.next(), Some(Message::Text(text)) if text.as_str().contains("now"))
        );
        assert!(
            matches!(outbox.next(), Some(Message::Text(text)) if text.as_str().contains("quick"))
        );
        // A ping's answer goes before a waiting event.
        outbox.event(&delta(2, "later", "m1"));
        outbox.urgent(Message::Pong(Vec::new().into()));
        assert!(matches!(outbox.next(), Some(Message::Pong(_))));
        assert!(matches!(outbox.next(), Some(Message::Text(_))));
        // The rest of the background answer follows, whole.
        let mut rest = vec![first];
        while let Some(message) = outbox.next() {
            rest.push(message);
            outbox.received(u64::MAX);
        }
        let whole = assemble(rest);
        assert_eq!(whole[0].1["id"], "slow");
        assert_eq!(whole[0].1["result"].as_str().unwrap().len(), 100_000);
    }
    #[test]
    fn background_answers_wait_for_the_client_and_take_turns() {
        let mut outbox = unheld(link(true, false));
        let bytes = |fill: &str, size: usize| format!("\"{}\"\n", fill.repeat(size)).into_bytes();
        outbox.reply(
            Encoded::Pieces {
                bytes: bytes("a", 600_000),
                gzip: false,
            },
            true,
        );
        outbox.reply(
            Encoded::Pieces {
                bytes: bytes("b", 20_000),
                gzip: false,
            },
            true,
        );
        // Only a window's worth goes until the client says it arrived.
        let mut sent = Vec::new();
        while let Some(message) = outbox.next() {
            sent.push(message);
        }
        let payload = |message: &Message| message.clone().into_data();
        let bytes_sent: usize = sent.iter().map(|m| payload(m).len() - 6).sum();
        assert!(bytes_sent as u64 >= BACKGROUND_WINDOW);
        assert!((bytes_sent as u64) < BACKGROUND_WINDOW + 2 * PIECE as u64);
        assert!(!outbox.has_next());
        // The short answer finished inside that window, behind nothing.
        assert_eq!(sent.iter().filter(|m| payload(m)[1] & LAST != 0).count(), 1);
        // A client can only report what was sent.
        outbox.received(u64::MAX);
        while let Some(message) = outbox.next() {
            sent.push(message);
            outbox.received(u64::MAX);
        }
        let whole = assemble(sent);
        assert_eq!(whole.len(), 2);
        assert_eq!(whole[0].1.as_str().unwrap().len(), 20_000);
        assert_eq!(whole[1].1.as_str().unwrap().len(), 600_000);
        assert_eq!(outbox.answers_waiting, 0);
        assert!(outbox.takes_requests());
    }
    #[test]
    fn a_large_tool_result_counts_whole_toward_the_backlog() {
        let mut outbox = unheld(link(false, false));
        let result = "r".repeat(EVENT_BACKLOG / 2 + 1);
        let tool = serde_json::json!({"jsonrpc":"2.0","method":"event","params":{"type":"tool.complete","seq":1,"payload":{"result":{"output":result}}}});
        outbox.event(&tool);
        assert!(!outbox.overloaded());
        outbox.event(&tool);
        assert!(outbox.overloaded());
    }
    #[test]
    fn a_large_answer_is_not_a_slow_client_but_unread_answers_stop_new_requests() {
        let mut outbox = unheld(link(false, false));
        // One answer larger than any backlog of events may be.
        outbox.reply(Encoded::Text("x".repeat(EVENT_BACKLOG + 1)), false);
        assert!(!outbox.overloaded());
        assert!(outbox.takes_requests());
        // A client that keeps asking and never reads is asked to wait.
        outbox.reply(Encoded::Text("x".repeat(ANSWER_BACKLOG)), false);
        assert!(!outbox.takes_requests());
        assert!(!outbox.overloaded());
        while outbox.next().is_some() {}
        assert!(outbox.takes_requests());
        // Events nobody takes are what closes a connection.
        let big = "y".repeat(MERGED_TEXT);
        for n in 0..=(EVENT_BACKLOG / MERGED_TEXT) as u64 {
            outbox.event(&delta(n, &big, &n.to_string()));
        }
        assert!(outbox.overloaded());
        assert!(outbox.takes_requests());
    }
    #[test]
    fn a_client_that_reports_nothing_still_gets_its_answer() {
        let mut outbox = unheld(link(true, false));
        outbox.reply(
            Encoded::Pieces {
                bytes: vec![b'x'; 600_000],
                gzip: false,
            },
            true,
        );
        while outbox.next().is_some() {}
        assert!(!outbox.pending());
        // Long after the last piece, with no report, the next window opens.
        outbox.background_moved = Instant::now() - BACKGROUND_PATIENCE - Duration::from_secs(1);
        assert!(outbox.pending());
        let mut more = 0;
        while outbox.next().is_some() {
            more += 1;
        }
        assert_eq!(more as u64, BACKGROUND_WINDOW / PIECE as u64);
        assert!(!outbox.pending());
    }
    #[tokio::test]
    async fn dropping_a_write_in_progress_loses_nothing() {
        // A sink that takes one message and then stays busy.
        struct Busy(Vec<Message>, bool);
        impl Sink<Message> for Busy {
            type Error = ();
            fn poll_ready(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
            ) -> Poll<Result<(), ()>> {
                if self.1 {
                    Poll::Pending
                } else {
                    Poll::Ready(Ok(()))
                }
            }
            fn start_send(mut self: std::pin::Pin<&mut Self>, item: Message) -> Result<(), ()> {
                self.0.push(item);
                self.1 = true;
                Ok(())
            }
            fn poll_flush(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
            ) -> Poll<Result<(), ()>> {
                Poll::Ready(Ok(()))
            }
            fn poll_close(
                self: std::pin::Pin<&mut Self>,
                _: &mut std::task::Context<'_>,
            ) -> Poll<Result<(), ()>> {
                Poll::Ready(Ok(()))
            }
        }
        let mut outbox = unheld(link(false, false));
        outbox.reply(Encoded::Text("one\n".into()), false);
        outbox.reply(Encoded::Text("two\n".into()), false);
        let mut sink = Busy(Vec::new(), false);
        // The socket takes "one" and blocks; the write is abandoned there.
        assert!(futures_util::poll!(std::pin::pin!(outbox.drive(&mut sink))).is_pending());
        assert_eq!(sink.0.len(), 1);
        assert!(outbox.pending());
        // More arrives meanwhile; the next write carries on in order.
        outbox.reply(Encoded::Text("three\n".into()), false);
        sink.1 = false;
        let _ = futures_util::poll!(std::pin::pin!(outbox.drive(&mut sink)));
        sink.1 = false;
        outbox.drive(&mut sink).await.unwrap();
        let written = sink
            .0
            .iter()
            .map(|m| m.to_text().unwrap().trim().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(written, ["one", "two", "three"]);
        assert!(!outbox.pending());
    }
    #[test]
    fn a_request_sent_again_answers_once() {
        let replies = Arc::new(Replies::default());
        let Begin::Run(running) = replies.begin("device", "k1") else {
            panic!("the first try runs")
        };
        // The same request again, while the first still runs, waits for it.
        let Begin::Wait(waiting) = replies.begin("device", "k1") else {
            panic!("a second try waits")
        };
        assert!(waiting.borrow().is_none());
        running.finish(&json!({"result":{"created":true}}));
        assert_eq!(
            waiting.borrow().as_deref(),
            Some(&json!({"result":{"created":true}}))
        );
        // And again after it finished: the same answer, without running.
        let Begin::Done(reply) = replies.begin("device", "k1") else {
            panic!("a finished request answers from memory")
        };
        assert_eq!(*reply, json!({"result":{"created":true}}));
        // Another device's key is another request.
        assert!(matches!(replies.begin("other", "k1"), Begin::Run(_)));
    }
    #[test]
    fn a_request_cancelled_with_its_connection_runs_again() {
        let replies = Arc::new(Replies::default());
        let Begin::Run(running) = replies.begin("device", "k1") else {
            panic!("the first try runs")
        };
        let Begin::Wait(mut waiting) = replies.begin("device", "k1") else {
            panic!("a second try waits")
        };
        drop(running);
        // The waiter learns that nobody will answer, and takes over.
        assert!(waiting.has_changed().is_err());
        assert!(waiting.borrow_and_update().is_none());
        assert!(matches!(replies.begin("device", "k1"), Begin::Run(_)));
    }
    #[test]
    fn large_and_old_answers_are_not_kept() {
        let replies = Arc::new(Replies::default());
        let Begin::Run(running) = replies.begin("device", "read") else {
            panic!()
        };
        running.finish(&json!({"result":"x".repeat(KEPT_REPLY)}));
        // A read that large runs again.
        assert!(matches!(replies.begin("device", "read"), Begin::Run(_)));
        let Begin::Run(running) = replies.begin("device", "write") else {
            panic!()
        };
        running.finish(&json!({"result":"ok"}));
        {
            let mut keeping = replies.0.lock().unwrap();
            keeping.expire(Instant::now() + KEPT_FOR + Duration::from_secs(1));
            assert_eq!(keeping.bytes, 0);
        }
        assert!(matches!(replies.begin("device", "write"), Begin::Run(_)));
    }
    #[test]
    fn size_is_judged_without_serialising() {
        let value = json!({"a":[1,2,3],"b":"text","c":{"d":null}});
        let mut budget = 1000;
        assert!(fits(&value, &mut budget));
        assert!(1000 - budget >= value.to_string().len());
        assert!(!fits(&json!("x".repeat(100)), &mut 50));
    }
    /// Every data message `next` hands out now, as frames.
    fn sendable(outbox: &mut Outbox) -> Vec<Value> {
        let mut frames = Vec::new();
        while outbox.has_next() {
            if let Some(Message::Text(text)) = outbox.next() {
                frames.push(serde_json::from_str(text.as_str().trim_end()).unwrap());
            }
        }
        frames
    }
    #[test]
    fn streamed_text_waits_for_the_client_to_read_and_merges_meanwhile() {
        // Without pieces, so the large frame stays one text message.
        let mut outbox = unheld(link(false, false));
        // gateway.ready went out, and the client reported reading it.
        outbox.urgent(Message::Text("{\"ready\":true}\n".into()));
        assert_eq!(sendable(&mut outbox).len(), 1);
        outbox.ack(1);
        // A frame as large as the window fills it until the client reads it.
        outbox.event(&delta(1, &"x".repeat(WINDOW_START), "m1"));
        assert_eq!(sendable(&mut outbox).len(), 1);
        for seq in 2..50 {
            outbox.event(&delta(seq, "y", "m1"));
            assert!(sendable(&mut outbox).is_empty(), "the window is full");
        }
        // Pings never wait.
        outbox.urgent(Message::Ping(Vec::new().into()));
        assert!(matches!(outbox.next(), Some(Message::Ping(_))));
        outbox.ack(2);
        let frames = sendable(&mut outbox);
        assert_eq!(frames.len(), 1, "48 tokens went as one frame");
        assert_eq!(frames[0]["params"]["payload"]["text"], "y".repeat(48));
        assert_eq!(frames[0]["params"]["seq"], 49);
    }
    #[test]
    fn a_client_that_never_reports_is_not_held_back() {
        let mut outbox = unheld(link(true, true));
        for id in 0..40 {
            outbox.reply(
                Encoded::Text(format!(
                    "{{\"id\":{id},\"pad\":\"{}\"}}\n",
                    "z".repeat(WINDOW_START)
                )),
                false,
            );
        }
        assert_eq!(sendable(&mut outbox).len(), 40);
        assert!(outbox.flow.unacked.len() <= 1024);
    }
    #[test]
    fn a_connection_that_stopped_reading_never_waits_for_reports() {
        let mut outbox = unheld(link(true, true));
        outbox.ack(0);
        outbox.reply(
            Encoded::Text(format!("\"{}\"\n", "a".repeat(WINDOW_START))),
            false,
        );
        outbox.reply(Encoded::Text("{\"id\":2}\n".into()), false);
        assert_eq!(sendable(&mut outbox).len(), 1);
        // Reports cannot arrive while nothing is read: the rest must still go.
        outbox.set_paused(true);
        assert_eq!(sendable(&mut outbox).len(), 1);
    }
    #[test]
    fn a_background_answer_moves_while_the_main_lane_stays_busy() {
        let mut outbox = unheld(link(true, false));
        outbox.reply(
            Encoded::Pieces {
                bytes: format!("\"{}\"\n", "b".repeat(100_000)).into_bytes(),
                gzip: false,
            },
            true,
        );
        // Answers keep coming on the main lane, 8 KiB each.
        let mut background = 0;
        for n in 0..40 {
            outbox.reply(
                Encoded::Text(format!(
                    "{{\"id\":{n},\"x\":\"{}\"}}\n",
                    "m".repeat(8 * 1024)
                )),
                false,
            );
            if let Some(Message::Binary(_)) = outbox.next() {
                background += 1;
            }
        }
        // About one piece for every 64 KiB of the main lane, never more.
        assert!((4..=6).contains(&background), "{background}");
    }
    #[test]
    fn background_answers_go_on_while_nothing_is_read() {
        let mut outbox = unheld(link(true, false));
        outbox.reply(
            Encoded::Pieces {
                bytes: format!("\"{}\"\n", "a".repeat(600_000)).into_bytes(),
                gzip: false,
            },
            true,
        );
        while outbox.next().is_some() {}
        assert!(!outbox.background.is_empty());
        // The client's reports wait behind requests the daemon is not reading.
        outbox.set_paused(true);
        while outbox.next().is_some() {}
        assert!(outbox.background.is_empty());
    }
    #[test]
    fn compact_streams_send_the_first_words_now_and_batch_the_rest() {
        let mut outbox = Outbox::new(Link {
            compact: true,
            ..link(true, true)
        });
        outbox.event(&delta(1, "one", "m1"));
        assert_eq!(outbox.held_until(), None);
        assert_eq!(sendable(&mut outbox)[0]["params"]["payload"]["text"], "one");
        outbox.event(&delta(2, "two", "m1"));
        outbox.event(&delta(3, "three", "m1"));
        assert!(outbox.held_until().is_some());
        outbox.event(&delta(4, "next", "m2"));
        let frames = sendable(&mut outbox);
        assert_eq!(frames[0]["params"]["text"], "twothree");
        assert_eq!(frames[1]["params"]["payload"]["text"], "next");
    }
    #[test]
    fn a_lone_delta_waits_briefly_for_the_next_tokens() {
        let mut outbox = Outbox::new(link(true, true));
        outbox.event(&delta(1, "a", "m1"));
        let due = outbox.held_until().expect("held");
        assert!(due > Instant::now());
        assert!(sendable(&mut outbox).is_empty());
        outbox.event(&delta(2, "b", "m1"));
        // Anything behind it sends both at once.
        outbox.reply(Encoded::Text("{\"id\":1}\n".into()), false);
        assert_eq!(outbox.held_until(), None);
        let frames = sendable(&mut outbox);
        assert_eq!(frames.len(), 2);
        assert_eq!(frames[0]["params"]["payload"]["text"], "ab");
        // And a held delta goes once its time is up.
        outbox.event(&delta(3, "c", "m1"));
        std::thread::sleep(DELTA_HOLD);
        assert_eq!(sendable(&mut outbox).len(), 1);
    }
    #[test]
    fn the_window_grows_with_the_rate_the_client_reads_at() {
        let mut flow = Flow::default();
        let mut now = Instant::now();
        flow.ack(0, now);
        assert_eq!(flow.window(), WINDOW_START);
        // 1 MB a second read back after 100 ms: a fast link.
        for _ in 0..20 {
            for _ in 0..10 {
                flow.sent(10_000, now);
            }
            now += Duration::from_millis(100);
            flow.ack(flow.sent, now);
        }
        let window = flow.window();
        assert!(window > 400_000, "{window}");
        assert!(window < 1_000_000, "{window}");
    }
}
