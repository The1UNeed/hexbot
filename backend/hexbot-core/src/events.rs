use serde_json::{Value, json};
use std::{
    collections::{HashMap, VecDeque},
    sync::{Arc, Mutex},
};
use tokio::sync::broadcast;

const RETAINED: usize = 512;
const MAX_LOGS: usize = 1024;
const MAX_REPLAY_BYTES: usize = 32 * 1024 * 1024;
#[derive(Clone, Debug)]
pub struct Event {
    pub owner: String,
    pub frame: Value,
}
impl Event {
    pub fn visible_to(&self, user: &str) -> bool {
        self.owner == user
    }
    pub fn frame_for(&self, user: &str) -> Option<&Value> {
        self.visible_to(user).then_some(&self.frame)
    }
}
/// One retained frame. Consecutive text deltas of one message share an
/// entry, so a reply of thousands of tokens is one entry and a reconnect
/// still replays all of it; `parts` keeps where each delta started, so a
/// client that saw part of it gets only the rest.
struct Entry {
    frame: Value,
    size: usize,
    /// (seq, byte offset in the text) of each merged delta; empty otherwise.
    parts: Vec<(u64, usize)>,
}
impl Entry {
    fn seq(&self) -> u64 {
        self.frame["params"]["seq"].as_u64().unwrap_or(0)
    }
    /// The frame as a client that last saw `last` still needs it, holding
    /// only the deltas up to `until`; none when it holds nothing in between.
    fn between(&self, last: u64, until: u64) -> Option<Value> {
        if self.parts.is_empty() {
            let seq = self.seq();
            return (last < seq && seq <= until).then(|| self.frame.clone());
        }
        let inside = |seq: u64| last < seq && seq <= until;
        let first = self.parts.iter().position(|(seq, _)| inside(*seq))?;
        let end = self.parts.iter().position(|(seq, _)| *seq > until);
        let newest = self.parts[end.unwrap_or(self.parts.len()) - 1].0;
        let mut frame = self.frame.clone();
        let params = &mut frame["params"];
        if let Some(Value::String(text)) = params["payload"].get_mut("text") {
            if let Some(end) = end {
                text.truncate(self.parts[end].1);
            }
            text.replace_range(..self.parts[first].1, "");
        }
        params["seq"] = json!(newest);
        Some(frame)
    }
}
/// A merged entry stops taking text at this size; the next delta starts another.
const MERGED_ENTRY: usize = 1024 * 1024;
/// What one merged delta's offset costs, counted toward the replay's limits.
const PART_SIZE: usize = std::mem::size_of::<(u64, usize)>();
#[derive(Default)]
struct Log {
    seq: u64,
    discarded: u64,
    bytes: usize,
    frames: VecDeque<Entry>,
}
/// The text of a streamed delta (`message.delta`, `reasoning.delta`).
pub(crate) fn delta_text(frame: &Value) -> Option<&str> {
    let params = &frame["params"];
    match params["type"].as_str() {
        Some("message.delta" | "reasoning.delta") => params["payload"]["text"].as_str(),
        _ => None,
    }
}
/// Two deltas of one message: the same kind in the same session, with every
/// field but the text equal. Appending the second's text to the first's is
/// what a client does with both.
pub(crate) fn same_message(a: &Value, b: &Value) -> bool {
    let (a, b) = (&a["params"], &b["params"]);
    if a["type"] != b["type"] || a["session_id"] != b["session_id"] {
        return false;
    }
    match (a["payload"].as_object(), b["payload"].as_object()) {
        (Some(a), Some(b)) => {
            a.len() == b.len()
                && a.iter()
                    .all(|(key, value)| key == "text" || b.get(key) == Some(value))
        }
        _ => false,
    }
}
#[derive(Default)]
struct Replay {
    seq: u64,
    bytes: usize,
    logs: HashMap<(String, String), Log>,
    /// Per owner, the newest event no longer retained. A client that last
    /// saw an older one cannot resume and reads everything again.
    lost: HashMap<String, u64>,
    /// Per owner, the newest event emitted. Deltas merge in the log only when
    /// nothing of that owner came between them: a replay sends a merged entry
    /// at its newest position, and a client that saw an event in between
    /// would lose the text before it.
    newest: HashMap<String, u64>,
}
impl Replay {
    fn lose(&mut self, owner: &str, seq: u64) {
        let lost = self.lost.entry(owner.into()).or_default();
        *lost = (*lost).max(seq);
    }
}
struct Inner {
    epoch: String,
    replay: Mutex<Replay>,
    sender: broadcast::Sender<Event>,
}
#[derive(Clone)]
pub struct EventHub(Arc<Inner>);
impl Default for EventHub {
    fn default() -> Self {
        Self::new()
    }
}
impl EventHub {
    pub fn new() -> Self {
        let (sender, _) = broadcast::channel(2048);
        Self(Arc::new(Inner {
            epoch: crate::common::id(),
            replay: Mutex::new(Replay::default()),
            sender,
        }))
    }
    pub fn epoch(&self) -> &str {
        &self.0.epoch
    }
    pub fn subscribe(&self) -> broadcast::Receiver<Event> {
        self.0.sender.subscribe()
    }
    /// Subscribes and names the newest event already emitted, so a connection
    /// knows exactly where its own stream starts.
    pub fn subscribe_at(&self) -> (broadcast::Receiver<Event>, u64) {
        let replay = self.0.replay.lock().unwrap_or_else(|e| e.into_inner());
        (self.0.sender.subscribe(), replay.seq)
    }
    pub fn emit(&self, owner: &str, session: Option<&str>, kind: &str, payload: Value) -> Value {
        let mut replay = self.0.replay.lock().unwrap_or_else(|e| e.into_inner());
        // The client requires increasing watermarks, not contiguous numbers.
        // Global numbering prevents a retired session's reused ID from resetting.
        replay.seq += 1;
        let seq = replay.seq;
        let frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":kind,"session_id":session,"seq":seq,"payload":payload}});
        let previous_of_owner = replay.newest.insert(owner.into(), seq);
        let log = replay
            .logs
            .entry((owner.into(), session.unwrap_or("").into()))
            .or_insert_with(|| Log {
                discarded: seq - 1,
                ..Log::default()
            });
        let previous = log.bytes;
        log.seq = seq;
        let text = delta_text(&frame);
        // The first merge keeps two offsets: where each delta starts.
        let parts = |last: &Entry| if last.parts.is_empty() { 2 } else { 1 } * PART_SIZE;
        match (text, log.frames.back_mut()) {
            (Some(text), Some(last))
                if previous_of_owner == Some(last.seq())
                    && last.size + text.len() + parts(last) <= MERGED_ENTRY
                    && same_message(&last.frame, &frame) =>
            {
                let size = text.len() + parts(last);
                let start = last.seq();
                let params = &mut last.frame["params"];
                if let Some(Value::String(held)) = params["payload"].get_mut("text") {
                    if last.parts.is_empty() {
                        last.parts.push((start, 0));
                    }
                    last.parts.push((seq, held.len()));
                    held.push_str(text);
                }
                params["seq"] = json!(seq);
                last.size += size;
                log.bytes += size;
            }
            _ => {
                let size = frame.to_string().len();
                log.frames.push_back(Entry {
                    frame: frame.clone(),
                    size,
                    parts: Vec::new(),
                });
                log.bytes += size;
            }
        }
        let mut dropped = None;
        while log.frames.len() > RETAINED || log.bytes > MAX_REPLAY_BYTES {
            if let Some(old) = log.frames.pop_front() {
                log.bytes -= old.size;
                log.discarded = old.frame["params"]["seq"].as_u64().unwrap_or(seq);
                dropped = Some(log.discarded);
            }
        }
        let retained = log.bytes;
        replay.bytes = replay.bytes - previous + retained;
        if let Some(dropped) = dropped {
            replay.lose(owner, dropped);
        }
        while replay.logs.len() > MAX_LOGS || replay.bytes > MAX_REPLAY_BYTES {
            let oldest = replay
                .logs
                .iter()
                .min_by_key(|(_, log)| log.seq)
                .map(|(key, _)| key.clone());
            if let Some(key) = oldest {
                let old = replay.logs.remove(&key).unwrap();
                replay.bytes -= old.bytes;
                if !old.frames.is_empty() {
                    replay.lose(&key.0, old.seq);
                }
            } else {
                break;
            }
        }
        // Publish under the same lock to preserve ordering between emitters.
        let _ = self.0.sender.send(Event {
            owner: owner.into(),
            frame: frame.clone(),
        });
        frame
    }
    pub fn since(&self, owner: &str, session: &str, last: u64) -> Value {
        self.since_until(owner, session, last, None)
    }
    /// `until`, when given, is where the caller's live events begin
    /// (`gateway.ready`'s `seq`): text after it comes live, never twice.
    pub fn since_until(&self, owner: &str, session: &str, last: u64, until: Option<u64>) -> Value {
        let until = until.unwrap_or(u64::MAX);
        let replay = self.0.replay.lock().unwrap_or_else(|e| e.into_inner());
        let log = replay.logs.get(&(owner.into(), session.into()));
        let latest = log.map_or(last, |log| log.seq);
        let frames = log
            .map(|log| {
                log.frames
                    .iter()
                    .filter_map(|entry| Some(entry.between(last, until)?["params"].take()))
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let truncated = log.map_or(last > 0, |log| last < log.discarded || last > log.seq);
        json!({"count":frames.len(),"events":frames,"latest_seq":latest,"truncated":truncated,"epoch":self.epoch()})
    }
    /// Every retained event of `owner` newer than `last`, oldest first, as
    /// whole frames. False when an event after `last` is no longer retained,
    /// or `last` is not a position this process ever reached: the caller then
    /// cannot continue from `last`.
    pub fn since_all(&self, owner: &str, last: u64) -> (Vec<Value>, bool) {
        let replay = self.0.replay.lock().unwrap_or_else(|e| e.into_inner());
        if last > replay.seq || replay.lost.get(owner).is_some_and(|lost| *lost > last) {
            return (Vec::new(), false);
        }
        let mut frames = replay
            .logs
            .iter()
            .filter(|((log_owner, _), log)| log_owner == owner && log.seq > last)
            .flat_map(|(_, log)| log.frames.iter())
            .filter_map(|entry| Some((entry.seq(), entry.between(last, u64::MAX)?)))
            .collect::<Vec<_>>();
        frames.sort_by_key(|(seq, _)| *seq);
        (frames.into_iter().map(|(_, frame)| frame).collect(), true)
    }
    pub fn forget(&self, owner: &str, session: &str) {
        let mut replay = self.0.replay.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(log) = replay.logs.remove(&(owner.into(), session.into())) {
            replay.bytes -= log.bytes;
            if !log.frames.is_empty() {
                replay.lose(owner, log.seq);
            }
        }
    }
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn replay_is_bounded_and_owner_isolated() {
        let hub = EventHub::new();
        for n in 0..600 {
            hub.emit(
                "a",
                Some("s"),
                "tool.progress",
                json!({"text":n.to_string()}),
            );
        }
        assert_eq!(hub.since("a", "s", 0)["count"], 512);
        assert_eq!(hub.since("a", "s", 0)["truncated"], true);
        assert_eq!(hub.since("a", "s", 599)["count"], 1);
        assert_eq!(hub.since("b", "s", 0)["count"], 0);
    }
    #[test]
    fn retired_live_ids_never_reset_and_many_sessions_stay_bounded() {
        let hub = EventHub::new();
        let first = hub.emit("a", Some("s"), "old", json!({}))["params"]["seq"]
            .as_u64()
            .unwrap();
        hub.forget("a", "s");
        hub.emit("a", Some("s"), "new", json!({}));
        let replay = hub.since("a", "s", first);
        assert_eq!(replay["count"], 1);
        assert!(replay["events"][0]["seq"].as_u64().unwrap() > first);
        for n in 0..2000 {
            hub.emit("a", Some(&n.to_string()), "new", json!({}));
        }
        let state = hub.0.replay.lock().unwrap();
        assert!(state.logs.len() <= MAX_LOGS);
        assert!(state.bytes <= MAX_REPLAY_BYTES);
    }
    fn seq(frame: &Value) -> u64 {
        frame["params"]["seq"].as_u64().unwrap()
    }
    #[test]
    fn a_connection_resumes_with_every_event_it_missed_in_order() {
        let hub = EventHub::new();
        let seen = seq(&hub.emit("a", Some("s"), "message.delta", json!({"text":"1"})));
        hub.emit("a", Some("s"), "message.delta", json!({"text":"2"}));
        hub.emit(
            "b",
            Some("s"),
            "message.delta",
            json!({"text":"other owner"}),
        );
        hub.emit("a", None, "hexbot.bots.changed", json!({}));
        hub.emit("a", Some("t"), "message.start", json!({}));
        let (frames, complete) = hub.since_all("a", seen);
        assert!(complete);
        assert_eq!(
            frames
                .iter()
                .map(|f| f["params"]["type"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["message.delta", "hexbot.bots.changed", "message.start"]
        );
        assert!(frames.windows(2).all(|pair| seq(&pair[0]) < seq(&pair[1])));
        // Nothing new is an empty, complete answer.
        let newest = seq(frames.last().unwrap());
        assert_eq!(hub.since_all("a", newest), (Vec::new(), true));
        // A position from another process is never continued from.
        assert!(!hub.since_all("a", newest + 100).1);
    }
    #[test]
    fn a_long_reply_replays_whole_and_from_where_the_client_stopped() {
        let hub = EventHub::new();
        let delta = |text: &str, message: &str| {
            seq(&hub.emit(
                "a",
                Some("s"),
                "message.delta",
                json!({"text":text,"message_id":message}),
            ))
        };
        let start = seq(&hub.emit("a", Some("s"), "message.start", json!({})));
        let mut seqs = Vec::new();
        for n in 0..5000 {
            seqs.push(delta(&format!("t{n} "), "m"));
        }
        let tool = seq(&hub.emit("a", Some("s"), "tool.start", json!({})));
        delta("after", "m");
        let whole: String = (0..5000).map(|n| format!("t{n} ")).collect();
        let replay = hub.since("a", "s", start);
        assert_eq!(replay["truncated"], false, "5000 deltas fit in the log");
        assert_eq!(replay["count"], 3);
        assert_eq!(replay["events"][0]["payload"]["text"], whole);
        assert_eq!(replay["events"][0]["payload"]["message_id"], "m");
        assert_eq!(replay["events"][0]["seq"], seqs[4999]);
        assert_eq!(replay["events"][1]["seq"], tool);
        assert_eq!(replay["events"][2]["payload"]["text"], "after");
        // A client that saw the first 1000 deltas gets exactly the rest.
        let rest = hub.since("a", "s", seqs[999]);
        let tail: String = (1000..5000).map(|n| format!("t{n} ")).collect();
        assert_eq!(rest["events"][0]["payload"]["text"], tail);
        assert_eq!(hub.since("a", "s", seqs[4999])["count"], 2);
        // A new socket whose live events began at delta 3000 gets only the
        // text before it: the rest comes live, never twice.
        let until = hub.since_until("a", "s", seqs[999], Some(seqs[2999]));
        let middle: String = (1000..3000).map(|n| format!("t{n} ")).collect();
        assert_eq!(until["count"], 1);
        assert_eq!(until["events"][0]["payload"]["text"], middle);
        assert_eq!(until["events"][0]["seq"], seqs[2999]);
        assert_eq!(hub.since_until("a", "s", start, Some(start))["count"], 0);
        assert_eq!(
            hub.since_until("a", "s", seqs[2999], Some(seqs[2999]))["count"],
            0
        );
        // A resumed socket gets the same, as whole frames.
        let (frames, complete) = hub.since_all("a", seqs[999]);
        assert!(complete, "a long reply never makes a resume impossible");
        assert_eq!(frames.len(), 3);
        assert_eq!(frames[0]["params"]["payload"]["text"], tail);
        assert_eq!(frames[0]["jsonrpc"], "2.0");
        // Another message's deltas stay apart.
        delta("x", "m2");
        assert_eq!(hub.since("a", "s", start)["count"], 4);
    }
    #[test]
    fn deltas_with_another_event_between_them_stay_apart_for_a_resume() {
        let hub = EventHub::new();
        let delta = |text: &str| {
            seq(&hub.emit(
                "a",
                Some("s"),
                "message.delta",
                json!({"text":text,"message_id":"m"}),
            ))
        };
        let start = delta("one ");
        let between = seq(&hub.emit("a", None, "hexbot.bots.changed", json!({})));
        delta("two");
        // Another owner's event between them changes nothing for this one.
        hub.emit("b", None, "hexbot.bots.changed", json!({}));
        delta(" three");
        let (frames, complete) = hub.since_all("a", start - 1);
        assert!(complete);
        let texts: Vec<_> = frames
            .iter()
            .map(|f| {
                f["params"]["payload"]["text"]
                    .as_str()
                    .unwrap_or("")
                    .to_owned()
            })
            .collect();
        assert_eq!(texts, ["one ", "", "two three"]);
        // A client that saw the event in between still gets everything after it.
        let (frames, _) = hub.since_all("a", between);
        assert_eq!(frames.len(), 1);
        assert_eq!(frames[0]["params"]["payload"]["text"], "two three");
    }
    #[test]
    fn a_connection_that_missed_dropped_events_cannot_resume() {
        let hub = EventHub::new();
        let seen = seq(&hub.emit("a", Some("s"), "message.start", json!({})));
        for n in 0..RETAINED + 10 {
            hub.emit(
                "a",
                Some("s"),
                "tool.progress",
                json!({"text":n.to_string()}),
            );
        }
        assert!(!hub.since_all("a", seen).1);
        // Another owner lost nothing.
        assert!(hub.since_all("b", seen).1);
        // Events dropped before the caller's position do not matter to it.
        let recent = seq(&hub.emit("a", Some("s"), "message.complete", json!({})));
        hub.emit("a", Some("s"), "message.start", json!({}));
        let (frames, complete) = hub.since_all("a", recent);
        assert!(complete);
        assert_eq!(frames.len(), 1);
        // A session that ended took events the caller never saw.
        hub.forget("a", "s");
        assert!(!hub.since_all("a", recent).1);
    }
    #[test]
    fn a_subscription_knows_where_it_starts() {
        let hub = EventHub::new();
        let before = seq(&hub.emit("a", Some("s"), "message.start", json!({})));
        let (mut events, at) = hub.subscribe_at();
        assert_eq!(at, before);
        let after = seq(&hub.emit("a", Some("s"), "message.complete", json!({})));
        assert_eq!(seq(&events.try_recv().unwrap().frame), after);
    }
}
