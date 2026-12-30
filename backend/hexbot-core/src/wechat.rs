//! WeChat: a bot answers its owner in WeChat, through WeChat's own ClawBot.
//!
//! The user scans a QR code with WeChat and confirms. WeChat then gives the
//! daemon a token for one ClawBot, a contact only the person who scanned it
//! can write to, one to one. So what arrives is the owner's, and it goes into
//! the bot's one chat like a message from any other client: same memory, same
//! tools, same approvals. The bot's answer goes back to WeChat; what the owner
//! says to it in an app is answered only there.
//!
//! The protocol is the one Tencent publishes with its OpenClaw plugin
//! (github.com/Tencent/openclaw-weixin, docs/protocol.md): JSON over HTTPS,
//! with updates read by long polling, so no public address is needed. A ClawBot
//! can't start a conversation. It answers with the `context_token` of the last
//! message it got, which stops working a while after.
//!
//! Approvals are never answered in WeChat: it hears that one is waiting in
//! Hexbot. A question (`clarify`) is, by the next message.
use crate::{Error, Result, common::*, db, discord, events::EventHub, runtime::Runtime};
use aes::{
    Aes128,
    cipher::{BlockDecrypt, KeyInit, generic_array::GenericArray},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use rusqlite::{OptionalExtension, params};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::{sync::Notify, task::AbortHandle};

const API: &str = "https://ilinkai.weixin.qq.com";
const CDN: &str = "https://novac2c.cdn.weixin.qq.com/c2c";
/// The version of Tencent's plugin whose protocol this speaks. Another host
/// adds its own name and version after it.
const PROTOCOL: (u32, u32, u32) = (3, 0, 1);
const APP_ID: &str = "bot";
/// The kind of bot a ClawBot is, in `get_bot_qrcode`.
const BOT_TYPE: &str = "3";
/// WeChat's answer for a token it no longer takes.
const STALE: i64 = -14;
/// What Tencent's plugin cuts messages to.
const LIMIT: usize = 4000;
/// A login shows this many QR codes before it stops.
const CODES: usize = 3;
/// How long WeChat holds a poll, and a little more for the way back.
const POLL: u64 = 45;
/// Seconds a login may take, as in Tencent's plugin.
const LOGIN: u32 = 480;
/// The largest file taken from WeChat: the largest a chat takes.
const FILE_LIMIT: usize = 45 * 1024 * 1024;
/// A reply older than this no longer goes out, and a message no run answered
/// by then no longer waits for one.
const TOO_OLD: f64 = 24. * 3600.;

pub const NOT_ON: i64 = 4270;
pub const CONNECTED: i64 = 4271;
pub const NO_LOGIN: i64 = 4272;
pub const UNREACHABLE: i64 = 5270;

const SIGNED_OUT: &str = "WeChat signed this bot out. Scan a new code.";

/// Why WeChat didn't do what was asked.
#[derive(Debug)]
enum Trouble {
    /// It can't be reached or is having trouble: try again later.
    Offline(String),
    /// Nothing arrived within the time given, which ends an idle poll.
    Quiet,
    /// It no longer takes this token.
    SignedOut,
    Refused(String),
}
impl Trouble {
    fn text(&self) -> String {
        match self {
            Self::Offline(text) | Self::Refused(text) => text.clone(),
            Self::Quiet => "WeChat didn't answer in time.".into(),
            Self::SignedOut => SIGNED_OUT.into(),
        }
    }
}

/// One connected ClawBot.
#[derive(Clone)]
struct Account {
    owner: String,
    bot: String,
    token: String,
    /// The person who scanned the code: the only one who can write to it.
    user: String,
    base: String,
}

struct Link {
    task: AbortHandle,
    wake: Arc<Wake>,
}
/// What the parts of a link wait on.
#[derive(Default)]
struct Wake {
    inbox: Notify,
    outbox: Notify,
    typing: Notify,
}

/// A QR code being scanned.
struct Login {
    id: String,
    /// `scan`, `scanned`, `code` (WeChat shows digits to type here) or `failed`.
    state: &'static str,
    url: String,
    error: Option<String>,
    typed: Option<String>,
    code: Arc<Notify>,
    task: Option<AbortHandle>,
}
impl Drop for Login {
    fn drop(&mut self) {
        if let Some(task) = &self.task {
            task.abort();
        }
    }
}

pub struct WeChat {
    home: PathBuf,
    events: EventHub,
    runtime: Arc<Runtime>,
    client: reqwest::Client,
    api: String,
    cdn: String,
    /// The second every wait is measured in. Tests shorten it.
    second: Duration,
    links: Mutex<HashMap<String, Link>>,
    logins: Mutex<HashMap<String, Login>>,
    /// The cards each bot's WeChat was told of, while they wait.
    asked: Mutex<HashMap<String, Vec<String>>>,
    /// The question last delivered to each bot's WeChat (`question_key`).
    shown: Mutex<HashMap<String, String>>,
    events_task: Mutex<Option<AbortHandle>>,
    /// Held while a connection is saved and started, and while one is dropped.
    lifecycle: Mutex<()>,
}

pub(crate) fn enabled(conn: &rusqlite::Connection, bot: &str) -> Result<bool> {
    Ok(conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM wechat_plugin WHERE bot=?)",
        [bot],
        |r| r.get(0),
    )?)
}

/// Turns WeChat on and off for several bots as one change. A connected bot
/// refuses to lose it, and then no bot changes.
pub(crate) fn set_enabled_for(home: &Path, owner: &str, changes: &[(&str, bool)]) -> Result<()> {
    let mut conn = db::open(home)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    for (bot, on) in changes {
        if *on {
            tx.execute(
                "INSERT OR IGNORE INTO wechat_plugin(bot,owner_id,enabled_at) VALUES (?,?,?)",
                params![bot, owner, now()],
            )?;
        } else if tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM wechat_bots WHERE bot=?)",
            [bot],
            |r| r.get(0),
        )? {
            return Err(Error::new(
                CONNECTED,
                format!("Disconnect {bot} from WeChat first, in its WeChat settings."),
            ));
        } else {
            tx.execute("DELETE FROM wechat_plugin WHERE bot=?", [bot])?;
        }
    }
    tx.commit()?;
    Ok(())
}

/// WeChat as the Plugins list shows it, next to the connectors: on for the
/// bots that have it, each with its own connection's state.
pub(crate) fn plugin_row(home: &Path, own: &[String]) -> Result<Value> {
    let conn = db::open(home)?;
    let mut states = serde_json::Map::new();
    for bot in own {
        if enabled(&conn, bot)? {
            let state = rows(
                &conn,
                "SELECT status,error FROM wechat_bots WHERE bot=?",
                &[bot],
            )?
            .pop()
            .unwrap_or_else(|| json!({"status":"not_connected","error":null}));
            states.insert(bot.clone(), state);
        }
    }
    let bots = states.keys().cloned().collect::<Vec<_>>();
    let online = states.values().filter(|s| s["status"] == "online").count();
    let (state, text) = if bots.is_empty() {
        ("not_set_up", "Not set up".to_owned())
    } else if states.values().any(|s| s["status"] == "error") {
        ("error", "A bot needs connecting again".to_owned())
    } else {
        (
            "ready",
            match online {
                0 => "No bot connected yet".to_owned(),
                1 => "1 bot online".to_owned(),
                n => format!("{n} bots online"),
            },
        )
    };
    Ok(json!({
        "id": "wechat",
        "name": "WeChat",
        "description": "Scan a QR code and talk to a bot in WeChat, in the same chat as here.",
        "group": "social_home",
        "icon": "wechat",
        "scope": "bot",
        "ready": true,
        "state": state,
        "state_text": text,
        "providers": null,
        "provider": null,
        "fields": [],
        "abilities": [
            "Answers you in WeChat as it does here",
            "Reads text, photos, files and voice",
            "Takes messages from you alone"
        ],
        "last_error": null,
        "enabled_bots": bots,
        "ready_bots": own,
        "waiting_bots": [],
        "wechat": states,
        "kind": "connector",
        "bots": bots,
    }))
}

/// Whether a message in a bot's chat was written in WeChat.
pub(crate) fn wrote(home: &Path, input: &str) -> bool {
    db::open(home)
        .and_then(|conn| {
            Ok(conn.query_row(
                "SELECT EXISTS(SELECT 1 FROM wechat_messages WHERE input_id=?)",
                [input],
                |r| r.get(0),
            )?)
        })
        .unwrap_or(false)
}

/// Everything saved of a bot's connection.
fn drop_saved(home: &Path, bot: &str) -> Result<()> {
    match std::fs::remove_file(discord::credentials_path(home, "wechat", bot)) {
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => return Err(error.into()),
        _ => {}
    }
    let mut conn = db::open(home)?;
    let tx = conn.transaction()?;
    for table in ["wechat_bots", "wechat_messages", "wechat_outbox"] {
        tx.execute(&format!("DELETE FROM {table} WHERE bot=?"), [bot])?;
    }
    tx.commit()?;
    Ok(())
}
/// A deleted bot leaves no WeChat for a new bot of its name.
pub(crate) fn forget_bot(home: &Path, bot: &str) -> Result<()> {
    drop_saved(home, bot)?;
    db::open(home)?.execute("DELETE FROM wechat_plugin WHERE bot=?", [bot])?;
    Ok(())
}

fn read_token(home: &Path, bot: &str) -> Option<String> {
    let bytes = std::fs::read(discord::credentials_path(home, "wechat", bot)).ok()?;
    serde_json::from_slice::<Value>(&bytes).ok()?["token"]
        .as_str()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
}

fn taken(others: &[Value]) -> String {
    let who = match others {
        [one] => one["name"].as_str().unwrap_or("another bot"),
        _ => "another bot",
    };
    format!(
        "This WeChat is already connected to {who}. Disconnect {who} first, or scan with another WeChat."
    )
}

/// A QR code as an SVG path on a `size` by `size` grid, which every client
/// draws the same.
fn qr(url: &str) -> Value {
    let Ok(code) = qrcode::QrCode::new(url.as_bytes()) else {
        return Value::Null;
    };
    let size = code.width();
    let path: String = code
        .to_colors()
        .iter()
        .enumerate()
        .filter(|(_, color)| **color == qrcode::Color::Dark)
        .map(|(i, _)| format!("M{} {}h1v1h-1z", i % size, i / size))
        .collect();
    json!({"size": size, "path": path})
}

/// The input a WeChat message becomes: the same each time it is delivered, so
/// the chat takes it once.
fn input_id(bot: &str, message: &str) -> String {
    let digest = Sha256::digest(format!("wechat:{bot}:{message}"));
    uuid::Uuid::from_slice(&digest[..16])
        .expect("16 bytes")
        .to_string()
}

/// What was typed, or what WeChat heard in a voice message.
fn typed(message: &Value) -> String {
    let items = message["item_list"].as_array().into_iter().flatten();
    items
        .filter_map(|item| {
            item["text_item"]["text"]
                .as_str()
                .or(item["voice_item"]["text"].as_str())
        })
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .collect::<Vec<_>>()
        .join("\n")
}
/// The words of a message, with what it quotes ahead of them, as the apps quote.
pub(crate) fn inbound_text(message: &Value) -> String {
    let words = typed(message);
    let mut quotes = vec![];
    for item in message["item_list"].as_array().into_iter().flatten() {
        let quoted = &item["ref_msg"];
        if let Some(quoted) = quoted["message_item"]["text_item"]["text"]
            .as_str()
            .or(quoted["title"].as_str())
            .filter(|t| !t.trim().is_empty())
        {
            quotes.extend(quoted.trim().lines().map(|line| format!("> {line}")));
        }
    }
    if quotes.is_empty() || words.is_empty() {
        words
    } else {
        format!("{}\n\n{words}", quotes.join("\n"))
    }
}

/// A reply as WeChat shows it. WeChat draws the usual Markdown, but no picture
/// by its address, and a Hexbot tag leads nowhere there: both keep their words.
pub(crate) fn outbound(text: &str) -> Vec<String> {
    // Code comes first: brackets in it are no link.
    let link = regex::Regex::new(r"(?s:```.*?```)|`[^`\n]*`|!?\[([^\]\n]*)\]\(([^)\s]+)[^)\n]*\)")
        .unwrap();
    let text = link.replace_all(text, |c: &regex::Captures| {
        if c.get(2).is_none() {
            return c[0].to_owned();
        }
        let web = c[2].starts_with("https://") || c[2].starts_with("http://");
        if web && !c[0].starts_with('!') {
            c[0].to_owned()
        } else {
            c[1].to_owned()
        }
    });
    discord::chunks(&text, LIMIT)
}

/// A question card as a message: each question still open, with its choices
/// numbered.
fn question_text(card: &Value) -> Option<String> {
    let question = open_question(card)?;
    let mut text = question["question"]
        .as_str()
        .or(question["prompt"].as_str())?
        .trim()
        .to_owned();
    for (i, choice) in choices(question).iter().enumerate() {
        text.push_str(&format!("\n{}. {choice}", i + 1));
    }
    Some(text)
}
/// Which question a card asks now.
fn question_key(card: &Value) -> Option<String> {
    let question = open_question(card)?;
    Some(json!([card["request_id"], question["qid"]]).to_string())
}
/// The first question on a card with no answer yet.
fn open_question(card: &Value) -> Option<&Value> {
    match card["questions"].as_array() {
        Some(questions) => questions.iter().find(|q| {
            q["qid"]
                .as_str()
                .is_some_and(|qid| card["answers"].get(qid).is_none())
        }),
        None => Some(card),
    }
}
fn choices(question: &Value) -> Vec<&str> {
    question["choices"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c.as_str().or(c["label"].as_str()))
        .collect()
}
/// The number of a choice stands for it; anything else is the answer itself.
fn chosen(question: &Value, said: &str) -> String {
    let said = said.trim();
    said.trim_end_matches(['.', '。', '、'])
        .parse::<usize>()
        .ok()
        .and_then(|n| choices(question).get(n.checked_sub(1)?).copied())
        .unwrap_or(said)
        .to_owned()
}

/// WeChat's files are AES-128-ECB with PKCS#7 padding.
fn decrypt(mut data: Vec<u8>, key: &[u8; 16]) -> Option<Vec<u8>> {
    if data.is_empty() || !data.len().is_multiple_of(16) {
        return None;
    }
    let cipher = Aes128::new(GenericArray::from_slice(key));
    for block in data.chunks_exact_mut(16) {
        cipher.decrypt_block(GenericArray::from_mut_slice(block));
    }
    let pad = usize::from(*data.last()?);
    if !(1..=16).contains(&pad)
        || data[data.len() - pad..]
            .iter()
            .any(|b| usize::from(*b) != pad)
    {
        return None;
    }
    data.truncate(data.len() - pad);
    Some(data)
}
/// A file's key: an image's as hex, or base64 of the key or of its hex.
fn file_key(kind: &Value) -> Option<[u8; 16]> {
    let hex = |s: &str| -> Option<[u8; 16]> {
        (s.len() == 32 && s.is_ascii())
            .then(|| {
                (0..16)
                    .map(|i| u8::from_str_radix(&s[i * 2..i * 2 + 2], 16).ok())
                    .collect::<Option<Vec<_>>>()
            })
            .flatten()?
            .try_into()
            .ok()
    };
    if let Some(key) = kind["aeskey"].as_str().and_then(hex) {
        return Some(key);
    }
    let raw = STANDARD.decode(kind["media"]["aes_key"].as_str()?).ok()?;
    match raw.len() {
        16 => raw.try_into().ok(),
        _ => hex(std::str::from_utf8(&raw).ok()?),
    }
}

/// The photo, file or video in a message item, and what to call it. A voice
/// message WeChat transcribed is its words.
fn attachment(item: &Value) -> Option<(&Value, String)> {
    let has = |kind: &Value| kind["media"].is_object();
    if has(&item["image_item"]) {
        Some((&item["image_item"], "photo".into()))
    } else if has(&item["file_item"]) {
        let name = item["file_item"]["file_name"].as_str().unwrap_or("file");
        Some((&item["file_item"], name.to_owned()))
    } else if has(&item["video_item"]) {
        Some((&item["video_item"], "video.mp4".into()))
    } else {
        None
    }
}

impl WeChat {
    pub fn new(home: PathBuf, events: EventHub, runtime: Arc<Runtime>) -> Arc<Self> {
        // A stand-in for WeChat, for trying this without an account.
        match std::env::var("HEXBOT_WECHAT_URL") {
            Ok(url) if !url.is_empty() => {
                let cdn = format!("{}/c2c", url.trim_end_matches('/'));
                Self::with_endpoints(home, events, runtime, &url, &cdn, Duration::from_secs(1))
            }
            _ => Self::with_endpoints(home, events, runtime, API, CDN, Duration::from_secs(1)),
        }
    }
    pub fn with_endpoints(
        home: PathBuf,
        events: EventHub,
        runtime: Arc<Runtime>,
        api: &str,
        cdn: &str,
        second: Duration,
    ) -> Arc<Self> {
        Arc::new(Self {
            home,
            events,
            runtime,
            client: crate::http::client(120, 0).expect("HTTP client"),
            api: api.trim_end_matches('/').to_owned(),
            cdn: cdn.trim_end_matches('/').to_owned(),
            second,
            links: Mutex::default(),
            logins: Mutex::default(),
            asked: Mutex::default(),
            shown: Mutex::default(),
            events_task: Mutex::default(),
            lifecycle: Mutex::default(),
        })
    }

    /// Connect every bot that was connected, and listen for their replies.
    pub async fn start(self: &Arc<Self>) -> Result<()> {
        let me = self.clone();
        let mut hub = self.events.subscribe();
        let task = tokio::spawn(async move {
            loop {
                match hub.recv().await {
                    Ok(event) => me.heard(&event.frame["params"]),
                    // Each link looks for replies this missed (`show_typing`).
                    Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {}
                    Err(_) => break,
                }
            }
        });
        if let Some(old) = self
            .events_task
            .lock()
            .unwrap()
            .replace(task.abort_handle())
        {
            old.abort();
        }
        let conn = db::open(&self.home)?;
        // The chat forgets what still waited for the bot when the daemon
        // stopped, so it is handed over again. `take` knows what was not.
        conn.execute(
            "UPDATE wechat_messages SET status='new' WHERE status='sent'",
            [],
        )?;
        for row in rows(&conn, "SELECT bot FROM wechat_bots ORDER BY bot", &[])? {
            let bot = required(&row, "bot")?;
            match self.account(bot)? {
                Some(account) => self.link(account),
                None => self.set_status(bot, "error", Some(SIGNED_OUT)),
            }
        }
        Ok(())
    }

    pub async fn shutdown(&self) {
        if let Some(task) = self.events_task.lock().unwrap().take() {
            task.abort();
        }
        self.logins.lock().unwrap().clear();
        for (_, link) in self.links.lock().unwrap().drain() {
            link.task.abort();
        }
    }

    pub async fn call(
        self: &Arc<Self>,
        owner: &str,
        method: &str,
        p: &Value,
    ) -> Option<Result<Value>> {
        let method = method.strip_prefix("hexbot.wechat.")?;
        Some(
            async {
                user(&self.home, owner)?;
                let bot = required(p, "bot")?;
                bot_owner(&self.home, owner, bot)?;
                match method {
                    "get" => {}
                    "connect" => self.show_code(owner, bot).await?,
                    "verify" => self.verify(bot, required(p, "code")?)?,
                    "cancel" => {
                        self.logins.lock().unwrap().remove(bot);
                    }
                    "disconnect" => self.forget(bot)?,
                    _ => {
                        return Err(Error::new(
                            -32601,
                            format!("unknown method: hexbot.wechat.{method}"),
                        ));
                    }
                }
                self.status(bot)
            }
            .await,
        )
    }

    /// What the app shows for a bot: its connection, null when it has none,
    /// and the QR code being scanned, if any.
    fn status(&self, bot: &str) -> Result<Value> {
        let conn = db::open(&self.home)?;
        let connection = rows(
            &conn,
            "SELECT bot,status,error,connected_at FROM wechat_bots WHERE bot=?",
            &[&bot],
        )?
        .pop();
        let login = self.logins.lock().unwrap().get(bot).map(|login| {
            json!({
                "state": login.state,
                "error": login.error,
                "url": login.url,
                "qr": if login.state == "scan" { qr(&login.url) } else { Value::Null },
            })
        });
        Ok(json!({"wechat":connection,"login":login,"enabled":enabled(&conn, bot)?}))
    }

    fn changed(&self, bot: &str) {
        let owner = db::open(&self.home).and_then(|conn| {
            Ok(conn
                .query_row("SELECT owner_id FROM bots WHERE name=?", [bot], |r| {
                    r.get::<_, String>(0)
                })
                .optional()?)
        });
        if let Ok(Some(owner)) = owner {
            self.events
                .emit(&owner, None, "hexbot.wechat.changed", json!({"bot":bot}));
        }
    }

    fn set_status(&self, bot: &str, status: &str, error: Option<&str>) {
        let moved = db::open(&self.home).and_then(|conn| {
            Ok(conn.execute(
                "UPDATE wechat_bots SET status=?1,error=?2,updated_at=?3,connected_at=CASE WHEN ?1='online' THEN ?3 ELSE connected_at END WHERE bot=?4 AND (status<>?1 OR error IS NOT ?2)",
                params![status, error, now(), bot],
            )?)
        });
        match moved {
            Ok(0) => {}
            Ok(_) => self.changed(bot),
            Err(error) => eprintln!("WeChat: {bot} not marked {status}: {}", error.message),
        }
    }

    // ---- Requests

    /// Whether an address WeChat hands out may get a request: its own.
    fn trusted(&self, url: &str) -> bool {
        let Ok(url) = url::Url::parse(url) else {
            return false;
        };
        // The stand-in tests use is reached as it was given.
        let same = |own: &str| url::Url::parse(own).is_ok_and(|own| own.origin() == url.origin());
        same(&self.api)
            || same(&self.cdn)
            || (url.scheme() == "https"
                && url.host_str().is_some_and(|host| {
                    [".qq.com", ".wechat.com"]
                        .iter()
                        .any(|own| host.ends_with(own))
                }))
    }

    fn headers(request: reqwest::RequestBuilder) -> reqwest::RequestBuilder {
        let (major, minor, patch) = PROTOCOL;
        request.header("iLink-App-Id", APP_ID).header(
            "iLink-App-ClientVersion",
            ((major << 16) | (minor << 8) | patch).to_string(),
        )
    }

    async fn answer(
        &self,
        request: reqwest::RequestBuilder,
        seconds: u64,
    ) -> std::result::Result<Value, Trouble> {
        let failed = |e: reqwest::Error| {
            if e.is_timeout() && !e.is_connect() {
                Trouble::Quiet
            } else {
                Trouble::Offline(format!("Can't reach WeChat: {}", e.without_url()))
            }
        };
        let response = Self::headers(request)
            .timeout(Duration::from_secs(seconds))
            .send()
            .await
            .map_err(failed)?;
        let status = response.status();
        let body = response.text().await.map_err(failed)?;
        if status.is_server_error() || status.as_u16() == 429 {
            return Err(Trouble::Offline(format!("WeChat answered {status}.")));
        }
        if !status.is_success() {
            return Err(Trouble::Refused(format!("WeChat answered {status}.")));
        }
        let answer: Value = match body.trim() {
            "" => json!({}),
            body => serde_json::from_str(body)
                .map_err(|_| Trouble::Offline("WeChat's answer made no sense.".into()))?,
        };
        let codes = [&answer["ret"], &answer["errcode"]].map(|code| code.as_i64().unwrap_or(0));
        // Either says the bot was signed out.
        if codes.contains(&STALE) {
            return Err(Trouble::SignedOut);
        }
        match codes.into_iter().find(|code| *code != 0) {
            None => Ok(answer),
            Some(code) => Err(Trouble::Refused(format!(
                "WeChat refused: {} ({code}).",
                answer["errmsg"]
                    .as_str()
                    .filter(|m| !m.is_empty())
                    .unwrap_or("no reason given")
            ))),
        }
    }

    fn post(&self, url: String, token: Option<&str>, body: &Value) -> reqwest::RequestBuilder {
        let uin = STANDARD.encode(rand::random::<u32>().to_string());
        let request = self
            .client
            .post(url)
            .header("AuthorizationType", "ilink_bot_token")
            .header("X-WECHAT-UIN", uin)
            .json(body);
        match token {
            Some(token) => request.bearer_auth(token),
            None => request,
        }
    }

    async fn ask(
        &self,
        account: &Account,
        what: &str,
        mut body: Value,
        seconds: u64,
    ) -> std::result::Result<Value, Trouble> {
        let (major, minor, patch) = PROTOCOL;
        let version = crate::version();
        body["base_info"] = json!({
            "channel_version": format!("{major}.{minor}.{patch}/hexbot-{version}"),
            "bot_agent": format!("Hexbot/{version}"),
        });
        let url = format!("{}/ilink/bot/{what}", account.base);
        self.answer(self.post(url, Some(&account.token), &body), seconds)
            .await
    }

    // ---- Connecting

    /// Show a QR code for `bot`, in place of one already shown.
    async fn show_code(self: &Arc<Self>, owner: &str, bot: &str) -> Result<()> {
        if !enabled(&db::open(&self.home)?, bot)? {
            return Err(Error::new(
                NOT_ON,
                format!("Turn on WeChat for {bot} in Settings, Plugins."),
            ));
        }
        let (code, url) = self
            .new_code()
            .await
            .map_err(|e| Error::new(UNREACHABLE, e.text()))?;
        let id = id();
        let typed = Arc::new(Notify::new());
        let mut logins = self.logins.lock().unwrap();
        let (me, owner, name, login) = (
            self.clone(),
            owner.to_owned(),
            bot.to_owned(),
            (id.clone(), typed.clone()),
        );
        // It waits for `logins`, so it finds the login below in place.
        let task = tokio::spawn(async move {
            let (id, typed) = login;
            let scan = me.scan(&owner, &name, &id, &typed, code);
            let scanned = tokio::time::timeout(me.second * LOGIN, scan)
                .await
                .unwrap_or_else(|_| Err("That took too long. Show a new code.".into()));
            if let Err(error) = scanned {
                me.login(&name, &id, |login| {
                    login.state = "failed";
                    login.error = Some(error);
                });
            }
        });
        logins.insert(
            bot.to_owned(),
            Login {
                id,
                state: "scan",
                url,
                error: None,
                typed: None,
                code: typed,
                task: Some(task.abort_handle()),
            },
        );
        drop(logins);
        self.changed(bot);
        Ok(())
    }

    /// The digits WeChat shows on the phone, typed here.
    fn verify(&self, bot: &str, code: &str) -> Result<()> {
        let code = code.trim();
        if code.is_empty() || code.len() > 12 || !code.chars().all(|c| c.is_ascii_digit()) {
            return Err(Error::new(4202, "Type the digits WeChat shows."));
        }
        let mut logins = self.logins.lock().unwrap();
        let login = logins
            .get_mut(bot)
            .filter(|login| login.state == "code")
            .ok_or_else(|| Error::new(NO_LOGIN, "WeChat isn't asking for a code."))?;
        login.typed = Some(code.to_owned());
        login.state = "scanned";
        login.error = None;
        login.code.notify_one();
        Ok(())
    }

    /// Change a login that is still the one shown, and tell the apps.
    fn login(&self, bot: &str, id: &str, change: impl FnOnce(&mut Login)) {
        if let Some(login) = self
            .logins
            .lock()
            .unwrap()
            .get_mut(bot)
            .filter(|login| login.id == id)
        {
            change(login);
        } else {
            return;
        }
        self.changed(bot);
    }

    /// A new QR code: what to poll for, and the address it holds. WeChat is
    /// given the tokens saved here, so it can say one is already connected.
    async fn new_code(&self) -> std::result::Result<(String, String), Trouble> {
        let tokens = db::open(&self.home)
            .and_then(|conn| {
                rows(
                    &conn,
                    "SELECT bot FROM wechat_bots ORDER BY updated_at DESC LIMIT 10",
                    &[],
                )
            })
            .unwrap_or_default()
            .iter()
            .filter_map(|row| read_token(&self.home, row["bot"].as_str()?))
            .collect::<Vec<_>>();
        let url = format!("{}/ilink/bot/get_bot_qrcode?bot_type={BOT_TYPE}", self.api);
        let answer = self
            .answer(
                self.post(url, None, &json!({"local_token_list": tokens})),
                20,
            )
            .await?;
        match (
            answer["qrcode"].as_str(),
            answer["qrcode_img_content"].as_str(),
        ) {
            // The apps link to it.
            (Some(code), Some(url))
                if !code.is_empty()
                    && (url.starts_with("https://") || url.starts_with("http://")) =>
            {
                Ok((code.to_owned(), url.to_owned()))
            }
            _ => Err(Trouble::Refused("WeChat gave no QR code.".into())),
        }
    }

    /// Wait for the code to be scanned and confirmed, then connect. The error
    /// is what the app shows.
    async fn scan(
        self: &Arc<Self>,
        owner: &str,
        bot: &str,
        id: &str,
        typed: &Notify,
        mut code: String,
    ) -> std::result::Result<(), String> {
        let mut base = self.api.clone();
        let mut shown = 1;
        let mut digits: Option<String> = None;
        loop {
            let mut query = vec![("qrcode", code.clone())];
            query.extend(digits.clone().map(|d| ("verify_code", d)));
            let request = self
                .client
                .get(format!("{base}/ilink/bot/get_qrcode_status"))
                .query(&query);
            // As Tencent's plugin does: a poll that fails is asked again.
            let answer = self.answer(request, POLL).await.unwrap_or_default();
            match answer["status"].as_str().unwrap_or("wait") {
                "scaned" => {
                    digits = None;
                    self.login(bot, id, |login| login.state = "scanned");
                }
                "scaned_but_redirect" => {
                    if let Some(host) = answer["redirect_host"].as_str() {
                        let host = format!("https://{host}");
                        if !self.trusted(&host) {
                            return Err(format!(
                                "WeChat sent an address Hexbot doesn't know: {host}"
                            ));
                        }
                        base = host;
                    }
                    self.login(bot, id, |login| login.state = "scanned");
                }
                status if status.contains("need_verifycode") => {
                    let wrong = digits.is_some();
                    self.login(bot, id, |login| {
                        login.state = "code";
                        login.error = wrong.then(|| "Those digits didn't match.".into());
                    });
                    if tokio::time::timeout(self.second * 300, typed.notified())
                        .await
                        .is_err()
                    {
                        return Err("The digits weren't typed in time. Show a new code.".into());
                    }
                    digits = self
                        .logins
                        .lock()
                        .unwrap()
                        .get_mut(bot)
                        .and_then(|login| login.typed.take());
                    continue;
                }
                status @ ("expired" | "verify_code_blocked") => {
                    digits = None;
                    shown += 1;
                    if shown > CODES {
                        return Err(if status == "expired" {
                            "Nobody scanned the code. Show a new one.".into()
                        } else {
                            "The digits were wrong too many times. Try again later.".into()
                        });
                    }
                    let (next, url) = self.new_code().await.map_err(|e| e.text())?;
                    code = next;
                    base = self.api.clone();
                    self.login(bot, id, |login| {
                        login.state = "scan";
                        login.url = url;
                        login.error = None;
                    });
                }
                "binded_redirect" => {
                    // WeChat knows a token saved here: another bot's, or this
                    // bot's own still works.
                    let others = self.others(owner, bot).map_err(|e| e.message)?;
                    return match self.account(bot).map_err(|e| e.message)? {
                        Some(_) if !others.is_empty() => Err("This WeChat may be connected to another bot. Disconnect this one, then scan again.".into()),
                        Some(account) => {
                            self.set_status(bot, "connecting", None);
                            self.link(account);
                            self.logged_in(bot, id);
                            Ok(())
                        }
                        None => Err(taken(&others)),
                    };
                }
                "confirmed" => {
                    self.connect(owner, bot, &answer).map_err(|e| e.message)?;
                    self.logged_in(bot, id);
                    return Ok(());
                }
                _ => {}
            }
            tokio::time::sleep(self.second).await;
        }
    }

    fn logged_in(&self, bot: &str, id: &str) {
        let mut logins = self.logins.lock().unwrap();
        if logins.get(bot).is_some_and(|login| login.id == id)
            && let Some(mut login) = logins.remove(bot)
        {
            // This runs in the login's own task, which ends by itself.
            login.task = None;
        }
        drop(logins);
        self.changed(bot);
    }

    /// The other bots in WeChat, with the names of the owner's own.
    fn others(&self, owner: &str, bot: &str) -> Result<Vec<Value>> {
        rows(
            &db::open(&self.home)?,
            "SELECT CASE b.owner_id WHEN ? THEN COALESCE(NULLIF(b.display_name,''),b.name) END AS name FROM wechat_bots w JOIN bots b ON b.name=w.bot WHERE w.bot<>?",
            &[&owner, &bot],
        )
    }

    /// Save a confirmed login and start its link.
    fn connect(self: &Arc<Self>, owner: &str, bot: &str, answer: &Value) -> Result<()> {
        let field = |key: &str| {
            answer[key]
                .as_str()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| Error::new(UNREACHABLE, "WeChat's login was incomplete. Try again."))
        };
        let (token, account_id, person) = (
            field("bot_token")?,
            field("ilink_bot_id")?,
            field("ilink_user_id")?,
        );
        let base = match answer["baseurl"].as_str().filter(|b| !b.is_empty()) {
            Some(base) if self.trusted(base) => base.trim_end_matches('/'),
            Some(base) => {
                return Err(Error::new(
                    UNREACHABLE,
                    format!("WeChat sent an address Hexbot doesn't know: {base}"),
                ));
            }
            None => &self.api,
        };
        let _lifecycle = self.lifecycle.lock().unwrap();
        // The bot may have lost WeChat, or be gone, since its code was shown.
        bot_owner(&self.home, owner, bot)?;
        // One ClawBot is one bot's: the bot connected last has it.
        let others = rows(
            &db::open(&self.home)?,
            "SELECT bot FROM wechat_bots WHERE account_id=? AND bot<>?",
            &[&account_id, &bot],
        )?;
        for other in others.iter().filter_map(|row| row["bot"].as_str()) {
            self.drop_connection(other)?;
            self.changed(other);
        }
        let conn = db::open(&self.home)?;
        // The same person signing in again keeps the replies that wait and what
        // was already taken.
        let same: bool = conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM wechat_bots WHERE bot=? AND user_id=?)",
            [bot, person],
            |r| r.get(0),
        )?;
        if !same {
            self.drop_connection(bot)?;
        } else if let Some(link) = self.links.lock().unwrap().remove(bot) {
            link.task.abort();
        }
        discord::write_credentials(&self.home, "wechat", bot, &json!({"token":token}))?;
        if conn.execute(
            "INSERT INTO wechat_bots(bot,owner_id,account_id,user_id,base_url,updated_at) SELECT ?1,?2,?3,?4,?5,?6 WHERE EXISTS(SELECT 1 FROM wechat_plugin WHERE bot=?1) \
             ON CONFLICT(bot) DO UPDATE SET owner_id=excluded.owner_id,account_id=excluded.account_id,base_url=excluded.base_url,updated_at=excluded.updated_at,status='connecting',error=NULL,cursor='',\
             context_token=CASE account_id WHEN excluded.account_id THEN context_token END",
            params![bot, owner, account_id, person, base, now()],
        )? == 0
        {
            let _ = std::fs::remove_file(discord::credentials_path(&self.home, "wechat", bot));
            return Err(Error::new(
                NOT_ON,
                format!("Turn on WeChat for {bot} in Settings, Plugins."),
            ));
        }
        if let Some(account) = self.account(bot)? {
            self.link(account);
        }
        Ok(())
    }

    /// Disconnect a bot: its link stops and its token goes. What was said
    /// stays in its chat.
    pub fn forget(&self, bot: &str) -> Result<()> {
        self.logins.lock().unwrap().remove(bot);
        let _lifecycle = self.lifecycle.lock().unwrap();
        self.drop_connection(bot)?;
        self.changed(bot);
        Ok(())
    }
    fn drop_connection(&self, bot: &str) -> Result<()> {
        if let Some(link) = self.links.lock().unwrap().remove(bot) {
            link.task.abort();
        }
        self.asked.lock().unwrap().remove(bot);
        self.shown.lock().unwrap().remove(bot);
        drop_saved(&self.home, bot)
    }

    fn account(&self, bot: &str) -> Result<Option<Account>> {
        let Some(row) = rows(
            &db::open(&self.home)?,
            "SELECT owner_id,user_id,base_url FROM wechat_bots WHERE bot=?",
            &[&bot],
        )?
        .pop() else {
            return Ok(None);
        };
        Ok(read_token(&self.home, bot).map(|token| Account {
            owner: row["owner_id"].as_str().unwrap_or("").to_owned(),
            bot: bot.to_owned(),
            token,
            user: row["user_id"].as_str().unwrap_or("").to_owned(),
            base: row["base_url"].as_str().unwrap_or("").to_owned(),
        }))
    }

    // ---- A connected bot

    fn link(self: &Arc<Self>, account: Account) {
        let wake = Arc::new(Wake::default());
        let (me, bot, awake) = (self.clone(), account.bot.clone(), wake.clone());
        let task = tokio::spawn(async move {
            tokio::join!(
                me.receive(&account, &awake),
                me.hand_over(&account, &awake),
                me.deliver(&account, &awake),
                me.show_typing(&account, &awake),
            );
        });
        let link = Link {
            task: task.abort_handle(),
            wake,
        };
        if let Some(old) = self.links.lock().unwrap().insert(bot, link) {
            old.task.abort();
        }
    }

    /// Read what is written to the bot, for as long as it is connected.
    async fn receive(&self, account: &Account, wake: &Wake) {
        let bot = &account.bot;
        // WeChat shows the bot as there; its messages come without it too.
        if self
            .ask(account, "msg/notifystart", json!({}), 10)
            .await
            .is_ok()
        {
            self.set_status(bot, "online", None);
        }
        let mut failures = 0;
        loop {
            let cursor: String = db::open(&self.home)
                .and_then(|conn| {
                    Ok(conn.query_row(
                        "SELECT cursor FROM wechat_bots WHERE bot=?",
                        [bot],
                        |r| r.get(0),
                    )?)
                })
                .unwrap_or_default();
            let updates = self
                .ask(
                    account,
                    "getupdates",
                    json!({"get_updates_buf": cursor}),
                    POLL,
                )
                .await;
            let trouble = match updates {
                Ok(updates) => match self.keep(account, &updates) {
                    Ok(kept) => {
                        failures = 0;
                        self.set_status(bot, "online", None);
                        if kept {
                            wake.inbox.notify_one();
                            // A new message lets waiting replies through.
                            wake.outbox.notify_one();
                        }
                        continue;
                    }
                    Err(error) => Trouble::Offline(error.message),
                },
                Err(Trouble::Quiet) => continue,
                Err(trouble) => trouble,
            };
            failures += 1;
            eprintln!("WeChat: {bot} can't read messages: {}", trouble.text());
            let wait = match trouble {
                Trouble::SignedOut => {
                    self.set_status(bot, "error", Some(SIGNED_OUT));
                    // WeChat sometimes takes the token again later.
                    3600
                }
                _ if failures < 3 => 2,
                _ => {
                    self.set_status(bot, "connecting", None);
                    30
                }
            };
            tokio::time::sleep(self.second * wait).await;
        }
    }

    /// Save what arrived together with where WeChat was read to, so nothing is
    /// lost or taken twice. Whether anything new came for the bot.
    fn keep(&self, account: &Account, updates: &Value) -> Result<bool> {
        let bot = &account.bot;
        // It can answer only a question that had arrived when it was written.
        let shown = self.shown.lock().unwrap().get(bot).cloned();
        let mut kept = false;
        let mut conn = db::open(&self.home)?;
        let tx = conn.transaction()?;
        for message in updates["msgs"].as_array().into_iter().flatten() {
            // Only the person who scanned the code, one to one.
            if message["from_user_id"] != account.user
                || message["message_type"] == 2
                || message["group_id"].as_str().is_some_and(|g| !g.is_empty())
            {
                continue;
            }
            let id = match &message["message_id"] {
                Value::String(id) => id.clone(),
                Value::Number(id) => id.to_string(),
                _ => format!("{}:{}", message["seq"], message["create_time_ms"]),
            };
            let mut payload = message.clone();
            payload["question"] = json!(shown);
            kept |= tx.execute(
                "INSERT OR IGNORE INTO wechat_messages(bot,message_id,input_id,payload,created_at) VALUES (?,?,?,?,?)",
                params![bot, id, input_id(bot, &id), payload.to_string(), now()],
            )? > 0;
            if let Some(context) = message["context_token"].as_str().filter(|c| !c.is_empty()) {
                tx.execute(
                    "UPDATE wechat_bots SET context_token=? WHERE bot=?",
                    params![context, bot],
                )?;
            }
        }
        if let Some(cursor) = updates["get_updates_buf"]
            .as_str()
            .filter(|c| !c.is_empty())
        {
            tx.execute(
                "UPDATE wechat_bots SET cursor=? WHERE bot=?",
                params![cursor, bot],
            )?;
        }
        // Answered messages stay long enough to know one sent again.
        tx.execute(
            "DELETE FROM wechat_messages WHERE bot=? AND status='done' AND created_at<?",
            params![bot, now() - 7. * TOO_OLD],
        )?;
        tx.commit()?;
        Ok(kept)
    }

    /// Put what arrived into the bot's chat, one message at a time.
    async fn hand_over(&self, account: &Account, wake: &Wake) {
        let mut tries = 0;
        loop {
            let next = db::open(&self.home).and_then(|conn| {
                rows(
                    &conn,
                    "SELECT id,input_id,payload FROM wechat_messages WHERE bot=? AND status='new' ORDER BY id LIMIT 1",
                    &[&account.bot],
                )
            });
            let row = match next.map(|mut rows| rows.pop()) {
                Ok(Some(row)) => row,
                Ok(None) => {
                    wake.inbox.notified().await;
                    continue;
                }
                Err(error) => {
                    eprintln!("WeChat: {} can't read its messages: {}", account.bot, error);
                    tokio::time::sleep(self.second * 30).await;
                    continue;
                }
            };
            let key = row["id"].as_i64().unwrap_or(0);
            let status = match self.take(account, &row).await {
                Ok(status) => status,
                // The bot may be starting again, or the daemon stopping: the
                // message waits. A bot that keeps refusing says why.
                Err(error)
                    if matches!(error.code, 4001 | 5201)
                        && (tries < 2 || self.runtime.stopping()) =>
                {
                    tries += 1;
                    tokio::time::sleep(self.second * 30).await;
                    continue;
                }
                Err(error) => {
                    self.say(
                        account,
                        &format!("Hexbot couldn't take that message: {}", error.message),
                    );
                    "done"
                }
            };
            tries = 0;
            // A quick reply may have finished it already.
            let marked = db::open(&self.home).and_then(|conn| {
                Ok(conn.execute(
                    "UPDATE wechat_messages SET status=?1,payload=CASE ?1 WHEN 'sent' THEN payload END WHERE id=?2 AND status='new'",
                    params![status, key],
                )?)
            });
            if let Err(error) = marked {
                eprintln!("WeChat: a message was not marked taken: {}", error.message);
                tokio::time::sleep(self.second * 30).await;
            }
            wake.typing.notify_one();
        }
    }

    async fn take(&self, account: &Account, row: &Value) -> Result<&'static str> {
        let message = json_field(&row["payload"]);
        let text = inbound_text(&message);
        let items = message["item_list"].as_array().cloned().unwrap_or_default();
        let files = items.iter().filter_map(attachment).collect::<Vec<_>>();
        if files.is_empty() {
            if text.is_empty() {
                let voice = items.iter().any(|item| item["voice_item"].is_object());
                self.say(
                    account,
                    if voice {
                        "WeChat sent that voice message without its words, so it can't be read. Type it instead."
                    } else {
                        "Hexbot can't read that kind of message. Send text, a photo or a file."
                    },
                );
                return Ok("done");
            }
            if let Some(question) = message["question"].as_str()
                && self
                    .answer_question(account, question, &typed(&message))
                    .await?
            {
                return Ok("done");
            }
        }
        let section = {
            let (home, owner, bot) = (
                self.home.clone(),
                account.owner.clone(),
                account.bot.clone(),
            );
            tokio::task::spawn_blocking(move || crate::catalog::chat_section(&home, &owner, &bot))
                .await
                .map_err(|e| Error::new(5200, e.to_string()))??
        };
        let stored = required(&section, "id")?;
        // Before it is sent: its reply can finish first, and looks for it.
        db::open(&self.home)?.execute(
            "UPDATE wechat_messages SET section_id=? WHERE id=?",
            params![stored, row["id"].as_i64()],
        )?;
        let opened = self
            .chat(
                account,
                "hexbot.sections.open",
                json!({"id":stored,"history_limit":1}),
            )
            .await?;
        let live = required(&opened["section"], "live_session_id")?;
        let input = required(row, "input_id")?;
        let reserved = |error: &Error| error.message == "input_id is already reserved";
        match crate::runtime_store::check_input_id(&self.home, input) {
            // Taken before the daemon stopped.
            Err(error) if reserved(&error) => return Ok("sent"),
            fresh => fresh?,
        }
        let mut attached = vec![];
        let sent = async {
            for (file, name) in files {
                match self.attach(account, live, file, &name).await {
                    Ok(id) => attached.push(id),
                    // The chat closed meanwhile, or the daemon stops: all of
                    // it is tried again.
                    Err(error) if matches!(error.code, 4001 | 5201) => return Err(error),
                    Err(error) => self.say(account, &format!("{name}: {}", error.message)),
                }
            }
            if text.is_empty() && attached.is_empty() {
                return Ok(Value::Null);
            }
            // Several short messages in a row are how people write in WeChat:
            // each waits its turn instead of cutting the reply off.
            let p = json!({"session_id":live,"text":text,"attachments":attached,"input_id":input,"queued":true});
            self.chat(account, "prompt.submit", p).await
        }
        .await;
        match sent {
            // The chat summarises without a run, so no reply is announced.
            Ok(sent) if sent["status"] == "completed" => {
                self.say(account, "Older messages summarised.")
            }
            Ok(Value::Null) => {}
            Ok(_) => return Ok("sent"),
            Err(error) => {
                // Left there, they would go with the chat's next message.
                for id in attached {
                    let p = json!({"session_id":live,"id":id});
                    let _ = self.chat(account, "attachments.remove", p).await;
                }
                // A link before this one was still sending it.
                return if reserved(&error) {
                    Ok("sent")
                } else {
                    Err(error)
                };
            }
        }
        Ok("done")
    }

    async fn chat(&self, account: &Account, method: &str, p: Value) -> Result<Value> {
        self.runtime
            .call(&account.owner, method, &p)
            .await
            .unwrap_or_else(|| Err(Error::new(5201, "daemon is shutting down")))
    }

    /// A message answers the question (`question_key`) it was written after,
    /// while that waits.
    async fn answer_question(&self, account: &Account, key: &str, text: &str) -> Result<bool> {
        let section: Option<String> = db::open(&self.home)?
            .query_row(
                "SELECT section_id FROM wechat_messages WHERE bot=? AND section_id IS NOT NULL ORDER BY id DESC LIMIT 1",
                [&account.bot],
                |r| r.get(0),
            )
            .optional()?;
        let Some((live, waiting, _)) =
            section.and_then(|stored| self.runtime.waiting_cards(&stored))
        else {
            return Ok(false);
        };
        let Some(mut card) = waiting
            .into_iter()
            .find(|card| question_key(card).as_deref() == Some(key))
        else {
            return Ok(false);
        };
        let Some(question) = open_question(&card).cloned() else {
            return Ok(false);
        };
        let answer = chosen(&question, text);
        let mut p = json!({"session_id":live,"request_id":card["request_id"],"answer":answer});
        if card["questions"].is_array() {
            p["question_id"] = question["qid"].clone();
        }
        match self.chat(account, "clarify.respond", p).await {
            Ok(_) => {}
            // Answered in an app a moment ago: this is a message of its own.
            Err(error) if matches!(error.code, 4202 | 4204) => return Ok(false),
            Err(error) => return Err(error),
        }
        if let Some(qid) = question["qid"].as_str()
            && card["questions"].is_array()
        {
            if !card["answers"].is_object() {
                card["answers"] = json!({});
            }
            card["answers"][qid] = json!(answer);
            self.ask_next(&account.bot, &card)?;
        }
        Ok(true)
    }

    /// Download a file from WeChat and attach it to the chat's next message.
    async fn attach(
        &self,
        account: &Account,
        live: &str,
        file: &Value,
        name: &str,
    ) -> Result<Value> {
        let lost = || {
            Error::new(
                UNREACHABLE,
                "WeChat didn't hand over this file. Send it again.",
            )
        };
        let media = &file["media"];
        let url = match (
            media["full_url"].as_str().filter(|u| self.trusted(u)),
            media["encrypt_query_param"].as_str(),
        ) {
            (Some(url), _) => url::Url::parse(url),
            (None, Some(query)) => url::Url::parse_with_params(
                &format!("{}/download", self.cdn),
                [("encrypted_query_param", query)],
            ),
            _ => return Err(lost()),
        }
        .map_err(|_| lost())?;
        let mut response = self.client.get(url).send().await.map_err(|_| lost())?;
        if !response.status().is_success() {
            return Err(lost());
        }
        let mut data = vec![];
        while let Some(chunk) = response.chunk().await.map_err(|_| lost())? {
            data.extend_from_slice(&chunk);
            if data.len() > FILE_LIMIT + 16 {
                return Err(Error::new(
                    4202,
                    format!("This file is over {} MiB.", FILE_LIMIT / 1024 / 1024),
                ));
            }
        }
        let data = match file_key(file) {
            Some(key) => decrypt(data, &key).ok_or_else(lost)?,
            None => data,
        };
        let kind = match data.as_slice() {
            [0xff, 0xd8, 0xff, ..] => Some("jpg"),
            [b'G', b'I', b'F', b'8', ..] => Some("gif"),
            [0x89, b'P', b'N', b'G', ..] => Some("png"),
            [
                b'R',
                b'I',
                b'F',
                b'F',
                _,
                _,
                _,
                _,
                b'W',
                b'E',
                b'B',
                b'P',
                ..,
            ] => Some("webp"),
            _ => None,
        };
        let encoded = STANDARD.encode(&data);
        let attached = match kind {
            Some(kind) => {
                let name = if name == "photo" {
                    format!("photo.{kind}")
                } else {
                    name.to_owned()
                };
                let p = json!({"session_id":live,"filename":name,"content_base64":encoded});
                self.chat(account, "image.attach_bytes", p).await?
            }
            None => {
                let url = format!("data:application/octet-stream;base64,{encoded}");
                let p = json!({"session_id":live,"name":name,"data_url":url});
                self.chat(account, "file.attach", p).await?
            }
        };
        Ok(attached["id"].clone())
    }

    /// What happens in the bots' chats: replies, and cards that wait.
    fn heard(&self, event: &Value) {
        let kind = event["type"].as_str().unwrap_or("");
        if !matches!(
            kind,
            "message.start"
                | "message.complete"
                | "approval.request"
                | "clarify.request"
                | "clarify.resolved"
        ) {
            return;
        }
        let p = &event["payload"];
        let (Some(bot), Some(section)) = (p["bot"].as_str(), p["section_id"].as_str()) else {
            return;
        };
        if !self.links.lock().unwrap().contains_key(bot) {
            return;
        }
        let result = match kind {
            // At a start, another message joined the run: the one before has
            // its answer.
            "message.complete" | "message.start" => self.settle(bot, section, Some((kind, p))),
            "clarify.resolved" => self.next_question(bot, section, p),
            _ => self.ask_owner(bot, section, kind, p),
        };
        if let Err(error) = result {
            eprintln!("WeChat: {bot}'s reply is not on its way: {}", error.message);
        }
    }

    fn waiting(&self, bot: &str) -> Result<Vec<Value>> {
        rows(
            &db::open(&self.home)?,
            "SELECT id,input_id,section_id,status,payload,created_at FROM wechat_messages WHERE bot=? AND section_id IS NOT NULL AND status<>'done' ORDER BY id",
            &[&bot],
        )
    }

    /// A card came up while the bot works on something said in WeChat.
    fn ask_owner(&self, bot: &str, section: &str, kind: &str, card: &Value) -> Result<()> {
        // One that waits behind something said in Hexbot has no part in it.
        let mut working = false;
        for row in self.waiting(bot)? {
            let input = required(&row, "input_id")?;
            working |= row["section_id"] == section
                && crate::runtime_store::pi_took(&self.home, input)?
                && crate::runtime_store::answer_to(&self.home, section, input)?
                    .is_some_and(|answer| answer.closed.is_none());
        }
        let (Some(request), Some((_, questions, open))) = (
            card["request_id"].as_str(),
            self.runtime.waiting_cards(section),
        ) else {
            return Ok(());
        };
        if !working {
            return Ok(());
        }
        {
            let mut asked = self.asked.lock().unwrap();
            let asked = asked.entry(bot.to_owned()).or_default();
            asked.retain(|id| open.contains(id));
            // A client that opens the chat has its cards sent again.
            if asked.iter().any(|id| id == request) {
                return Ok(());
            }
            // One question at a time, so an answer has one to go to.
            if kind == "clarify.request"
                && questions
                    .iter()
                    .any(|q| asked.iter().any(|id| q["request_id"] == *id))
            {
                return Ok(());
            }
            asked.push(request.to_owned());
        }
        if kind == "approval.request" {
            let title = crate::dreaming::heartbeat::card_words(kind, card);
            let text = format!("{title}\n\nApprove or deny it in Hexbot.");
            return self.enqueue(bot, &text, None, None);
        }
        self.ask_next(bot, card)
    }
    /// A card was answered: its question isn't sent any more, and the next one,
    /// which waited for it, is. That one can be on its way already.
    fn next_question(&self, bot: &str, section: &str, card: &Value) -> Result<()> {
        db::open(&self.home)?.execute(
            "DELETE FROM wechat_outbox WHERE bot=? AND json_extract(question,'$[0]')=?",
            params![bot, card["request_id"].as_str()],
        )?;
        let waiting = self.runtime.waiting_cards(section);
        for question in waiting.map(|(_, questions, _)| questions).iter().flatten() {
            self.ask_owner(bot, section, "clarify.request", question)?;
        }
        Ok(())
    }
    /// Ask a card's first question that has no answer yet.
    fn ask_next(&self, bot: &str, card: &Value) -> Result<()> {
        match question_text(card) {
            Some(text) => self.enqueue(bot, &text, None, question_key(card)),
            None => Ok(()),
        }
    }

    /// Send the replies that are ready to messages from WeChat. `event` is the
    /// run that just ended or went on to the next message, when that is why
    /// this looks.
    fn settle(&self, bot: &str, section: &str, event: Option<(&str, &Value)>) -> Result<()> {
        let ended = event.and_then(|(kind, p)| (kind == "message.complete").then_some(p));
        let error = event.and_then(|(_, p)| p["error"].as_str());
        // Read first: a message handed over since would look forgotten.
        let waiting = self.waiting(bot)?;
        let working = self.runtime.working(section);
        for row in waiting {
            if row["section_id"] != section {
                continue;
            }
            let key = row["id"].as_i64().unwrap_or(0);
            let input = required(&row, "input_id")?;
            let Some(answer) = crate::runtime_store::answer_to(&self.home, section, input)? else {
                if row["created_at"].as_f64().unwrap_or(0.) < now() - TOO_OLD {
                    self.done(key)?;
                } else if !working && row["status"] == "sent" {
                    if crate::runtime_store::pi_took(&self.home, input)? {
                        // Recalled in an app.
                        self.done(key)?;
                        continue;
                    }
                    // It waited for the bot when Pi went away.
                    let words = typed(&json_field(&row["payload"]));
                    let words: String = words.chars().take(60).collect();
                    let which = if words.is_empty() {
                        "A file".into()
                    } else {
                        format!("“{words}”")
                    };
                    let text = format!("{which} wasn't answered. Send it again.");
                    self.enqueue(bot, &text, Some(key), None)?;
                }
                continue;
            };
            // Stopped, what waited behind it is still being handed back.
            let stopped = ended.is_some_and(|end| end["interrupted"] == true);
            // The next run may have started by now, or ended too: this end is
            // for what was said in its own turns.
            let turns = ended.and_then(|end| end["turns"].as_array());
            let ran = |turn: &Value| turns.is_some_and(|turns| turns.contains(turn));
            let over = ran(&answer.turn) && !answer.closed.as_ref().is_some_and(ran);
            let open = answer.closed.is_none() || over;
            let other = turns.is_some() && answer.turn.is_string();
            if open && !over && (other || working && !stopped) {
                continue;
            }
            let mut text = answer.text;
            // The error is the open message's, or the one's just closed.
            if let Some(error) = error.filter(|_| !stopped && open == ended.is_some()) {
                // Words before a tool are not the answer.
                text = format!("{text}\n\nI couldn't finish: {error}")
                    .trim()
                    .to_owned();
            } else if text.trim().is_empty() && open {
                text = match ended {
                    // Stopped by the user, who knows.
                    Some(_) if stopped => String::new(),
                    Some(_) => "Done.".into(),
                    None => "Open Hexbot to see how this ended.".into(),
                };
            }
            if answer.extras {
                text.push_str("\n\nThere is more with this reply in Hexbot.");
            }
            if text.trim().is_empty() {
                self.done(key)?;
            } else {
                self.enqueue(bot, &text, Some(key), None)?;
            }
        }
        Ok(())
    }
    fn done(&self, key: i64) -> Result<()> {
        db::open(&self.home)?.execute(
            "UPDATE wechat_messages SET status='done',payload=NULL WHERE id=?",
            [key],
        )?;
        Ok(())
    }

    fn say(&self, account: &Account, text: &str) {
        if let Err(error) = self.enqueue(&account.bot, text, None, None) {
            eprintln!("WeChat: {} can't answer: {}", account.bot, error.message);
        }
    }

    /// Queue a message for WeChat. `answers`: the message it settles, once.
    /// `question`: the one it asks.
    fn enqueue(
        &self,
        bot: &str,
        text: &str,
        answers: Option<i64>,
        question: Option<String>,
    ) -> Result<()> {
        let mut conn = db::open(&self.home)?;
        let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        if let Some(key) = answers
            && tx.execute(
                "UPDATE wechat_messages SET status='done',payload=NULL WHERE id=? AND status<>'done'",
                [key],
            )? == 0
        {
            return Ok(());
        }
        for part in outbound(text) {
            tx.execute(
                "INSERT INTO wechat_outbox(bot,client_id,text,created_at,question) SELECT ?1,?2,?3,?4,?5 WHERE EXISTS(SELECT 1 FROM wechat_bots WHERE bot=?1)",
                params![bot, format!("hexbot-{}", id()), part, now(), question],
            )?;
        }
        tx.commit()?;
        if let Some(link) = self.links.lock().unwrap().get(bot) {
            link.wake.outbox.notify_one();
        }
        Ok(())
    }

    /// Send what is queued, in order. What WeChat refuses waits for the user's
    /// next message, which brings a new context to answer in.
    async fn deliver(&self, account: &Account, wake: &Wake) {
        let mut refused = Value::Null;
        loop {
            match self.send_next(account, &mut refused).await {
                Ok(true) => {}
                Ok(false) => wake.outbox.notified().await,
                Err(trouble) => {
                    eprintln!("WeChat: {} can't answer: {}", account.bot, trouble.text());
                    match trouble {
                        Trouble::Offline(_) | Trouble::Quiet => {
                            tokio::time::sleep(self.second * 30).await;
                        }
                        Trouble::SignedOut => {
                            self.set_status(&account.bot, "error", Some(SIGNED_OUT));
                            wake.outbox.notified().await;
                        }
                        Trouble::Refused(_) => wake.outbox.notified().await,
                    }
                }
            }
        }
    }
    /// `refused` is the row and context WeChat last refused: refused in a newer
    /// context too, it goes, or no later reply would.
    async fn send_next(
        &self,
        account: &Account,
        refused: &mut Value,
    ) -> std::result::Result<bool, Trouble> {
        let local = |e: Error| Trouble::Offline(e.message);
        let row = db::open(&self.home)
            .and_then(|conn| {
                conn.execute(
                    "DELETE FROM wechat_outbox WHERE bot=? AND created_at<?",
                    params![account.bot, now() - TOO_OLD],
                )?;
                rows(
                    &conn,
                    "SELECT o.id,o.client_id,o.text,o.question,b.context_token FROM wechat_outbox o JOIN wechat_bots b ON b.bot=o.bot WHERE o.bot=? ORDER BY o.id LIMIT 1",
                    &[&account.bot],
                )
            })
            .map_err(local)?
            .pop();
        let Some(row) = row else {
            return Ok(false);
        };
        let sent = self
            .ask(
                account,
                "sendmessage",
                json!({"msg":{
                    "from_user_id": "",
                    "to_user_id": account.user,
                    "client_id": row["client_id"],
                    "message_type": 2,
                    "message_state": 2,
                    "context_token": row["context_token"],
                    "item_list": [{"type":1,"text_item":{"text":row["text"]}}],
                }}),
                15,
            )
            .await;
        match sent {
            Ok(_) => {
                if let Some(question) = row["question"].as_str() {
                    let mut shown = self.shown.lock().unwrap();
                    shown.insert(account.bot.clone(), question.to_owned());
                }
            }
            Err(Trouble::Refused(_))
                if refused[0] == row["client_id"] && refused[1] != row["context_token"] => {}
            Err(trouble) => {
                if matches!(trouble, Trouble::Refused(_)) {
                    *refused = json!([row["client_id"], row["context_token"]]);
                }
                return Err(trouble);
            }
        }
        db::open(&self.home)
            .and_then(|conn| {
                Ok(conn.execute("DELETE FROM wechat_outbox WHERE id=?", [row["id"].as_i64()])?)
            })
            .map_err(local)?;
        Ok(true)
    }

    /// Show the bot typing in WeChat while it works on something said there,
    /// and look for a reply whose end was missed.
    async fn show_typing(&self, account: &Account, wake: &Wake) {
        let mut ticket: Option<Value> = None;
        let mut typing = false;
        let mut idle = 0;
        loop {
            let waiting = self.waiting(&account.bot).unwrap_or_default();
            let section = waiting.last().and_then(|row| row["section_id"].as_str());
            let works = section.is_some_and(|section| self.runtime.working(section));
            if works && ticket.is_none() {
                ticket = self.typing_ticket(account).await;
            }
            if let Some(current) = ticket.clone().filter(|_| works || typing) {
                let status = if works { 1 } else { 2 };
                let p =
                    json!({"ilink_user_id":account.user,"typing_ticket":current,"status":status});
                if self.ask(account, "sendtyping", p, 10).await.is_err() {
                    // Tickets run out: the next look asks for another.
                    ticket = None;
                }
            }
            typing = works;
            match section {
                Some(section) => {
                    idle = if works { 0 } else { idle + 1 };
                    // A reply is sent when its run ends (`heard`). A minute
                    // without one means that was missed.
                    if idle > 12 {
                        idle = 0;
                        if let Err(error) = self.settle(&account.bot, section, None) {
                            eprintln!("WeChat: {} can't answer: {}", account.bot, error.message);
                        }
                    }
                    let _ = tokio::time::timeout(self.second * 5, wake.typing.notified()).await;
                }
                None => {
                    ticket = None;
                    wake.typing.notified().await;
                }
            }
        }
    }
    async fn typing_ticket(&self, account: &Account) -> Option<Value> {
        let context: Option<String> = db::open(&self.home)
            .ok()?
            .query_row(
                "SELECT context_token FROM wechat_bots WHERE bot=?",
                [&account.bot],
                |r| r.get(0),
            )
            .ok()?;
        let config = self
            .ask(
                account,
                "getconfig",
                json!({"ilink_user_id":account.user,"context_token":context}),
                10,
            )
            .await
            .ok()?;
        config["typing_ticket"]
            .as_str()
            .filter(|t| !t.is_empty())
            .map(|t| json!(t))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_message_reads_as_its_words_with_what_it_quotes_ahead() {
        let text = |items: Value| inbound_text(&json!({"item_list": items}));
        assert_eq!(text(json!([{"type":1,"text_item":{"text":" Hi "}}])), "Hi");
        assert_eq!(
            text(json!([{"type":3,"voice_item":{"text":"Remind me at five"}}])),
            "Remind me at five"
        );
        assert_eq!(
            text(
                json!([{"type":1,"text_item":{"text":"Why?"},"ref_msg":{"message_item":{"text_item":{"text":"It rains.\nStay in."}}}}])
            ),
            "> It rains.\n> Stay in.\n\nWhy?"
        );
        assert_eq!(text(json!([{"type":2,"image_item":{}}])), "");
    }

    #[test]
    fn a_reply_keeps_web_links_and_only_the_words_of_the_rest() {
        assert_eq!(
            outbound(
                "See [the plan](hexbot:file//tmp/a.md) by [@owl](@owl), ![A cat](https://x.test/c.png) and [news](https://x.test/n). Run `on[name](event)`."
            ),
            ["See the plan by @owl, A cat and [news](https://x.test/n). Run `on[name](event)`."]
        );
        let long = "word ".repeat(1700);
        let parts = outbound(&long);
        assert_eq!(parts.len(), 3);
        assert!(parts.iter().all(|p| p.chars().count() <= LIMIT));
        assert!(outbound("  ").is_empty());
    }

    #[test]
    fn a_question_lists_its_choices_and_takes_a_number_or_words() {
        let mut card = json!({"questions":[
            {"qid":"color","question":"Color?","choices":["red","blue"]},
            {"qid":"shape","question":"Shape?"}
        ]});
        assert_eq!(question_text(&card).unwrap(), "Color?\n1. red\n2. blue");
        let question = open_question(&card).unwrap().clone();
        assert_eq!(chosen(&question, "2"), "blue");
        assert_eq!(chosen(&question, " 1. "), "red");
        assert_eq!(chosen(&question, "0"), "0");
        assert_eq!(chosen(&question, "3"), "3");
        assert_eq!(chosen(&question, "green"), "green");
        card["answers"] = json!({"color":"blue"});
        assert_eq!(question_text(&card).unwrap(), "Shape?");
        card["answers"]["shape"] = json!("round");
        assert_eq!(question_text(&card), None);
        assert_eq!(
            question_text(&json!({"question":"Go on?"})).unwrap(),
            "Go on?"
        );
    }

    #[test]
    fn a_file_opens_with_its_key_however_it_is_written() {
        use aes::cipher::BlockEncrypt;
        let key = *b"0123456789abcdef";
        let hex: String = key.iter().map(|b| format!("{b:02x}")).collect();
        for written in [
            json!({"aeskey": hex}),
            json!({"media":{"aes_key": STANDARD.encode(key)}}),
            json!({"media":{"aes_key": STANDARD.encode(&hex)}}),
        ] {
            assert_eq!(file_key(&written), Some(key));
        }
        assert_eq!(file_key(&json!({"media":{"aes_key":"AAAA"}})), None);
        for words in ["", "hello", "sixteen bytes ok"] {
            let pad = 16 - words.len() % 16;
            let mut data = words.as_bytes().to_vec();
            data.extend(std::iter::repeat_n(pad as u8, pad));
            let cipher = Aes128::new(GenericArray::from_slice(&key));
            for block in data.chunks_exact_mut(16) {
                cipher.encrypt_block(GenericArray::from_mut_slice(block));
            }
            assert_eq!(decrypt(data, &key).unwrap(), words.as_bytes());
        }
        assert_eq!(decrypt(vec![1; 15], &key), None);
        assert_eq!(decrypt(vec![0; 16], &key), None);
    }
}
