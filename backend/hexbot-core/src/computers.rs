//! The bots' computer: one Cua sandbox per daemon, a Linux desktop that every
//! bot with Computer use drives with `computer_use`, and that the user watches
//! and uses alongside them from the Computer tab. Bots take turns one action
//! at a time, the user's clicks and keys go straight to the screen, and the
//! user can pause the bots to have it alone. The daemon remembers where each
//! bot last acted, so clients draw a cursor with that bot's face there.
//!
//! The `cua` CLI creates, wakes and removes the sandbox; `cua mcp` carries the
//! bots' actions. The daemon serves the sandbox's viewer at
//! `/hexbot/computer/<token>/`, so every client reaches it through the daemon:
//! on this computer, over LAN or Tailscale, and through Hex Connect.
use crate::{Error, Result, common, connectors, db, engines, events::EventHub};
use axum::{
    body::Body,
    extract::{FromRequestParts, Request, WebSocketUpgrade, ws},
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{IntoResponse, Response},
};
use base64::{Engine, engine::general_purpose::STANDARD};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Arc, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tokio_tungstenite::tungstenite::{self, client::IntoClientRequest};

/// Sizes the user picks, as (name, vCPUs, GB of memory). The computer gets
/// its size when it is created; Reset applies a new one.
pub const SIZES: [(&str, u32, u32); 3] = [("small", 2, 4), ("medium", 4, 8), ("large", 8, 16)];
const DEFAULT_SIZE: &str = "small";
const DEFAULT_IMAGE: &str = "linux";
/// The MCP server name for the computer, one `cua mcp` per bot that uses it.
const SERVER: &str = "hexbot-computer";
const VIEW_TTL: f64 = 3600.;
const WS_LIMIT: usize = 64 * 1024 * 1024;
/// How long the watchdog waits after a failed repair before it tries again.
const RETRY_AFTER: Duration = Duration::from_secs(600);
/// How long a bot waits for its turn before giving up.
const TURN_WAIT: Duration = Duration::from_secs(120);
/// Screenshots are scaled so the long edge is at most 1200 px: a 1280×800
/// desktop until the first screenshot says otherwise.
const DEFAULT_SCREEN: (f64, f64) = (1200., 750.);
/// How the screen streams: the long edge at most, frames per second, and the
/// encoder's bitrate. The computer never streams larger than its own screen.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stream {
    pub dimension: u32,
    pub fps: u32,
    pub kbps: u32,
}
const fn stream(dimension: u32, fps: u32, kbps: u32) -> Stream {
    Stream {
        dimension,
        fps,
        kbps,
    }
}
/// The qualities a client picks by name. `auto`, the default, picks for it.
pub const QUALITIES: [(&str, Stream); 4] = [
    ("1080p60", stream(1920, 60, 8000)),
    ("1080p30", stream(1920, 30, 5000)),
    ("720p60", stream(1280, 60, 4000)),
    ("720p30", stream(1280, 30, 2500)),
];
/// Auto's steps, best first. It starts in the middle and moves with the
/// connection, and never goes below 720p at 30 fps: past that it only spends
/// fewer bits.
const LADDER: [Stream; 6] = [
    QUALITIES[0].1,
    QUALITIES[1].1,
    QUALITIES[3].1,
    stream(1280, 30, 1500),
    stream(1280, 30, 1000),
    stream(1280, 30, 600),
];
const LADDER_START: usize = 2;
/// How often auto reads the stream's statistics.
const STATS_EVERY: Duration = Duration::from_secs(2);
/// Environment `cua` needs to find the container engine and its own state.
const PASSED_ENV: [&str; 7] = [
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CONFIG",
    "CUA_HOME",
    "CUA_DEFAULT_ON",
    "CUA_DEFAULT_KIND",
    "CUA_DEFAULT_RUNTIME",
];

/// Where a bot last acted, as fractions of the screen, and what it did there.
#[derive(Clone)]
struct Cursor {
    x: f64,
    y: f64,
    action: String,
    at: f64,
}

/// What the daemon knows about the computer between `cua` calls.
#[derive(Default)]
struct Computer {
    /// The user paused the bots: their actions are refused until the user
    /// resumes them. The user's own screen takes clicks and keys either way.
    paused: bool,
    /// The bot whose action is in progress, and the action, such as `click`.
    actor: Option<String>,
    activity: Option<String>,
    /// A lifecycle step in progress: starting, repairing, stopping, restarting, resetting.
    busy: Option<&'static str>,
    /// The last state `cua` reported, or `absent` before the first look.
    state: Option<&'static str>,
    error: Option<String>,
    cursors: BTreeMap<String, Cursor>,
    /// The size of the bots' screenshots, the space their coordinates are in.
    screen: Option<(f64, f64)>,
    /// When the watchdog last failed to bring the computer back.
    failed_at: Option<Instant>,
    /// Monotonic invalidation counters for in-flight vault fills (prevent ABA
    /// when a mode, item, or desktop grant changes and reverts mid-fill).
    approval_global_epoch: u64,
    bot_approval_epochs: HashMap<String, u64>,
    room_approval_epochs: HashMap<String, u64>,
    bot_delete_epochs: HashMap<String, u64>,
    vault_epochs: HashMap<String, u64>,
    desktop_global_epoch: u64,
    desktop_epochs: HashMap<String, u64>,
}
fn computers() -> &'static Mutex<HashMap<PathBuf, Computer>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, Computer>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
fn with<T>(home: &Path, f: impl FnOnce(&mut Computer) -> T) -> T {
    let mut map = computers().lock().unwrap_or_else(|e| e.into_inner());
    f(map.entry(home.to_owned()).or_default())
}
type Locks = Mutex<HashMap<PathBuf, Arc<tokio::sync::Mutex<()>>>>;
fn lock_for(locks: &'static OnceLock<Locks>, home: &Path) -> Arc<tokio::sync::Mutex<()>> {
    locks
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(home.to_owned())
        .or_default()
        .clone()
}
/// One lifecycle step at a time.
fn lifecycle(home: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    lock_for(&LOCKS, home)
}
/// One bot's action at a time: the desktop has one pointer and one focus.
fn turns(home: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    lock_for(&LOCKS, home)
}
/// Serializes daemon-managed policy, grant, vault, and Stop commits (changes
/// made through Hexbot) with checked MCP writes and VM command spawns. Held
/// only through `check()` and the request write/flush or child spawn, and
/// released before waiting for the MCP reply or command output; never held
/// across an MCP reply wait, `settled()`, or session lock. External
/// out-of-process vault edits (such as KeePassXC) are checked via KDBX
/// revision before the gate and via file metadata stamp under the gate, rather
/// than ordered by this in-process lock.
pub(crate) fn dispatch_gate(home: &Path) -> Arc<tokio::sync::Mutex<()>> {
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    lock_for(&LOCKS, home)
}
/// Short synchronous critical section (never held across `.await`) that
/// orders Stop publication (`StopGuard::start_with_critical`) atomically
/// against the final `check_stop()` + non-blocking write / `cmd.spawn()` /
/// paired-device enqueue.
fn dispatch_critical_mutex(home: &Path) -> &'static Mutex<()> {
    static LOCKS: OnceLock<Mutex<HashMap<PathBuf, &'static Mutex<()>>>> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| Box::leak(Box::new(Mutex::new(()))))
}
pub(crate) fn dispatch_critical(home: &Path) -> std::sync::MutexGuard<'static, ()> {
    dispatch_critical_mutex(home)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
pub(crate) fn try_dispatch_critical(home: &Path) -> Option<std::sync::MutexGuard<'static, ()>> {
    match dispatch_critical_mutex(home).try_lock() {
        Ok(guard) => Some(guard),
        Err(std::sync::TryLockError::Poisoned(e)) => Some(e.into_inner()),
        Err(std::sync::TryLockError::WouldBlock) => None,
    }
}
/// Wakes any checked MCP stdio dispatch parked waiting for pipe capacity so a
/// concurrent Stop cancels it immediately without waiting for
/// `DISPATCH_WRITE_TIMEOUT`.
pub(crate) fn stop_notify(home: &Path) -> Arc<tokio::sync::Notify> {
    static NOTIFIES: OnceLock<Mutex<HashMap<PathBuf, Arc<tokio::sync::Notify>>>> = OnceLock::new();
    NOTIFIES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| Arc::new(tokio::sync::Notify::new()))
        .clone()
}
pub(crate) fn notify_stop(home: &Path) {
    stop_notify(home).notify_waiters();
    crate::machines::cancel_stopped_pending(home);
}
pub(crate) fn global_approval_epoch(home: &Path) -> u64 {
    with(home, |c| c.approval_global_epoch)
}
pub(crate) fn approval_epoch(home: &Path, bot: &str) -> (u64, u64) {
    with(home, |c| {
        (
            c.approval_global_epoch,
            c.bot_approval_epochs.get(bot).copied().unwrap_or(0),
        )
    })
}
pub(crate) fn room_approval_epoch(home: &Path, room: &str) -> u64 {
    with(home, |c| {
        c.room_approval_epochs.get(room).copied().unwrap_or(0)
    })
}
pub(crate) fn bump_global_approval_epoch(home: &Path) {
    let _crit = dispatch_critical(home);
    with(home, |c| {
        c.approval_global_epoch = c.approval_global_epoch.wrapping_add(1);
    });
    crate::machines::cancel_pending_on_approval_change_in_critical(home, None);
}
pub(crate) fn bump_bot_approval_epoch(home: &Path, bot: &str) {
    let _crit = dispatch_critical(home);
    with(home, |c| {
        let entry = c.bot_approval_epochs.entry(bot.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
    });
    crate::machines::cancel_pending_on_approval_change_in_critical(home, Some(bot));
}
pub(crate) fn bump_room_approval_epoch(home: &Path, room: &str) {
    let _crit = dispatch_critical(home);
    with(home, |c| {
        let entry = c.room_approval_epochs.entry(room.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
    });
    crate::machines::cancel_pending_on_room_approval_change_in_critical(home, room);
}
pub(crate) fn bot_delete_epoch(home: &Path, bot: &str) -> u64 {
    with(home, |c| c.bot_delete_epochs.get(bot).copied().unwrap_or(0))
}
pub(crate) fn bump_bot_delete_epoch(home: &Path, bot: &str) {
    let _crit = dispatch_critical(home);
    with(home, |c| {
        let entry = c.bot_delete_epochs.entry(bot.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
    });
    crate::machines::cancel_pending_on_bot_delete_in_critical(home, bot);
}
fn canonical_vault_id(id: &str) -> String {
    uuid::Uuid::parse_str(id.trim())
        .map(|u| u.to_string())
        .unwrap_or_else(|_| id.trim().to_ascii_lowercase())
}
pub(crate) fn vault_item_epoch(home: &Path, id: &str) -> u64 {
    let key = canonical_vault_id(id);
    with(home, |c| c.vault_epochs.get(&key).copied().unwrap_or(0))
}
pub(crate) fn bump_vault_item_epoch(home: &Path, id: &str) {
    let key = canonical_vault_id(id);
    with(home, |c| {
        let entry = c.vault_epochs.entry(key).or_insert(0);
        *entry = entry.wrapping_add(1);
    });
}
pub(crate) fn desktop_epoch(home: &Path, bot: &str) -> (u64, u64) {
    with(home, |c| {
        (
            c.desktop_global_epoch,
            c.desktop_epochs.get(bot).copied().unwrap_or(0),
        )
    })
}
pub(crate) fn bump_desktop_epoch(home: &Path, bot: &str) {
    with(home, |c| {
        let entry = c.desktop_epochs.entry(bot.to_owned()).or_insert(0);
        *entry = entry.wrapping_add(1);
    });
}
pub(crate) fn bump_all_desktop_epochs(home: &Path) {
    with(home, |c| {
        c.desktop_global_epoch = c.desktop_global_epoch.wrapping_add(1);
    });
}
#[cfg(test)]
pub(crate) struct DispatchProbe {
    pub count: std::sync::atomic::AtomicUsize,
    pub notify: tokio::sync::Notify,
}
#[cfg(test)]
pub(crate) fn dispatch_probe(home: &Path) -> Arc<DispatchProbe> {
    static PROBES: OnceLock<Mutex<HashMap<PathBuf, Arc<DispatchProbe>>>> = OnceLock::new();
    PROBES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| {
            Arc::new(DispatchProbe {
                count: std::sync::atomic::AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            })
        })
        .clone()
}
#[cfg(test)]
pub(crate) fn signal_dispatch_wait(home: &Path) {
    let probe = dispatch_probe(home);
    probe
        .count
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    probe.notify.notify_waiters();
}
#[cfg(test)]
pub(crate) fn vault_lock_probe(home: &Path) -> Arc<DispatchProbe> {
    static PROBES: OnceLock<Mutex<HashMap<PathBuf, Arc<DispatchProbe>>>> = OnceLock::new();
    PROBES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| {
            Arc::new(DispatchProbe {
                count: std::sync::atomic::AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            })
        })
        .clone()
}
#[cfg(test)]
pub(crate) fn signal_vault_lock_wait(home: &Path) {
    let probe = vault_lock_probe(home);
    probe
        .count
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    probe.notify.notify_waiters();
}
#[cfg(all(test, unix))]
pub(crate) fn first_write_pending_probe(home: &Path) -> Arc<DispatchProbe> {
    static PROBES: OnceLock<Mutex<HashMap<PathBuf, Arc<DispatchProbe>>>> = OnceLock::new();
    PROBES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| {
            Arc::new(DispatchProbe {
                count: std::sync::atomic::AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            })
        })
        .clone()
}
#[cfg(test)]
pub(crate) fn set_paused_for_tests(home: &Path, paused: bool) {
    with(home, |c| {
        c.paused = paused;
        if paused {
            c.desktop_global_epoch = c.desktop_global_epoch.wrapping_add(1);
        }
    });
}
#[cfg(all(test, unix))]
pub(crate) fn critical_contention_probe(home: &Path) -> Arc<DispatchProbe> {
    static PROBES: OnceLock<Mutex<HashMap<PathBuf, Arc<DispatchProbe>>>> = OnceLock::new();
    PROBES
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .entry(home.to_owned())
        .or_insert_with(|| {
            Arc::new(DispatchProbe {
                count: std::sync::atomic::AtomicUsize::new(0),
                notify: tokio::sync::Notify::new(),
            })
        })
        .clone()
}
#[cfg(all(test, unix))]
pub(crate) fn signal_critical_contention(home: &Path) {
    let probe = critical_contention_probe(home);
    probe
        .count
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    probe.notify.notify_waiters();
}
#[cfg(all(test, unix))]
pub(crate) fn signal_first_write_pending(home: &Path) {
    let probe = first_write_pending_probe(home);
    probe
        .count
        .fetch_add(1, std::sync::atomic::Ordering::Release);
    probe.notify.notify_waiters();
}
#[cfg(all(test, unix))]
pub(crate) struct WriteHold {
    pub tool: String,
    pub saturate_pipe: bool,
    pub short_write_bytes: Option<usize>,
    pub entered: std::sync::atomic::AtomicBool,
    pub hit: tokio::sync::Notify,
    pub released: std::sync::atomic::AtomicBool,
    pub release: tokio::sync::Notify,
}
#[cfg(all(test, unix))]
fn write_holds() -> &'static Mutex<HashMap<PathBuf, Arc<WriteHold>>> {
    static HOLDS: OnceLock<Mutex<HashMap<PathBuf, Arc<WriteHold>>>> = OnceLock::new();
    HOLDS.get_or_init(Default::default)
}
#[cfg(all(test, unix))]
fn short_write_holds() -> &'static Mutex<HashMap<PathBuf, Arc<WriteHold>>> {
    static HOLDS: OnceLock<Mutex<HashMap<PathBuf, Arc<WriteHold>>>> = OnceLock::new();
    HOLDS.get_or_init(Default::default)
}
#[cfg(all(test, unix))]
pub(crate) fn install_write_hold(home: &Path, tool: &str) -> Arc<WriteHold> {
    install_write_hold_opts(home, tool, false, None)
}
#[cfg(all(test, unix))]
pub(crate) fn install_write_hold_saturating(home: &Path, tool: &str) -> Arc<WriteHold> {
    install_write_hold_opts(home, tool, true, None)
}
#[cfg(all(test, unix))]
pub(crate) fn install_short_write_hold(home: &Path, tool: &str, bytes: usize) -> Arc<WriteHold> {
    install_write_hold_opts(home, tool, false, Some(bytes))
}
#[cfg(all(test, unix))]
fn install_write_hold_opts(
    home: &Path,
    tool: &str,
    saturate_pipe: bool,
    short_write_bytes: Option<usize>,
) -> Arc<WriteHold> {
    let hold = Arc::new(WriteHold {
        tool: tool.to_owned(),
        saturate_pipe,
        short_write_bytes,
        entered: std::sync::atomic::AtomicBool::new(false),
        hit: tokio::sync::Notify::new(),
        released: std::sync::atomic::AtomicBool::new(false),
        release: tokio::sync::Notify::new(),
    });
    write_holds()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .insert(home.to_owned(), hold.clone());
    hold
}
#[cfg(all(test, unix))]
pub(crate) fn active_short_write_limit(home: &Path, written: usize) -> Option<usize> {
    if written > 0 {
        return None;
    }
    short_write_holds()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(home)
        .and_then(|h| h.short_write_bytes)
}
#[cfg(all(test, unix))]
pub(crate) async fn maybe_pause_after_short_write(
    home: &Path,
    input: &mut tokio::process::ChildStdin,
) {
    let hold = short_write_holds()
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .remove(home);
    if let Some(hold) = hold {
        // Fill the remaining OS pipe capacity after the short first write so
        // the next chunk genuinely hits `Poll::Pending` (EAGAIN).
        saturate_stdin(input).await;
        hold.entered
            .store(true, std::sync::atomic::Ordering::Release);
        hold.hit.notify_waiters();
    }
}
#[cfg(all(test, unix))]
async fn saturate_stdin(input: &mut tokio::process::ChildStdin) {
    use tokio::io::AsyncWrite;
    let pad = " ".repeat(4096);
    let bytes = pad.as_bytes();
    let mut stalled = false;
    while !stalled {
        let mut offset = 0;
        while offset < bytes.len() {
            let step = std::future::poll_fn(|cx| {
                match std::pin::Pin::new(&mut *input).poll_write(cx, &bytes[offset..]) {
                    std::task::Poll::Pending => std::task::Poll::Ready(None),
                    std::task::Poll::Ready(Ok(n)) => std::task::Poll::Ready(Some(n)),
                    std::task::Poll::Ready(Err(_)) => std::task::Poll::Ready(None),
                }
            })
            .await;
            match step {
                Some(n) if n > 0 => offset += n,
                _ => {
                    stalled = true;
                    break;
                }
            }
        }
    }
}
#[cfg(all(test, unix))]
pub(crate) async fn maybe_pause_before_write(
    home: &Path,
    tool: Option<&str>,
    input: &mut tokio::process::ChildStdin,
) {
    let hold = {
        let mut map = write_holds().lock().unwrap_or_else(|p| p.into_inner());
        if map.get(home).is_some_and(|h| tool == Some(h.tool.as_str())) {
            map.remove(home)
        } else {
            None
        }
    };
    if let Some(hold) = hold {
        if hold.short_write_bytes.is_some() {
            short_write_holds()
                .lock()
                .unwrap_or_else(|p| p.into_inner())
                .insert(home.to_owned(), hold);
            return;
        }
        if hold.saturate_pipe {
            // Fill the real OS stdin pipe buffer with harmless JSON-RPC
            // notifications until `poll_write` returns `Poll::Pending` (EAGAIN)
            // so the next write is genuinely unwritable at the kernel level.
            use tokio::io::AsyncWrite;
            let pad = format!(
                "{{\"jsonrpc\":\"2.0\",\"method\":\"notifications/ping\",\"params\":{{\"p\":\"{}\"}}}}\n",
                ".".repeat(4000)
            );
            let bytes = pad.as_bytes();
            let mut stalled = false;
            while !stalled {
                let mut offset = 0;
                while offset < bytes.len() {
                    let step = std::future::poll_fn(|cx| {
                        match std::pin::Pin::new(&mut *input).poll_write(cx, &bytes[offset..]) {
                            std::task::Poll::Pending => std::task::Poll::Ready(None),
                            std::task::Poll::Ready(Ok(n)) => std::task::Poll::Ready(Some(n)),
                            std::task::Poll::Ready(Err(_)) => std::task::Poll::Ready(None),
                        }
                    })
                    .await;
                    match step {
                        Some(n) if n > 0 => offset += n,
                        _ => {
                            stalled = true;
                            break;
                        }
                    }
                }
            }
            hold.entered
                .store(true, std::sync::atomic::Ordering::Release);
            hold.hit.notify_waiters();
            return;
        }
        hold.entered
            .store(true, std::sync::atomic::Ordering::Release);
        hold.hit.notify_waiters();
        loop {
            let notified = hold.release.notified();
            if hold.released.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    }
}
fn hubs() -> &'static Mutex<HashMap<PathBuf, EventHub>> {
    static HUBS: OnceLock<Mutex<HashMap<PathBuf, EventHub>>> = OnceLock::new();
    HUBS.get_or_init(Default::default)
}
/// Let the computer report changes to the clients of this daemon.
pub fn attach(home: &Path, events: EventHub) {
    hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(home.to_owned(), events);
}

/// The sandbox name: readable in `cua sb ls`, unique per daemon home.
pub fn sandbox(home: &Path) -> String {
    let digest = Sha256::digest(home.display().to_string());
    format!(
        "hexbot-computer-{}",
        digest[..4]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect::<String>()
    )
}

fn credential(env: &BTreeMap<String, String>, name: &str) -> String {
    env.get(name)
        .cloned()
        .or_else(|| std::env::var(name).ok())
        .unwrap_or_default()
}
/// The `cua` program, when this computer has one.
pub fn command(cfg: &Value, env: &BTreeMap<String, String>) -> Option<PathBuf> {
    let configured = cfg["computer_use"]["command"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .unwrap_or_else(|| credential(env, "HEXBOT_CUA_CMD"));
    crate::native_tools::on_path(if configured.is_empty() {
        "cua"
    } else {
        &configured
    })
}
/// The daemon's settings and credentials; the computer belongs to no one bot.
pub(crate) fn setup(home: &Path) -> Result<(Value, BTreeMap<String, String>)> {
    Ok((
        common::read_config(home)?,
        connectors::profile_credentials(home, home)?,
    ))
}
pub(crate) fn overrides(cfg: &Value) -> serde_json::Map<String, Value> {
    let mut env = serde_json::Map::new();
    for name in PASSED_ENV {
        if let Ok(value) = std::env::var(name) {
            env.insert(name.into(), json!(value));
        }
    }
    if cfg["computer_use"]["telemetry"] != true {
        env.insert("CUA_TELEMETRY".into(), json!("0"));
        env.insert("DO_NOT_TRACK".into(), json!("1"));
    }
    env
}
fn image(cfg: &Value) -> String {
    cfg["computer_use"]["image"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(DEFAULT_IMAGE)
        .to_owned()
}
/// computer.json: the size the user chose; `on`, whether the computer should
/// be running, so the watchdog brings it back; `engine`, the container engine
/// it last ran in; `told`, whether the user heard it is down this time.
fn saved(home: &Path) -> Value {
    std::fs::read_to_string(home.join("computer.json"))
        .ok()
        .and_then(|text| serde_json::from_str::<Value>(&text).ok())
        .filter(Value::is_object)
        .unwrap_or_else(|| json!({}))
}
fn save(home: &Path, changes: Value) -> Result<()> {
    // One save at a time, or a Turn off and a size change overwrite each other.
    static SAVING: Mutex<()> = Mutex::new(());
    let _saving = SAVING.lock().unwrap_or_else(|e| e.into_inner());
    let mut current = saved(home);
    let before = current.clone();
    for (key, value) in changes.as_object().into_iter().flatten() {
        current[key] = value.clone();
    }
    if current == before {
        return Ok(());
    }
    common::atomic_write(&home.join("computer.json"), current.to_string().as_bytes())
}
/// The computer runs: the watchdog keeps it so, and remembers its engine.
fn came_up(home: &Path) {
    let mut changes = json!({"on":true,"told":false});
    if let Some(id) = engines::current().and_then(|engine| engine.id()) {
        changes["engine"] = json!(id);
    }
    with(home, |c| c.failed_at = None);
    let _ = save(home, changes);
}
fn size(home: &Path) -> &'static str {
    let chosen = saved(home)["size"].as_str().map(str::to_owned);
    SIZES
        .iter()
        .map(|(name, ..)| *name)
        .find(|name| Some(*name) == chosen.as_deref())
        .unwrap_or(DEFAULT_SIZE)
}

pub(crate) fn unavailable() -> Error {
    Error::new(
        4302,
        "The computer needs Cua on the daemon's computer. Install Cua and QEMU there, then try again.",
    )
}
/// The last line `cua` printed to stderr, without its log lines and colours.
pub(crate) fn failure(stderr: &str, fallback: &str) -> Error {
    static ANSI: OnceLock<regex::Regex> = OnceLock::new();
    let ansi = ANSI.get_or_init(|| regex::Regex::new(r"\x1b\[[0-9;]*m").unwrap());
    let clean = ansi.replace_all(stderr, "");
    let line = clean
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .rfind(|line| !(line.contains(" WARN ") || line.contains(" INFO ")))
        .unwrap_or(fallback);
    Error::new(
        4211,
        line.trim_start_matches("cua: ")
            .chars()
            .take(400)
            .collect::<String>(),
    )
}
pub(crate) struct Output {
    pub(crate) code: i32,
    pub(crate) stdout: String,
    pub(crate) stderr: String,
}
pub(crate) fn cua_command(
    cfg: &Value,
    env: &BTreeMap<String, String>,
    args: &[&str],
) -> Result<tokio::process::Command> {
    let program = command(cfg, env).ok_or_else(unavailable)?;
    let mut cmd = tokio::process::Command::new(program);
    crate::credentials::desktop_environment(&mut cmd);
    for (name, value) in overrides(cfg) {
        cmd.env(name, value.as_str().unwrap_or(""));
    }
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok(cmd)
}
pub(crate) async fn cua(
    cfg: &Value,
    env: &BTreeMap<String, String>,
    args: &[&str],
    seconds: u64,
) -> Result<Output> {
    let mut cmd = cua_command(cfg, env, args)?;
    let output = tokio::time::timeout(Duration::from_secs(seconds), cmd.output())
        .await
        .map_err(|_| Error::new(4211, "The computer took too long to answer."))??;
    Ok(Output {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}
/// Runs `under_gate` under `dispatch_gate(home)`, then takes
/// `dispatch_critical(home)` only for the fast `under_critical` Stop check
/// and `cmd.spawn()`, releasing both before awaiting output so daemon-managed
/// policy/Stop/grant commits before spawn prevent execution without ever
/// holding `dispatch_critical` across database or filesystem policy reads.
pub(crate) async fn spawn_cua_checked(
    home: &Path,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    args: &[&str],
    under_gate: impl FnOnce() -> Result<()>,
    under_critical: impl FnOnce() -> Result<()>,
) -> Result<tokio::process::Child> {
    let mut cmd = cua_command(cfg, env, args)?;
    #[cfg(test)]
    signal_dispatch_wait(home);
    let _gate = dispatch_gate(home).lock_owned().await;
    under_gate()?;
    let _crit = dispatch_critical(home);
    under_critical()?;
    Ok(cmd.spawn()?)
}
pub(crate) async fn wait_cua(child: tokio::process::Child, seconds: u64) -> Result<Output> {
    let output = tokio::time::timeout(Duration::from_secs(seconds), child.wait_with_output())
        .await
        .map_err(|_| Error::new(4211, "The computer took too long to answer."))??;
    Ok(Output {
        code: output.status.code().unwrap_or(-1),
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
    })
}
fn parse(stdout: &str) -> Result<Value> {
    serde_json::from_str(stdout.trim())
        .or_else(|_| serde_json::from_str(stdout.lines().last().unwrap_or("")))
        .map_err(|_| Error::new(4211, "Cua returned an unreadable answer."))
}
/// Docker answers, but Cua has only the computer's record. Its files are
/// gone, so only Reset, which the user chooses, makes a new one.
fn removed() -> Error {
    Error::new(
        4211,
        "The computer's container was removed. Reset makes a new computer.",
    )
}
fn would_not_start(engine: Option<&engines::Engine>, why: &str) -> Error {
    Error::new(
        4211,
        match engine {
            Some(engine) => format!(
                "Docker is not running on the daemon's computer, and {} would not start: {why}. Start it there, then turn the computer on.",
                engine.name()
            ),
            None => "Docker is not running on the daemon's computer. Start Docker there, then turn the computer on.".into(),
        },
    )
}
/// What `cua sb info` says, or None when the computer was never created.
async fn info(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<Option<Value>> {
    let out = cua(cfg, env, &["sb", "info", &sandbox(home), "--json"], 30).await?;
    match out.code {
        0 => parse(&out.stdout).map(Some),
        3 => Ok(None),
        _ => Err(failure(&out.stderr, "Could not reach the computer.")),
    }
}
fn state(info: Option<&Value>) -> &'static str {
    let Some(info) = info else {
        return "absent";
    };
    match (info["state"].as_str(), info["status"].as_str()) {
        (Some("running"), Some("ready")) => "running",
        (Some("suspended" | "stopped" | "exited" | "paused"), _) => "stopped",
        // The record without its container: Docker is down, or it was removed.
        (Some("missing"), _) => "missing",
        (Some("failed" | "error"), _) | (_, Some("failed")) => "error",
        _ => "starting",
    }
}

fn snapshot(home: &Path) -> Value {
    with(home, |c| {
        json!({
            "state": c.busy.or(c.state).unwrap_or("absent"),
            "control": if c.paused { "user" } else { "bot" },
            "actor": c.actor,
            "activity": c.activity,
            "error": c.error,
            "cursors": c.cursors.iter().map(|(bot, cursor)| json!({
                "bot": bot,
                "x": cursor.x,
                "y": cursor.y,
                "action": cursor.action,
                "at": cursor.at,
            })).collect::<Vec<_>>(),
        })
    })
}
/// Tell the daemon's clients what changed. They merge it into the status they hold.
fn changed(home: &Path) {
    let Some(events) = hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(home)
        .cloned()
    else {
        return;
    };
    let owners = db::open(home)
        .and_then(|conn| common::rows(&conn, "SELECT DISTINCT owner_id FROM bots", &[]))
        .unwrap_or_default();
    let payload = snapshot(home);
    for owner in owners {
        if let Some(owner) = owner["owner_id"].as_str() {
            events.emit(owner, None, "hexbot.computer.changed", payload.clone());
        }
    }
}
fn set_busy(home: &Path, busy: Option<&'static str>) {
    with(home, |c| {
        c.busy = busy;
        if busy.is_some() {
            c.error = None;
        }
    });
    changed(home);
}
fn settle(home: &Path, result: &Result<&'static str>) {
    with(home, |c| {
        c.busy = None;
        match result {
            Ok(state) => {
                c.state = Some(state);
                c.error = None;
            }
            Err(error) => c.error = Some(error.message.clone()),
        }
    });
    changed(home);
}

/// Everything a client shows about the computer.
pub async fn status(home: &Path) -> Result<Value> {
    let (cfg, env) = setup(home)?;
    let mut status = json!({
        "available": command(&cfg, &env).is_some(),
        "size": size(home),
        "sizes": SIZES.iter().map(|(name, cpu, memory)| json!({"name":name,"cpu":cpu,"memory_gb":memory})).collect::<Vec<_>>(),
        "image": image(&cfg),
    });
    if status["available"] == true && with(home, |c| c.busy.is_none()) {
        match info(home, &cfg, &env).await {
            Ok(info) if state(info.as_ref()) == "missing" => {
                let reason = match engine_ready(&cfg, &env).await {
                    Some(false) => match engines::find(&cfg, saved(home)["engine"].as_str()) {
                        Some(engine) => format!(
                            "Docker is not running on the daemon's computer. Turn the computer on to start {} and the computer.",
                            engine.name()
                        ),
                        None => would_not_start(None, "").message,
                    },
                    _ => removed().message,
                };
                with(home, |c| {
                    c.state = Some("error");
                    // Why the last repair failed says more.
                    c.error.get_or_insert(reason);
                });
            }
            Ok(info) => with(home, |c| {
                c.state = Some(state(info.as_ref()));
                // A computer found running again outlives why it last failed.
                if c.state == Some("running") {
                    c.error = None;
                }
            }),
            Err(error) => with(home, |c| {
                c.state = Some("error");
                c.error = Some(error.message);
            }),
        }
    }
    for (key, value) in snapshot(home).as_object().into_iter().flatten() {
        status[key] = value.clone();
    }
    Ok(status)
}

/// Whether Docker answers, as Cua sees it; None when Cua cannot say.
async fn engine_ready(cfg: &Value, env: &BTreeMap<String, String>) -> Option<bool> {
    let out = cua(cfg, env, &["runtime", "doctor", "--json"], 60)
        .await
        .ok()?;
    parse(&out.stdout).ok()?["backends"]
        .as_array()?
        .iter()
        .find(|backend| backend["backend"] == "container")?["ready"]
        .as_bool()
}
/// Older desktops can still live in a container engine. Only wake that
/// engine for a previously created desktop, never to create a new VM.
async fn wake(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<()> {
    if engine_ready(cfg, env).await != Some(false) {
        return Ok(());
    }
    let Some(engine) = engines::find(cfg, saved(home)["engine"].as_str()) else {
        return Err(would_not_start(None, ""));
    };
    if let Err(error) = engines::start(&engine).await {
        return Err(would_not_start(Some(&engine), &error.message));
    }
    for _ in 0..90 {
        if engine_ready(cfg, env).await != Some(false) {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(2)).await;
    }
    Err(would_not_start(Some(&engine), "Docker did not answer"))
}

async fn create(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<()> {
    let (_, cpu, memory) = SIZES
        .iter()
        .find(|(name, ..)| *name == size(home))
        .copied()
        .unwrap_or(SIZES[0]);
    let (name, image, cpu, memory) = (
        sandbox(home),
        image(cfg),
        cpu.to_string(),
        format!("{memory}GB"),
    );
    // The first create downloads the image, which can take a while.
    let out = cua(
        cfg,
        env,
        &[
            "sb", "create", &image, "--kind", "vm", "--name", &name, "--json", "--wait", "desktop",
            "--cpu", &cpu, "--memory", &memory,
        ],
        1800,
    )
    .await?;
    if out.code != 0 {
        return Err(failure(&out.stderr, "The computer could not start."));
    }
    Ok(())
}
async fn remove(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<()> {
    let out = cua(cfg, env, &["sb", "rm", "-f", &sandbox(home)], 300).await?;
    if !matches!(out.code, 0 | 3) {
        return Err(failure(&out.stderr, "The computer could not be removed."));
    }
    Ok(())
}
/// Wait for a woken or restarted computer to take input again.
async fn ready(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<()> {
    for _ in 0..120 {
        if state(info(home, cfg, env).await?.as_ref()) == "running" {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
    Err(Error::new(4211, "The computer did not come back."))
}
/// Close every bot's `cua mcp` and the views: they point at the old machine.
async fn forget(home: &Path) {
    let bots = db::open(home)
        .and_then(|conn| common::rows(&conn, "SELECT name FROM bots", &[]))
        .unwrap_or_default();
    for bot in bots {
        if let Some(bot) = bot["name"].as_str() {
            connectors::close_config(home, bot, SERVER).await;
        }
    }
    views()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, view| view.home != home);
    with(home, |c| {
        c.cursors.clear();
        c.screen = None;
    });
}

/// Turn the computer on: create it the first time, wake it when it sleeps.
pub(crate) async fn ensure(home: &Path, cfg: &Value, env: &BTreeMap<String, String>) -> Result<()> {
    let lock = lifecycle(home);
    let _guard = lock.lock().await;
    ensure_locked(home, cfg, env, false).await
}
/// `ensure` for a caller that holds the lifecycle lock.
/// `unattended`: no one asked, so it only brings back the computer that is
/// there; making a new one, which loses the old one's files, waits for someone.
async fn ensure_locked(
    home: &Path,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    unattended: bool,
) -> Result<()> {
    let current = match info(home, cfg, env).await {
        Ok(current) => current,
        Err(error) => {
            with(home, |c| c.state = Some("error"));
            settle(home, &Err(Error::new(error.code, error.message.clone())));
            return Err(error);
        }
    };
    let found = state(current.as_ref());
    if found == "running" {
        if with(home, |c| {
            c.busy.is_some() || c.state != Some("running") || c.error.is_some()
        }) {
            settle(home, &Ok("running"));
        }
        came_up(home);
        return Ok(());
    }
    set_busy(
        home,
        Some(if found == "missing" {
            "repairing"
        } else {
            "starting"
        }),
    );
    let mut unfinished = Unfinished { home, armed: true };
    let result = bring_up(home, cfg, env, found, unattended).await;
    forget(home).await;
    match result {
        Ok(()) => came_up(home),
        // Open screens show the computer down, not as it was before.
        Err(_) => with(home, |c| c.state = Some("error")),
    }
    let result = result.map(|_| "running");
    settle(home, &result);
    unfinished.armed = false;
    result.map(|_| ())
}
/// From what Cua said to a running computer.
async fn bring_up(
    home: &Path,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    found: &'static str,
    unattended: bool,
) -> Result<()> {
    let found = match found {
        // After a restart the engine may not be up yet: the computer is in it.
        "missing" => {
            wake(home, cfg, env).await?;
            match state(info(home, cfg, env).await?.as_ref()) {
                "missing" => return Err(removed()),
                // Made again only when someone asks: it may hold files.
                "error" if unattended => {
                    return Err(Error::new(
                        4211,
                        "Docker is back, but the computer failed to start. Turn it on to make a new one.",
                    ));
                }
                found => found,
            }
        }
        found => found,
    };
    match found {
        "running" => Ok(()),
        "absent" if !unattended => create(home, cfg, env).await,
        "stopped" => {
            async {
                let out = cua(cfg, env, &["sb", "resume", &sandbox(home)], 120).await?;
                if out.code != 0 {
                    return Err(failure(&out.stderr, "The computer could not wake up."));
                }
                ready(home, cfg, env).await
            }
            .await
        }
        "starting" => ready(home, cfg, env).await,
        "absent" | "error" if unattended => Err(Error::new(
            4211,
            "The computer failed to start. Turn it on to make a new one.",
        )),
        // A computer that failed to start is made again.
        _ => {
            remove(home, cfg, env).await?;
            create(home, cfg, env).await
        }
    }
}

/// A bot stopped while its first action starts the computer: the start is
/// dropped unfinished, and the computer must not stay busy. Armed only while
/// the busy mark is this start's own.
struct Unfinished<'a> {
    home: &'a Path,
    armed: bool,
}
impl Drop for Unfinished<'_> {
    fn drop(&mut self) {
        if self.armed && with(self.home, |c| c.busy.take().is_some()) {
            changed(self.home);
        }
    }
}

fn busy_word(step: &str) -> &'static str {
    match step {
        "start" => "starting",
        "stop" => "stopping",
        "restart" => "restarting",
        _ => "resetting",
    }
}
async fn lifecycle_step(home: &Path, step: &str) -> Result<()> {
    let (cfg, env) = match setup(home).and_then(|(cfg, env)| {
        command(&cfg, &env).ok_or_else(unavailable)?;
        Ok((cfg, env))
    }) {
        Ok(found) => found,
        Err(error) => {
            settle(home, &Err(Error::new(error.code, error.message.clone())));
            return Err(error);
        }
    };
    if step == "start" {
        return ensure(home, &cfg, &env).await;
    }
    let lock = lifecycle(home);
    let _guard = lock.lock().await;
    // A bot's action finishes first, and no bot acts on the machine meanwhile.
    let _turn = turns(home).lock_owned().await;
    let name = sandbox(home);
    set_busy(home, Some(busy_word(step)));
    let result = async {
        match step {
            "stop" => {
                let out = cua(&cfg, &env, &["sb", "suspend", &name], 120).await?;
                if !matches!(out.code, 0 | 3) {
                    return Err(failure(
                        &out.stderr,
                        "The computer could not be turned off.",
                    ));
                }
                Ok(if out.code == 3 { "absent" } else { "stopped" })
            }
            "restart" => {
                let out = cua(&cfg, &env, &["sb", "restart", &name], 300).await?;
                if out.code != 0 {
                    return Err(failure(&out.stderr, "The computer could not restart."));
                }
                ready(home, &cfg, &env).await?;
                Ok("running")
            }
            "reset" => {
                remove(home, &cfg, &env).await?;
                create(home, &cfg, &env).await?;
                Ok("running")
            }
            _ => Ok("absent"),
        }
    }
    .await;
    // The views close with the old machine; a pause outlasts the step.
    forget(home).await;
    match result {
        Ok("running") => came_up(home),
        // Turned off on purpose: the watchdog leaves it off.
        Ok(_) => {
            let _ = save(home, json!({"on":false}));
        }
        Err(_) => {}
    }
    settle(home, &result);
    result.map(|_| ())
}

/// Called every minute from the daemon's tick, and so at its start: a
/// computer that should be on and is not is brought back in the background.
pub fn watch(home: &Path) {
    static WATCHING: OnceLock<Mutex<HashSet<PathBuf>>> = OnceLock::new();
    let watching = WATCHING.get_or_init(Default::default);
    if !watching
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(home.to_owned())
    {
        return;
    }
    struct Done(&'static Mutex<HashSet<PathBuf>>, PathBuf);
    impl Drop for Done {
        fn drop(&mut self) {
            self.0
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .remove(&self.1);
        }
    }
    let done = Done(watching, home.to_owned());
    tokio::spawn(async move {
        check(&done.1).await;
    });
}
/// One look by the watchdog. A computer that should be on, and is stopped or
/// lost with its engine, is repaired as Turn on would; when that fails, the
/// primary bot tells the user once, and the watchdog tries again later.
pub async fn check(home: &Path) {
    // A computer from before `on` was kept is looked at, so a running one
    // counts as on from then, but never repaired on a guess.
    if saved(home)["on"] == false || with(home, |c| c.busy.is_some()) {
        return;
    }
    let Ok((cfg, env)) = setup(home) else {
        return;
    };
    if command(&cfg, &env).is_none() {
        return;
    }
    // Under the lock no step is half done: Reset, between removing the old
    // computer and making the new one, does not read as removed.
    let lock = lifecycle(home);
    let _guard = lock.lock().await;
    if saved(home)["on"] == false || with(home, |c| c.busy.is_some()) {
        return;
    }
    let known = saved(home)["on"] == true;
    match info(home, &cfg, &env).await.map(|i| state(i.as_ref())) {
        // Back without the watchdog, as when the user starts Docker: open
        // screens drop the outage too.
        Ok("running") => {
            if with(home, |c| c.state != Some("running") || c.error.is_some()) {
                settle(home, &Ok("running"));
            }
            came_up(home);
            return;
        }
        Ok("starting") => return,
        Ok("stopped") if !known => {
            let _ = save(home, json!({"on":false}));
            return;
        }
        // Removed outside Hexbot: a new one waits until a bot or the user asks.
        Ok("absent") => {
            let _ = save(home, json!({"on":false}));
            return;
        }
        // The rest is repaired unattended: resumed, or reported, never made anew.
        _ => {}
    }
    // The user may have turned it off, or begun a step, while Cua answered.
    // After a failed repair the watchdog only looks, until it may try again.
    if saved(home)["on"] != true
        || with(home, |c| {
            c.busy.is_some() || c.failed_at.is_some_and(|at| at.elapsed() < RETRY_AFTER)
        })
    {
        return;
    }
    if let Err(error) = ensure_locked(home, &cfg, &env, true).await {
        with(home, |c| c.failed_at = Some(Instant::now()));
        if saved(home)["told"] != true && tell(home, &error.message) {
            let _ = save(home, json!({"told":true}));
        }
    }
}
/// The primary bot says the computer is down, in its chat and on the user's
/// devices. False when no one heard, so the next failure tries again.
fn tell(home: &Path, why: &str) -> bool {
    let Some(events) = hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(home)
        .cloned()
    else {
        return false;
    };
    let primaries = db::open(home)
        .and_then(|conn| {
            common::rows(
                &conn,
                "SELECT b.name,b.owner_id FROM bots b JOIN users u ON u.id=b.owner_id WHERE b.is_primary=1 AND u.disabled_at IS NULL",
                &[],
            )
        })
        .unwrap_or_default();
    let message = format!("Your bots' computer is down, and I could not bring it back. {why}");
    let mut told = false;
    for row in primaries {
        let (Some(bot), Some(owner)) = (row["name"].as_str(), row["owner_id"].as_str()) else {
            continue;
        };
        match crate::dreaming::heartbeat::notice(home, &events, owner, bot, &message, "stopped") {
            Ok(()) => told = true,
            Err(error) => eprintln!("Computer notice: {}", error.message),
        }
    }
    told
}

/// A deleted bot leaves the computer; only its cursor goes.
pub async fn forget_bot(home: &Path, bot: &str) {
    connectors::close_config(home, bot, SERVER).await;
    if with(home, |c| c.cursors.remove(bot).is_some()) {
        changed(home);
    }
}

/// `hexbot.computer.*`. The computer is the daemon's, shared by its bots.
pub async fn call(home: &Path, method: &str, p: &Value) -> Option<Result<Value>> {
    if !method.starts_with("hexbot.computer.") {
        return None;
    }
    Some(
        async {
            match method {
                "hexbot.computer.status" => status(home).await,
                // A first start downloads an image; it runs on and reports by event.
                "hexbot.computer.start"
                | "hexbot.computer.stop"
                | "hexbot.computer.restart"
                | "hexbot.computer.reset" => {
                    let step = method.trim_start_matches("hexbot.computer.").to_owned();
                    if with(home, |c| c.busy.is_some()) {
                        return Err(Error::new(
                            4209,
                            "The computer is busy. Try again in a moment.",
                        ));
                    }
                    set_busy(home, Some(busy_word(&step)));
                    let owned = home.to_owned();
                    tokio::spawn(async move {
                        let _ = lifecycle_step(&owned, &step).await;
                    });
                    Ok(snapshot(home))
                }
                "hexbot.computer.control" => {
                    let user = match common::required(p, "holder")? {
                        "user" => true,
                        "bot" => false,
                        _ => return Err(Error::new(4202, "holder must be user or bot")),
                    };
                    // `user` pauses the bots, after the action one has under way;
                    // `bot` resumes them.
                    {
                        let _gate = dispatch_gate(home).lock_owned().await;
                        with(home, |c| {
                            c.paused = user;
                            if user {
                                c.desktop_global_epoch = c.desktop_global_epoch.wrapping_add(1);
                            }
                        });
                    }
                    changed(home);
                    if user {
                        settled(home).await;
                    }
                    Ok(snapshot(home))
                }
                "hexbot.computer.view" => {
                    let quality = match p["quality"].as_str().unwrap_or("auto") {
                        "auto" => None,
                        name => Some(
                            QUALITIES
                                .iter()
                                .find(|(known, _)| *known == name)
                                .map(|(_, stream)| *stream)
                                .ok_or_else(|| {
                                    Error::new(
                                        4202,
                                        "quality must be auto, 1080p60, 1080p30, 720p60 or 720p30",
                                    )
                                })?,
                        ),
                    };
                    view(home, p["control"] == true, quality).await
                }
                "hexbot.computer.configure" => {
                    let chosen = common::required(p, "size")?;
                    if !SIZES.iter().any(|(name, ..)| *name == chosen) {
                        return Err(Error::new(4202, "size must be small, medium or large"));
                    }
                    save(home, json!({"size":chosen}))?;
                    status(home).await
                }
                _ => Err(Error::new(-32601, format!("unknown method: {method}"))),
            }
        }
        .await,
    )
}

/// A link to the computer's screen through this daemon. With `control` the
/// link takes clicks and keys while the bots keep working; without it, it
/// only watches. Pausing the bots is `hexbot.computer.control`, apart from it.
/// `quality` fixes how the screen streams; without one it follows the connection.
async fn view(home: &Path, control: bool, quality: Option<Stream>) -> Result<Value> {
    let (cfg, env) = setup(home)?;
    if command(&cfg, &env).is_none() {
        return Err(unavailable());
    }
    let mut args = vec![
        "sb".to_owned(),
        "view".into(),
        sandbox(home),
        "--no-open".into(),
        "--json".into(),
        "--ttl".into(),
        format!("{}s", VIEW_TTL as u64),
    ];
    if !control {
        args.push("--view-only".into());
    }
    let out = cua(
        &cfg,
        &env,
        &args.iter().map(String::as_str).collect::<Vec<_>>(),
        30,
    )
    .await?;
    if out.code == 3 {
        return Err(Error::new(4209, "The computer is off."));
    }
    if out.code != 0 {
        return Err(failure(
            &out.stderr,
            "Could not open the computer's screen.",
        ));
    }
    let link = parse(&out.stdout)?;
    let url = url::Url::parse(link["url"].as_str().unwrap_or(""))
        .map_err(|_| Error::new(4211, "Cua returned no screen link."))?;
    if !matches!(
        url.host_str(),
        Some("127.0.0.1" | "localhost" | "::1" | "[::1]")
    ) {
        return Err(Error::new(
            4211,
            "The computer's screen is not on this machine.",
        ));
    }
    let upstream = url.origin().ascii_serialization();
    let token = format!("{}{}", common::id(), common::id());
    let expires = common::now() + VIEW_TTL;
    let mut map = views().lock().unwrap_or_else(|e| e.into_inner());
    map.retain(|_, v| v.expires > common::now());
    map.insert(
        token.clone(),
        View {
            home: home.to_owned(),
            upstream,
            control,
            quality,
            expires,
        },
    );
    Ok(json!({
        "path": format!("/hexbot/computer/{token}/viewer/#{}", url.fragment().unwrap_or("")),
        "control": control,
        "expires_at": expires,
    }))
}

/// Waits for the action a bot has under way, so none of its input lands
/// after the user pauses the bots. Bots waiting for a turn see the pause.
async fn settled(home: &Path) {
    let _ = tokio::time::timeout(TURN_WAIT, turns(home).lock()).await;
}

struct View {
    home: PathBuf,
    upstream: String,
    control: bool,
    /// None: auto.
    quality: Option<Stream>,
    expires: f64,
}
fn views() -> &'static Mutex<HashMap<String, View>> {
    static VIEWS: OnceLock<Mutex<HashMap<String, View>>> = OnceLock::new();
    VIEWS.get_or_init(Default::default)
}

/// Serve `/hexbot/computer/<token>/...` from the computer's own viewer. The
/// token in the path is the credential: the viewer's calls omit cookies, and
/// the Cua ticket in the page's fragment authorises what it may do.
pub async fn proxy(token: String, request: Request) -> Response {
    let found = views()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&token)
        .filter(|v| v.expires > common::now())
        .map(|v| (v.upstream.clone(), !v.control, v.quality));
    let Some((upstream, watching, quality)) = found else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let (mut parts, body) = request.into_parts();
    let prefix = format!("/hexbot/computer/{token}/");
    let rest = parts.uri.path().strip_prefix(&prefix).unwrap_or("");
    // Hex Connect's edge drops a trailing slash. The viewer answers `viewer`
    // with a relative redirect to `viewer/`, which the browser, still on
    // `viewer/`, would follow to `viewer/viewer/`, a page that is not there.
    let rest = if rest == "viewer" { "viewer/" } else { rest };
    let query = parts
        .uri
        .query()
        .map(|q| format!("?{q}"))
        .unwrap_or_default();
    let target = format!("{upstream}/{}{query}", rest.trim_start_matches('/'));
    let upgrade = parts
        .headers
        .get("upgrade")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"));
    if upgrade {
        // The screen's video comes on `media`; the link's quality tunes it.
        let tuner = (rest == "media").then(|| Tuner::new(quality));
        return match WebSocketUpgrade::from_request_parts(&mut parts, &()).await {
            Ok(ws) => websocket(ws, target, &parts.headers, token, tuner).await,
            Err(rejection) => rejection.into_response(),
        };
    }
    // The viewer shrinks the stream to fit its window, which would undo the
    // quality and Auto's 720p floor. It ignores the refusal.
    if rest == "cua.env.v1.StreamService/SetPreferences" {
        return StatusCode::FORBIDDEN.into_response();
    }
    // Hexbot draws each bot's cursor, with its face, over the screen. The
    // viewer would draw one more for everyone on the computer, each bot by
    // its name, so a bot would show two pointers. Kept out of presence, it
    // draws none; a user in control keeps their own pointer.
    if rest.starts_with(PRESENCE) {
        return StatusCode::FORBIDDEN.into_response();
    }
    if rest == "viewer/hexbot-screen.js" {
        return (
            [
                (axum::http::header::CONTENT_TYPE, "text/javascript"),
                (axum::http::header::CACHE_CONTROL, "no-cache"),
            ],
            SCREEN_SCRIPT,
        )
            .into_response();
    }
    let page = (rest == "viewer/").then(|| {
        if watching {
            format!("{WATCH_STYLE}{SCREEN_TAG}</head>")
        } else {
            format!("{SCREEN_TAG}</head>")
        }
    });
    forward(parts, body, target, upstream, page).await
}
/// The viewer's calls that share who is on the computer and where each
/// pointer is: `Join`, `UpdateCursor` and `Leave`.
const PRESENCE: &str = "cua.env.v1.PresenceService/";
/// A watching screen is small and takes no input: the viewer's toolbar would
/// only cover it. Its status overlay stays, so a lost stream still says so.
const WATCH_STYLE: &str =
    "<style>.cua-toolbar,.cua-stats,.cua-chips{display:none!important}</style>";
/// The viewer's policy runs only scripts from its own origin, so the script
/// that reports the screen's state is served beside it.
const SCREEN_TAG: &str = r#"<script defer src="./hexbot-screen.js"></script>"#;
/// Tells the page around the screen how it is doing: `connecting`,
/// `streaming` once the picture is up, `reconnecting` or `failed`. A page
/// switching screens, as taking control and giving it back do, keeps the
/// old one in sight until the new one streams.
const SCREEN_SCRIPT: &str = r#"(() => {
  let last
  const tell = () => {
    const status = document.querySelector('.cua-viewer')?.dataset.status
    if (!status || status === last) return
    last = status
    const message = { type: 'hexbot.computer.screen', status }
    window.ReactNativeWebView?.postMessage(JSON.stringify(message))
    if (window.parent !== window) window.parent.postMessage(message, '*')
  }
  new MutationObserver(tell).observe(document.documentElement, {
    attributeFilter: ['data-status'],
    subtree: true
  })
  tell()
})()
"#;

fn proxy_client() -> &'static reqwest::Client {
    static CLIENT: OnceLock<reqwest::Client> = OnceLock::new();
    CLIENT.get_or_init(|| {
        reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(10))
            .build()
            .expect("proxy client")
    })
}
const HOP: [&str; 9] = [
    "host",
    "connection",
    "keep-alive",
    "transfer-encoding",
    "upgrade",
    "te",
    "trailer",
    "proxy-authorization",
    "content-length",
];
async fn forward(
    parts: axum::http::request::Parts,
    body: Body,
    target: String,
    upstream: String,
    // The viewer's page gets this in place of its `</head>`.
    head: Option<String>,
) -> Response {
    let Ok(body) = axum::body::to_bytes(body, 64 * 1024 * 1024).await else {
        return StatusCode::PAYLOAD_TOO_LARGE.into_response();
    };
    let mut request = proxy_client().request(parts.method.clone(), &target);
    for (name, value) in &parts.headers {
        // Hexbot's own credentials never reach the computer.
        if HOP.contains(&name.as_str()) || matches!(name.as_str(), "cookie" | "origin" | "referer")
        {
            continue;
        }
        request = request.header(name, value);
    }
    if parts.headers.contains_key("origin") {
        request = request.header("origin", &upstream);
    }
    let response = match request.body(body).send().await {
        Ok(response) => response,
        Err(_) => return StatusCode::BAD_GATEWAY.into_response(),
    };
    let mut headers = HeaderMap::new();
    for (name, value) in response.headers() {
        if HOP.contains(&name.as_str()) && name.as_str() != "content-length" {
            continue;
        }
        if name.as_str() == "content-security-policy" {
            headers.insert(name, embeddable(value));
            continue;
        }
        headers.append(name, value.clone());
    }
    let status = response.status();
    let html = headers
        .get("content-type")
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/html"));
    if let Some(head) = head.filter(|_| html && status.is_success()) {
        let Ok(page) = crate::http::bytes(
            response,
            1024 * 1024,
            |_| Error::new(4211, "viewer"),
            Error::new(4211, "viewer"),
        )
        .await
        else {
            return StatusCode::BAD_GATEWAY.into_response();
        };
        let page = String::from_utf8_lossy(&page).replacen("</head>", &head, 1);
        headers.remove("content-length");
        let mut out = Response::new(Body::from(page));
        *out.status_mut() = status;
        *out.headers_mut() = headers;
        return out;
    }
    // Streamed, so server-streaming calls reach the viewer as they happen.
    let stream = futures_util::stream::unfold(response, |mut response| async move {
        match response.chunk().await {
            Ok(Some(chunk)) => Some((Ok::<_, std::io::Error>(chunk), response)),
            Ok(None) => None,
            Err(error) => Some((Err(std::io::Error::other(error)), response)),
        }
    });
    let mut out = Response::new(Body::from_stream(stream));
    *out.status_mut() = status;
    *out.headers_mut() = headers;
    out
}
/// The viewer forbids framing; Hexbot shows it inside its own pages, and in
/// the desktop app, whose pages come from `hexbot-app://` or the dev server.
fn embeddable(policy: &HeaderValue) -> HeaderValue {
    let policy = policy.to_str().unwrap_or("");
    let rewritten = policy
        .split(';')
        .map(str::trim)
        .filter(|part| !part.is_empty() && !part.starts_with("frame-ancestors"))
        .chain(["frame-ancestors 'self' hexbot-app: http://localhost:* http://127.0.0.1:*"])
        .collect::<Vec<_>>()
        .join("; ");
    HeaderValue::from_str(&rewritten)
        .unwrap_or_else(|_| HeaderValue::from_static("frame-ancestors 'self'"))
}

async fn websocket(
    ws: WebSocketUpgrade,
    target: String,
    headers: &HeaderMap,
    token: String,
    tuner: Option<Tuner>,
) -> Response {
    let target = if let Some(rest) = target.strip_prefix("https://") {
        format!("wss://{rest}")
    } else {
        format!("ws://{}", target.trim_start_matches("http://"))
    };
    let Ok(mut request) = target.into_client_request() else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    if let Some(protocols) = headers.get("sec-websocket-protocol") {
        request
            .headers_mut()
            .insert("sec-websocket-protocol", protocols.clone());
    }
    let config = tungstenite::protocol::WebSocketConfig::default()
        .max_message_size(Some(WS_LIMIT))
        .max_frame_size(Some(WS_LIMIT));
    let Ok((upstream, response)) =
        tokio_tungstenite::connect_async_with_config(request, Some(config), true).await
    else {
        return StatusCode::BAD_GATEWAY.into_response();
    };
    let ws = match response
        .headers()
        .get("sec-websocket-protocol")
        .and_then(|v| v.to_str().ok())
    {
        Some(protocol) => ws.protocols([protocol.to_owned()]),
        None => ws,
    };
    ws.max_message_size(WS_LIMIT)
        .max_frame_size(WS_LIMIT)
        .on_upgrade(move |client| pump(client, upstream, token, tuner))
}
async fn pump(
    client: ws::WebSocket,
    upstream: tokio_tungstenite::WebSocketStream<
        tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>,
    >,
    token: String,
    mut tuner: Option<Tuner>,
) {
    use tungstenite::Message as Up;
    let (mut client_tx, mut client_rx) = client.split();
    let (mut up_tx, mut up_rx) = upstream.split();
    // What the daemon itself tells the computer about the stream, and how
    // many frames the viewer has acknowledged.
    let (tell, mut told) = tokio::sync::mpsc::unbounded_channel::<String>();
    let acks = std::sync::atomic::AtomicU64::new(0);
    let outbound = async {
        loop {
            let message = tokio::select! {
                next = client_rx.next() => match next {
                    Some(Ok(ws::Message::Text(text))) => {
                        if text.as_str().contains(r#""frame_ack""#) {
                            acks.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        }
                        Up::Text(text.as_str().into())
                    }
                    Some(Ok(ws::Message::Binary(bytes))) => Up::Binary(bytes),
                    Some(Ok(ws::Message::Ping(bytes))) => Up::Ping(bytes),
                    Some(Ok(ws::Message::Pong(bytes))) => Up::Pong(bytes),
                    _ => break,
                },
                Some(text) = told.recv() => Up::Text(text.into()),
            };
            if up_tx.send(message).await.is_err() {
                break;
            }
        }
        let _ = up_tx.close().await;
    };
    let inbound = async {
        let mut tick = tokio::time::interval(STATS_EVERY);
        loop {
            let message = tokio::select! {
                next = up_rx.next() => match next {
                    Some(Ok(Up::Text(text))) => {
                        if let Some(tuner) = tuner.as_mut() {
                            let acked = acks.load(std::sync::atomic::Ordering::Relaxed);
                            for line in tuner.heard(text.as_str(), acked, Instant::now()) {
                                let _ = tell.send(line);
                            }
                        }
                        ws::Message::Text(text.as_str().into())
                    }
                    Some(Ok(Up::Binary(bytes))) => ws::Message::Binary(bytes),
                    Some(Ok(Up::Ping(bytes))) => ws::Message::Ping(bytes),
                    Some(Ok(Up::Pong(bytes))) => ws::Message::Pong(bytes),
                    Some(Ok(Up::Frame(_))) => continue,
                    _ => break,
                },
                _ = tick.tick() => {
                    if let Some(ask) = tuner.as_ref().and_then(Tuner::ask) {
                        let _ = tell.send(ask);
                    }
                    continue;
                }
            };
            if client_tx.send(message).await.is_err() {
                break;
            }
        }
        let _ = client_tx.close().await;
    };
    // The link expiring ends an open screen too.
    let revoked = async {
        loop {
            tokio::time::sleep(Duration::from_secs(1)).await;
            let live = views()
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get(&token)
                .is_some_and(|v| v.expires > common::now());
            if !live {
                break;
            }
        }
    };
    tokio::select! {
        _ = outbound => {},
        _ = inbound => {},
        _ = revoked => {},
    }
}

/// Sets how a screen streams. It listens to the computer's side of the media
/// socket: when a session opens it applies the link's quality, and on auto it
/// reads the stream's statistics and moves along `LADDER` with the connection.
/// The viewer never sets these itself, so nothing undoes them.
///
/// Cua's stream can also stop for good on a connection that falls behind: a
/// frame is dropped and no keyframe follows, so the computer counts frames
/// it never sends. When frames are counted but the viewer acknowledges none,
/// the tuner asks for a keyframe, which starts the picture again.
pub struct Tuner {
    fixed: Option<Stream>,
    auto: Auto,
    session: Option<String>,
    /// Frames the computer had counted, and the viewer had acknowledged, at the last reading.
    emitted: Option<u64>,
    acks: u64,
    kicked: Option<Instant>,
}
/// How often a stopped stream may be asked for a keyframe.
const KICK_EVERY: Duration = Duration::from_secs(6);
impl Tuner {
    pub fn new(fixed: Option<Stream>) -> Self {
        Tuner {
            fixed,
            auto: Auto::default(),
            session: None,
            emitted: None,
            acks: 0,
            kicked: None,
        }
    }
    fn stream(&self) -> Stream {
        self.fixed.unwrap_or(LADDER[self.auto.step])
    }
    fn say(&self, kind: &str, mut payload: Value) -> Option<String> {
        payload["session_id"] = json!(self.session.as_ref()?);
        Some(json!({"type": kind, "payload": payload}).to_string())
    }
    fn set(&self, stream: Stream) -> Option<String> {
        self.say(
            "set_stream_preferences",
            json!({
                "max_fps": stream.fps,
                "max_dimension": stream.dimension,
                "target_bitrate_kbps": stream.kbps,
            }),
        )
    }
    /// A message from the computer, with the frames the viewer has
    /// acknowledged so far; returns what to tell the computer in reply.
    pub fn heard(&mut self, text: &str, acks: u64, now: Instant) -> Vec<String> {
        // Video comes as binary; text messages are small JSON.
        let Ok(message) = serde_json::from_str::<Value>(text) else {
            return vec![];
        };
        let payload = &message["payload"];
        match message["type"].as_str() {
            Some("session_opened") => {
                self.session = payload["session_id"].as_str().map(str::to_owned);
                self.emitted = None;
                self.acks = acks;
                self.auto.opened(now);
                self.set(self.stream()).into_iter().collect()
            }
            Some("stats") => {
                let emitted = payload["frames_emitted"].as_u64().unwrap_or(0);
                let stopped = self
                    .emitted
                    .replace(emitted)
                    .is_some_and(|was| emitted.saturating_sub(was) >= 5)
                    && acks == self.acks;
                self.acks = acks;
                let mut said = vec![];
                if stopped
                    && self
                        .kicked
                        .is_none_or(|at| now.duration_since(at) >= KICK_EVERY)
                {
                    self.kicked = Some(now);
                    said.extend(self.say("request_keyframe", json!({})));
                }
                if self.fixed.is_none()
                    && let Some(stream) = self.auto.sample(payload, stopped, now)
                {
                    said.extend(self.set(stream));
                }
                said
            }
            _ => vec![],
        }
    }
    /// The question that brings the next statistics.
    pub fn ask(&self) -> Option<String> {
        self.say("get_stats", json!({}))
    }
}

/// Auto's judgement, from the stream's statistics every `STATS_EVERY`. A
/// frame dropped or replaced, video queued at the computer, a stream that
/// stopped, or acknowledgements over a second, or well past the best round
/// trip seen, mean the connection is short: one step down. Cua's stream stalls when a
/// connection stays overloaded, so this does not wait. Three healthy readings
/// in a row while the screen moves earn one step up, after a pause that
/// doubles each time a climb is soon undone.
struct Auto {
    step: usize,
    changed: Instant,
    /// Whether the last change was a climb, so a quick fall can lengthen `hold`.
    climbed: bool,
    hold: Duration,
    healthy: u32,
    /// Frames sent and lost so far, from the last reading.
    seen: Option<(u64, u64)>,
    /// The quickest acknowledgement seen: the connection's own round trip.
    best_rtt: f64,
}
const FALL_AFTER: Duration = Duration::from_secs(4);
const CLIMB_AFTER: Duration = Duration::from_secs(8);
const CLIMB_AFTER_MAX: Duration = Duration::from_secs(64);
/// Acknowledgements this slow mean the screen lags, whatever the connection.
const LAGGING_MS: f64 = 1000.;
/// A climb needs acknowledgements this quick, so a baseline learned on a
/// congested connection cannot pass for a healthy one.
const QUICK_MS: f64 = 200.;
impl Default for Auto {
    fn default() -> Self {
        Auto {
            step: LADDER_START,
            changed: Instant::now(),
            climbed: false,
            hold: CLIMB_AFTER,
            healthy: 0,
            seen: None,
            best_rtt: f64::INFINITY,
        }
    }
}
impl Auto {
    /// A new session counts from zero; the step stays.
    fn opened(&mut self, now: Instant) {
        self.seen = None;
        self.healthy = 0;
        self.changed = now;
    }
    fn sample(&mut self, stats: &Value, stopped: bool, now: Instant) -> Option<Stream> {
        let count = |key: &str| stats[key].as_u64().unwrap_or(0);
        let sent = count("frames_emitted");
        let lost = count("frames_dropped") + count("frames_replaced");
        let (new_sent, new_lost) = match self.seen.replace((sent, lost)) {
            Some((was_sent, was_lost)) => {
                (sent.saturating_sub(was_sent), lost.saturating_sub(was_lost))
            }
            None => return None,
        };
        let rtt = stats["ack_rtt_ms"].as_f64();
        if let Some(rtt) = rtt {
            self.best_rtt = self.best_rtt.min(rtt);
        }
        let since = now.duration_since(self.changed);
        let lagging = rtt.is_some_and(|rtt| rtt > LAGGING_MS || rtt > self.best_rtt + 250.);
        let queued = count("queued_video_bytes") > 512 * 1024;
        if new_lost > 0 || lagging || queued || stopped {
            self.healthy = 0;
            if self.step + 1 < LADDER.len() && since >= FALL_AFTER {
                if self.climbed && since < self.hold * 3 {
                    self.hold = (self.hold * 2).min(CLIMB_AFTER_MAX);
                }
                self.step += 1;
                self.changed = now;
                self.climbed = false;
                return Some(LADDER[self.step]);
            }
            return None;
        }
        // A still screen sends few frames and says nothing about the connection.
        if new_sent < 10 {
            return None;
        }
        if !rtt.is_some_and(|rtt| rtt < QUICK_MS && rtt < self.best_rtt + 60.) {
            self.healthy = 0;
            return None;
        }
        self.healthy += 1;
        if self.healthy >= 3 && self.step > 0 && since >= self.hold {
            self.step -= 1;
            self.healthy = 0;
            self.changed = now;
            self.climbed = true;
            return Some(LADDER[self.step]);
        }
        None
    }
}

// ---- The bots' side: the `computer_use` tool ----

/// The tool a bot with Computer use gets: the desktop of any computer its
/// Computers list names, the bots' own or one of the user's.
pub fn descriptor() -> Value {
    let point = json!({"type":"array","items":{"type":"integer"},"minItems":2,"maxItems":2});
    json!({
        "name": "computer_use",
        "description": "Use a computer's desktop: screenshots, clicks, typing, apps and windows. Use a computer ID from your Computers list or omit it for the first listed desktop. In your private chat, if the user names a paired computer whose desktop is missing from that list, use its exact device ID with screenshot to ask for screen access. Find shared screens with hexbot_devices list. Respect a denial and never substitute another computer. The bots' own computer (vm) is a Linux desktop with a browser and a terminal that you share with the other bots and the user, separate from the user's computers: run code, install programs and browse the web there. Work in a new tab or window of your own and leave others' as they are. On the user's own computers, the user allows each app the first time you use it; terminals (and apps with one of their own, such as Docker Desktop), editors, coding agents, script and launcher apps, remote desktops, a browser's developer tools and Hexbot itself never take your input, and shell is refused there: use bash with that computer instead. Start with screenshot; coordinates are pixels in the latest screenshot of that computer. Read the computer-use skill before your first action in a conversation.",
        "parameters": {
            "type": "object",
            "properties": {
                "computer": { "type": "string", "description": "Computer ID such as vm, host or device:<id>" },
                "action": {
                    "type": "string",
                    "enum": ["screenshot", "click", "double_click", "right_click", "middle_click", "move", "drag", "scroll", "type", "key", "open", "launch", "windows", "raise_window", "move_window", "shell", "wait"]
                },
                "window_id": { "type": "integer", "minimum": 1, "description": "Mac window from windows. Use for screenshot, then repeat the ID for background click, type or scroll at a window screenshot coordinate, raise_window, or move_window (coordinate is the new top left in global screen points)." },
                "display_id": { "type": "integer", "minimum": 1, "description": "Mac display from windows. Use for screenshot, then repeat for pointer actions in that screenshot." },
                "coordinate": point,
                "to_coordinate": point,
                "text": { "type": "string", "description": "Text to type" },
                "keys": { "type": "string", "description": "A key such as enter, or a shortcut such as ctrl+l" },
                "direction": { "type": "string", "enum": ["up", "down", "left", "right"] },
                "amount": { "type": "integer", "minimum": 1, "maximum": 50, "description": "Scroll lines. Omit for window_id, which scrolls one page." },
                "url": { "type": "string", "description": "URL or file path for open" },
                "app": { "type": "string", "description": "Application for launch, such as firefox" },
                "command": { "type": "string", "description": "Shell command for shell; runs on that computer, 30 s limit; start longer jobs in the background" },
                "seconds": { "type": "number", "minimum": 0, "maximum": 30 },
                "capture_after": { "type": "boolean", "description": "Return a screenshot after the action in this call. Use when you need to see the result." }
            },
            "required": ["action"]
        }
    })
}

/// The bot's name as people see it.
fn display_name(home: &Path, bot: &str) -> String {
    db::open(home)
        .ok()
        .and_then(|conn| {
            conn.query_row("SELECT display_name FROM bots WHERE name=?", [bot], |r| {
                r.get::<_, Option<String>>(0)
            })
            .ok()
            .flatten()
        })
        .filter(|name| !name.is_empty())
        .unwrap_or_else(|| bot.to_owned())
}

/// Ends a bot's turn however the action ends, cancelled included.
struct Acting<'a> {
    home: &'a Path,
}
impl Drop for Acting<'_> {
    fn drop(&mut self) {
        with(self.home, |c| {
            c.actor = None;
            c.activity = None;
        });
        changed(self.home);
    }
}

fn point(args: &Value, key: &str) -> Result<(i64, i64)> {
    args[key]
        .as_array()
        .filter(|v| v.len() == 2)
        .and_then(|v| Some((v[0].as_i64()?, v[1].as_i64()?)))
        .ok_or_else(|| Error::new(4200, format!("{key} must be [x, y]")))
}
/// The width and height of a screenshot's PNG, read from its header.
fn png_size(result: &Value) -> Option<(f64, f64)> {
    let data = result["content"]
        .as_array()?
        .iter()
        .find(|v| v["type"] == "image")?["data"]
        .as_str()?;
    let head = STANDARD.decode(data.get(..32)?).ok()?;
    if head.get(..8)? != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let side = |at: usize| Some(u32::from_be_bytes(head.get(at..at + 4)?.try_into().ok()?) as f64);
    Some((side(16)?, side(20)?)).filter(|(w, h)| *w > 0. && *h > 0.)
}
/// Put a bot's cursor where it acts, or keep it where it was and say what it
/// does. A bot whose first action has no place, such as a screenshot, starts
/// in the middle of the screen, so it shows from its first action.
fn aim(home: &Path, bot: &str, action: &str, at: Option<(i64, i64)>) {
    with(home, |c| {
        let (width, height) = c.screen.unwrap_or(DEFAULT_SCREEN);
        let previous = c.cursors.get(bot).map(|cursor| (cursor.x, cursor.y));
        let (x, y) = at
            .map(|(x, y)| {
                (
                    (x as f64 / width).clamp(0., 1.),
                    (y as f64 / height).clamp(0., 1.),
                )
            })
            .or(previous)
            .unwrap_or((0.5, 0.5));
        c.cursors.insert(
            bot.to_owned(),
            Cursor {
                x,
                y,
                action: action.to_owned(),
                at: common::now(),
            },
        );
    });
}

/// What a `computer_use` call asks Cua to do: the action as named (after
/// the earlier tool's names), the Cua tool and its arguments. `wait` asks
/// nothing of Cua; its tool is empty. Every computer takes the same calls.
pub(crate) fn translate(args: &Value) -> Result<(&str, &'static str, Value)> {
    // Conversations that started with the earlier computer tool keep its names.
    let action = match common::required(args, "action")? {
        "capture" => "screenshot",
        "list_apps" | "list_windows" => "windows",
        action => action,
    };
    let window = !args["window_id"].is_null();
    let display = !args["display_id"].is_null();
    for key in ["window_id", "display_id"] {
        if !args[key].is_null()
            && !args[key]
                .as_u64()
                .is_some_and(|n| (1..=u32::MAX as u64).contains(&n))
        {
            return Err(Error::new(
                4202,
                format!("Use a positive {key} from windows."),
            ));
        }
    }
    if (window && display)
        || (window
            && !matches!(
                action,
                "screenshot" | "click" | "type" | "scroll" | "raise_window" | "move_window"
            ))
        || (display
            && !matches!(
                action,
                "screenshot"
                    | "click"
                    | "double_click"
                    | "right_click"
                    | "middle_click"
                    | "scroll"
                    | "move"
                    | "drag"
            ))
        || (!window && matches!(action, "raise_window" | "move_window"))
    {
        return Err(Error::new(
            4202,
            "Choose one supported Mac window or display for this action.",
        ));
    }
    if action == "wait" {
        let seconds = args["seconds"].as_f64().unwrap_or(1.);
        if !(0. ..=30.).contains(&seconds) {
            return Err(Error::new(4202, "wait seconds must be between 0 and 30"));
        }
        return Ok((action, "", json!({"seconds": seconds})));
    }
    let (tool, mut params) = match action {
        "raise_window" | "move_window" => ("computer_target", json!({})),
        "screenshot" => ("computer_screenshot", json!({})),
        "click" | "right_click" | "middle_click" => {
            let (x, y) = point(args, "coordinate")?;
            let button = match action {
                "right_click" => "right",
                "middle_click" => "middle",
                _ => "left",
            };
            ("computer_click", json!({"x":x,"y":y,"button":button}))
        }
        "double_click" => {
            let (x, y) = point(args, "coordinate")?;
            ("computer_double_click", json!({"x":x,"y":y}))
        }
        "move" => {
            let (x, y) = point(args, "coordinate")?;
            ("computer_move_cursor", json!({"x":x,"y":y}))
        }
        "drag" => {
            // `from_coordinate` only when `coordinate` is absent, as the
            // daemon's check on the user's computers decides: a malformed
            // `coordinate` is an error, never swapped for another point.
            let (start_x, start_y) = if args.get("coordinate").is_some_and(|c| !c.is_null()) {
                point(args, "coordinate")?
            } else {
                point(args, "from_coordinate")?
            };
            let (end_x, end_y) = point(args, "to_coordinate")?;
            (
                "computer_drag",
                json!({"start_x":start_x,"start_y":start_y,"end_x":end_x,"end_y":end_y}),
            )
        }
        "scroll" => (
            "computer_scroll",
            json!({
                "direction": args["direction"].as_str().unwrap_or("down"),
                "amount": args["amount"].as_u64().unwrap_or(3).clamp(1, 50),
            }),
        ),
        "type" => (
            "computer_type",
            json!({"text":common::required(args, "text")?}),
        ),
        "key" => {
            let keys = common::required(args, "keys")?.trim();
            if keys.contains('+') {
                ("computer_hotkey", json!({"keys":keys}))
            } else {
                ("computer_key", json!({"key":keys}))
            }
        }
        "open" => (
            "computer_window_open",
            json!({"path":common::required(args, "url")?}),
        ),
        "launch" => (
            "computer_launch",
            json!({"app":common::required(args, "app")?}),
        ),
        "windows" => ("computer_window_list", json!({})),
        "shell" => (
            "computer_shell",
            json!({"command":common::required(args, "command")?}),
        ),
        _ => {
            return Err(Error::new(
                4202,
                format!("unknown computer action: {action}"),
            ));
        }
    };
    // A distinct tool makes old clients reject the request instead of
    // dropping the selector and sending input to the foreground.
    if window || display {
        if window && action == "scroll" {
            if !args["amount"].is_null() && args["amount"] != 1 {
                return Err(Error::new(
                    4202,
                    "A background scroll moves one page. Omit amount.",
                ));
            }
            params["amount"] = json!(1);
        }
        if matches!(action, "type" | "scroll" | "move_window") {
            let (x, y) = point(args, "coordinate")?;
            params["x"] = json!(x);
            params["y"] = json!(y);
        }
        params["action"] = json!(action);
        let key = if window { "window_id" } else { "display_id" };
        params[key] = args[key].clone();
        return Ok((action, "computer_target", params));
    }
    Ok((action, tool, params))
}

pub async fn act(
    home: &Path,
    bot: &str,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    args: &Value,
) -> Result<Value> {
    act_checked(home, bot, cfg, env, args, Arc::new(|| Ok(()))).await
}

pub async fn act_checked(
    home: &Path,
    bot: &str,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    args: &Value,
    still_stop: Check,
) -> Result<Value> {
    let (action, tool, params) = translate(args)?;
    if tool == "computer_target" {
        return Err(Error::new(
            4202,
            "Window and display targeting needs a Mac.",
        ));
    }
    still_stop()?;
    if action == "wait" {
        tokio::time::sleep(Duration::from_secs_f64(
            params["seconds"].as_f64().unwrap_or(1.),
        ))
        .await;
        return Ok(json!({"ok":true,"action":"wait"}));
    }
    if with(home, |c| c.paused) {
        return Err(paused_error());
    }
    if command(cfg, env).is_none() {
        return Err(unavailable());
    }
    ensure(home, cfg, env).await?;
    // Other bots finish their action first; the desktop has one pointer.
    let turn = tokio::time::timeout(TURN_WAIT, turns(home).lock_owned())
        .await
        .map_err(|_| Error::new(4209, "Another bot kept the computer busy. Try again."))?;
    still_stop()?;
    if with(home, |c| c.paused) {
        return Err(paused_error());
    }
    let turn = Arc::new(turn);
    let server = mcp_server(home, bot, cfg, env)?;
    // Cua's session starts here, then the grant is checked: starting the
    // computer, its session or waiting for another bot can take a while,
    // and a grant taken away meanwhile applies.
    warm(home, bot, &server, &turn).await?;
    still_granted(home, bot)?;
    still_stop()?;
    let at = point(args, "coordinate").ok();
    aim(home, bot, action, at);
    with(home, |c| {
        c.actor = Some(bot.to_owned());
        c.activity = Some(action.to_owned());
    });
    changed(home);
    let _acting = Acting { home };
    if action == "scroll"
        && let Some((x, y)) = at
    {
        act_request(
            home,
            bot,
            &server,
            "computer_move_cursor",
            json!({"x":x,"y":y}),
            &turn,
            still_stop.clone(),
        )
        .await?;
        // The move took a moment: a grant taken away meanwhile applies.
        still_granted(home, bot)?;
        still_stop()?;
    }
    let result = act_request(home, bot, &server, tool, params, &turn, still_stop.clone()).await?;
    if action == "drag" {
        aim(home, bot, action, point(args, "to_coordinate").ok());
    }
    let look = |result: Value| {
        if let Some(screen) = png_size(&result) {
            with(home, |c| c.screen = Some(screen));
        }
        crate::native_tools::save_capture(home, bot, result)
    };
    if action == "screenshot" {
        return look(result);
    }
    if args["capture_after"] == true {
        // Let the screen draw what the action did.
        tokio::time::sleep(Duration::from_millis(500)).await;
        still_granted(home, bot)?;
        still_stop()?;
        let capture = look(
            act_request(
                home,
                bot,
                &server,
                "computer_screenshot",
                json!({}),
                &turn,
                still_stop.clone(),
            )
            .await?,
        )?;
        let mut content = result["content"].as_array().cloned().unwrap_or_default();
        content.extend(capture["content"].as_array().cloned().unwrap_or_default());
        return Ok(json!({"content":content,"screenshot_path":capture["screenshot_path"]}));
    }
    Ok(result)
}
/// Starts a bot's Cua session before its action is checked, unless the
/// session that action would use (this config, the bot's credentials now) is
/// already up, so sending the action waits on nothing else.
async fn warm(
    home: &Path,
    bot: &str,
    server: &Value,
    turn: &Arc<tokio::sync::OwnedMutexGuard<()>>,
) -> Result<()> {
    if connectors::config_session_ready(home, bot, SERVER, server).await? {
        return Ok(());
    }
    request(
        home,
        bot,
        server,
        "computer_get_screen_size",
        json!({}),
        turn,
    )
    .await
    .map(|_| ())
}
#[cfg(test)]
pub(crate) fn still_granted_for_tests(home: &Path, bot: &str) -> Result<()> {
    still_granted(home, bot)
}
#[cfg(test)]
pub(crate) async fn cua_session_ready_for_tests(home: &Path, bot: &str) -> Result<bool> {
    let cfg = common::merged_config(home, bot)?;
    let env = connectors::credentials(home, bot)?;
    let server = mcp_server(home, bot, &cfg, &env)?;
    connectors::config_session_ready(home, bot, SERVER, &server).await
}
/// Whether `bot` may still use the bots' computer's desktop.
fn still_granted(home: &Path, bot: &str) -> Result<()> {
    if crate::machines::has(home, bot, crate::machines::VM, crate::machines::DESKTOP)? {
        Ok(())
    } else {
        Err(Error::new(
            4302,
            "You can't use the bots' computer's desktop any more. The user changes it in Settings, Devices.",
        ))
    }
}
/// Refused while the user has paused the bots on their computer.
pub(crate) fn refuse_if_paused(home: &Path) -> Result<()> {
    if with(home, |c| c.paused) {
        Err(paused_error())
    } else {
        Ok(())
    }
}
fn paused_error() -> Error {
    Error::new(
        4302,
        "The user has paused the bots on the computer. Wait until they resume them before using it again, and ask what changed if it matters.",
    )
}

fn mcp_server(
    home: &Path,
    bot: &str,
    cfg: &Value,
    env: &BTreeMap<String, String>,
) -> Result<Value> {
    Ok(json!({
        "command": command(cfg, env).ok_or_else(unavailable)?,
        "args": ["mcp", "--sandbox", sandbox(home), "--permissions", "computer:all"],
        "isolated_env": true,
        "env": overrides(cfg),
        "client_name": display_name(home, bot),
    }))
}

/// Types saved secrets: a click on each field first when a point is given,
/// all in one turn, so no other bot's click lands between a click and its
/// typing. Nothing Cua answers goes back to the bot. The secrets are read
/// by `values` once the turn is held, one for each point, so an item taken
/// away while the computer was busy types nothing and a one-time code is
/// fresh (the caller checks there too, before reading them).
/// `before_gate` runs outside `dispatch_gate` before each click and each
/// field (for slow I/O such as vault keyring lookup / KDBX decryption, so it
/// never delays Stop for unrelated bots). `still_policy` runs under
/// `dispatch_gate` (outside `dispatch_critical`) checking policy/grant/stamp
/// state, while `still_stop` runs under `dispatch_critical` right before every
/// write chunk until the complete JSON-RPC line is sent.
#[allow(clippy::too_many_arguments)]
pub async fn fill(
    home: &Path,
    bot: &str,
    cfg: &Value,
    env: &BTreeMap<String, String>,
    points: &[Option<(i64, i64)>],
    values: impl FnOnce() -> Result<Vec<String>> + Send + 'static,
    before_gate: Check,
    still_policy: Check,
    still_stop: Check,
) -> Result<()> {
    if with(home, |c| c.paused) {
        return Err(paused_error());
    }
    if command(cfg, env).is_none() {
        return Err(unavailable());
    }
    ensure(home, cfg, env).await?;
    let turn = tokio::time::timeout(TURN_WAIT, turns(home).lock_owned())
        .await
        .map_err(|_| Error::new(4209, "Another bot kept the computer busy. Try again."))?;
    if with(home, |c| c.paused) {
        return Err(paused_error());
    }
    let turn = Arc::new(turn);
    let server = mcp_server(home, bot, cfg, env)?;
    warm(home, bot, &server, &turn).await?;
    still_granted(home, bot)?;
    // Run vault/keyring reads off the async worker threads so a reader
    // waiting on the vault mutex can never stall an in-flight MCP write.
    let secrets = tokio::task::spawn_blocking(values)
        .await
        .map_err(|e| Error::new(5200, e.to_string()))??;
    if secrets.len() != points.len() {
        return Err(Error::new(
            5200,
            "Hexbot couldn't read every field to type.",
        ));
    }
    with(home, |c| {
        c.actor = Some(bot.to_owned());
        c.activity = Some("type".to_owned());
    });
    changed(home);
    let _acting = Acting { home };
    // A refusal from the check is said as it is; anything the computer
    // answers stays unsaid, as it could hold the typed text.
    let refused: Arc<std::sync::Mutex<Option<(i64, String)>>> = Arc::default();
    let capture = |check: Check| -> Check {
        let refused = refused.clone();
        Arc::new(move || {
            check().inspect_err(|e| {
                *refused.lock().unwrap_or_else(|p| p.into_inner()) =
                    Some((e.code, e.message.clone()));
            })
        })
    };
    let still_policy = capture(still_policy);
    let still_stop = capture(still_stop);
    let said = |_: Error| match refused.lock().unwrap_or_else(|p| p.into_inner()).take() {
        Some((code, message)) => Error::new(code, message),
        None => Error::new(
            4211,
            "Could not type on the computer. Take a screenshot and try again.",
        ),
    };
    for (point, secret) in points.iter().zip(&secrets) {
        // Before every step: a grant taken away mid-fill types nothing more.
        // Run slow vault/keyring checks outside dispatch_gate on a blocking worker.
        still_granted(home, bot)?;
        {
            let check = before_gate.clone();
            tokio::task::spawn_blocking(move || check())
                .await
                .map_err(|e| Error::new(5200, e.to_string()))??;
        }
        if let Some((x, y)) = *point {
            aim(home, bot, "click", Some((x, y)));
            request_with(
                home,
                bot,
                &server,
                "computer_click",
                json!({"x":x,"y":y,"button":"left"}),
                &turn,
                Some((still_policy.clone(), still_stop.clone())),
            )
            .await
            .map_err(said)?;
        }
        still_granted(home, bot)?;
        {
            let check = before_gate.clone();
            tokio::task::spawn_blocking(move || check())
                .await
                .map_err(|e| Error::new(5200, e.to_string()))??;
        }
        request_with(
            home,
            bot,
            &server,
            "computer_type",
            json!({"text":secret}),
            &turn,
            Some((still_policy.clone(), still_stop.clone())),
        )
        .await
        .map_err(said)?;
    }
    Ok(())
}

/// An action: like `request`, with the bot's grant and published Stop state
/// checked once its session is up and held, right before the action is written
/// to it.
async fn act_request(
    home: &Path,
    bot: &str,
    server: &Value,
    tool: &str,
    args: Value,
    turn: &Arc<tokio::sync::OwnedMutexGuard<()>>,
    still_stop: Check,
) -> Result<Value> {
    request_with(
        home,
        bot,
        server,
        tool,
        args,
        turn,
        Some((Arc::new(|| Ok(())), still_stop)),
    )
    .await
}

/// A check run with the computer's connection held, right before an action
/// is sent: one more thing that must still be true, such as a fill's.
pub type Check = Arc<dyn Fn() -> Result<()> + Send + Sync>;
/// One call to the computer. It runs to its end even if the bot is stopped,
/// and keeps the turn until then, so no other bot acts on the screen meanwhile.
async fn request(
    home: &Path,
    bot: &str,
    server: &Value,
    tool: &str,
    args: Value,
    turn: &Arc<tokio::sync::OwnedMutexGuard<()>>,
) -> Result<Value> {
    request_with(home, bot, server, tool, args, turn, None).await
}
async fn request_with(
    home: &Path,
    bot: &str,
    server: &Value,
    tool: &str,
    args: Value,
    turn: &Arc<tokio::sync::OwnedMutexGuard<()>>,
    // An action: (policy check under dispatch_gate, fast stop check under dispatch_critical).
    checked: Option<(Check, Check)>,
) -> Result<Value> {
    let (home, bot, server, name) = (
        home.to_owned(),
        bot.to_owned(),
        server.clone(),
        tool.to_owned(),
    );
    let held = turn.clone();
    let result = tokio::spawn(async move {
        let _held = held;
        if let Some((also_policy, also_stop)) = checked {
            connectors::mcp_call_config_checked(
                &home,
                &bot,
                SERVER,
                &server,
                &name,
                args,
                true,
                || {
                    // Check pause and desktop grant first so `also_policy`
                    // (whose last step is the Vault file-stamp check) runs
                    // immediately before entering the write loop, outside
                    // dispatch_critical.
                    refuse_if_paused(&home)?;
                    still_granted(&home, &bot)?;
                    also_policy()
                },
                || also_stop(),
            )
            .await
        } else {
            connectors::mcp_call_config(&home, &bot, SERVER, &server, &name, args).await
        }
    })
    .await
    .map_err(|_| Error::new(4211, "The computer action stopped unexpectedly."))
    .and_then(|r| r)?;
    if result["isError"] == true {
        return Err(Error::new(
            4211,
            format!(
                "computer action {tool} failed: {}",
                result["content"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v["text"].as_str())
                    .collect::<Vec<_>>()
                    .join("\n")
            ),
        ));
    }
    Ok(result)
}

#[cfg(test)]
mod tuner_tests {
    use super::*;

    fn opened(tuner: &mut Tuner, now: Instant) -> Vec<Value> {
        let said = tuner.heard(
            r#"{"type":"session_opened","payload":{"session_id":"media-1","max_fps":60}}"#,
            0,
            now,
        );
        said.iter()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    /// Everything said in reply to a reading `seconds` in, with the totals
    /// the computer reports and the frames the viewer acknowledged.
    fn reading(
        tuner: &mut Tuner,
        start: Instant,
        seconds: u64,
        (sent, acked): (u64, u64),
        lost: u64,
        rtt: f64,
    ) -> Vec<Value> {
        let text = json!({"type":"stats","payload":{"session_id":"media-1","frames_emitted":sent,"frames_dropped":lost,"frames_replaced":0,"queued_video_bytes":0,"ack_rtt_ms":rtt}}).to_string();
        let said = tuner.heard(&text, acked, start + Duration::from_secs(seconds));
        said.iter()
            .map(|s| serde_json::from_str(s).unwrap())
            .collect()
    }
    /// A quality change in reply to a reading where the viewer acknowledged every frame.
    fn stats(
        tuner: &mut Tuner,
        start: Instant,
        seconds: u64,
        sent: u64,
        lost: u64,
        rtt: f64,
    ) -> Option<Value> {
        reading(tuner, start, seconds, (sent, sent), lost, rtt)
            .into_iter()
            .find(|said| said["type"] == "set_stream_preferences")
    }

    #[test]
    fn a_fixed_quality_is_applied_once_the_session_opens() {
        let mut tuner = Tuner::new(Some(QUALITIES[3].1));
        let now = Instant::now();
        assert_eq!(tuner.ask(), None);
        // Before a session there is nothing to tune.
        assert!(
            tuner
                .heard(r#"{"type":"hello","payload":{}}"#, 0, now)
                .is_empty()
        );
        let said = opened(&mut tuner, now);
        assert_eq!(said.len(), 1);
        assert_eq!(said[0]["type"], "set_stream_preferences");
        assert_eq!(said[0]["payload"]["session_id"], "media-1");
        assert_eq!(said[0]["payload"]["max_fps"], 30);
        assert_eq!(said[0]["payload"]["max_dimension"], 1280);
        assert_eq!(said[0]["payload"]["target_bitrate_kbps"], 2500);
        // Statistics never move a fixed quality.
        assert!(tuner.ask().is_some());
        assert!(stats(&mut tuner, now, 2, 50, 0, 20.).is_none());
        assert!(stats(&mut tuner, now, 4, 100, 9, 4000.).is_none());
        // Binary-looking or broken text is ignored.
        assert!(tuner.heard("not json", 0, now).is_empty());
    }

    #[test]
    fn auto_starts_at_720p30_and_asks_for_statistics() {
        let mut tuner = Tuner::new(None);
        assert_eq!(tuner.ask(), None);
        let said = opened(&mut tuner, Instant::now());
        assert_eq!(said[0]["payload"]["max_dimension"], 1280);
        assert_eq!(said[0]["payload"]["max_fps"], 30);
        assert_eq!(said[0]["payload"]["target_bitrate_kbps"], 2500);
        let ask: Value = serde_json::from_str(&tuner.ask().unwrap()).unwrap();
        assert_eq!(
            ask,
            json!({"type":"get_stats","payload":{"session_id":"media-1"}})
        );
    }

    #[test]
    fn auto_steps_down_when_the_connection_falls_behind_and_never_below_720p30() {
        let mut tuner = Tuner::new(None);
        let t = Instant::now();
        opened(&mut tuner, t);
        // The first reading is the baseline.
        assert!(stats(&mut tuner, t, 2, 40, 0, 20.).is_none());
        // Frames lost: one step down, to fewer bits at the same 720p30.
        let down = stats(&mut tuner, t, 4, 80, 2, 20.).unwrap();
        assert_eq!(down["payload"]["target_bitrate_kbps"], 1500);
        assert_eq!(down["payload"]["max_fps"], 30);
        // A change settles before the next.
        assert!(stats(&mut tuner, t, 6, 120, 2, 900.).is_none());
        // Acknowledgements far slower than the best round trip: down again.
        let down = stats(&mut tuner, t, 8, 160, 2, 900.).unwrap();
        assert_eq!(down["payload"]["target_bitrate_kbps"], 1000);
        let mut last = down;
        for step in 1..=10 {
            let seconds = 8 + step * 2;
            if let Some(said) = stats(&mut tuner, t, seconds, 160 + seconds * 10, 2 + step, 900.) {
                last = said;
            }
        }
        // The floor: still 720p at 30 fps, only fewer bits.
        assert_eq!(last["payload"]["max_dimension"], 1280);
        assert_eq!(last["payload"]["max_fps"], 30);
        assert_eq!(last["payload"]["target_bitrate_kbps"], 600);
    }

    #[test]
    fn a_connection_slow_from_the_start_still_counts_as_lagging() {
        let mut tuner = Tuner::new(None);
        let t = Instant::now();
        opened(&mut tuner, t);
        // The best round trip it ever sees is already over a second.
        assert!(stats(&mut tuner, t, 2, 40, 0, 1200.).is_none());
        let down = stats(&mut tuner, t, 4, 60, 0, 1250.).unwrap();
        assert_eq!(down["payload"]["target_bitrate_kbps"], 1500);
        // Quicker than before, but not quick: no climb back.
        let mut tuner = Tuner::new(None);
        opened(&mut tuner, t);
        for s in 1..=12 {
            assert!(stats(&mut tuner, t, s * 2, s * 60, 0, 400.).is_none());
        }
    }

    #[test]
    fn auto_climbs_after_steady_healthy_readings_but_not_on_a_still_screen() {
        let mut tuner = Tuner::new(None);
        let t = Instant::now();
        opened(&mut tuner, t);
        assert!(stats(&mut tuner, t, 2, 0, 0, 10.).is_none());
        // A still screen sends a frame now and then: no evidence, no climb.
        for s in 1..=10 {
            assert!(stats(&mut tuner, t, 2 + s * 2, s, 0, 10.).is_none());
        }
        // A moving screen, acknowledged quickly, three readings in a row.
        assert!(stats(&mut tuner, t, 24, 70, 0, 12.).is_none());
        assert!(stats(&mut tuner, t, 26, 130, 0, 11.).is_none());
        let up = stats(&mut tuner, t, 28, 190, 0, 12.).unwrap();
        assert_eq!(up["payload"]["max_dimension"], 1920);
        assert_eq!(up["payload"]["max_fps"], 30);
        // The next climb waits for three more healthy readings and the pause.
        assert!(stats(&mut tuner, t, 30, 250, 0, 12.).is_none());
        assert!(stats(&mut tuner, t, 32, 310, 0, 12.).is_none());
        assert!(stats(&mut tuner, t, 34, 370, 0, 12.).is_none());
        let up = stats(&mut tuner, t, 36, 430, 0, 12.).unwrap();
        assert_eq!(up["payload"]["max_fps"], 60);
        assert_eq!(up["payload"]["target_bitrate_kbps"], 8000);
    }

    #[test]
    fn a_climb_soon_undone_waits_longer_before_the_next() {
        let mut tuner = Tuner::new(None);
        let t = Instant::now();
        opened(&mut tuner, t);
        stats(&mut tuner, t, 2, 0, 0, 10.);
        stats(&mut tuner, t, 4, 60, 0, 10.);
        stats(&mut tuner, t, 6, 120, 0, 10.);
        let up = stats(&mut tuner, t, 8, 180, 0, 10.).unwrap();
        assert_eq!(up["payload"]["max_dimension"], 1920);
        // The better quality was too much: back down.
        let down = stats(&mut tuner, t, 12, 240, 3, 10.).unwrap();
        assert_eq!(down["payload"]["max_dimension"], 1280);
        // Healthy again, but the next climb now waits 16 s, not 8.
        for s in [14, 16, 18, 20, 22, 24, 26] {
            assert!(
                stats(&mut tuner, t, s, s * 30, 3, 10.).is_none(),
                "climbed at {s}s"
            );
        }
        let up = stats(&mut tuner, t, 28, 900, 3, 10.).unwrap();
        assert_eq!(up["payload"]["max_dimension"], 1920);
    }

    #[test]
    fn a_stopped_stream_is_asked_for_a_keyframe_at_any_quality() {
        for fixed in [None, Some(QUALITIES[0].1)] {
            let mut tuner = Tuner::new(fixed);
            let t = Instant::now();
            opened(&mut tuner, t);
            assert!(reading(&mut tuner, t, 2, (40, 40), 0, 20.).is_empty());
            // The computer counts frames; the viewer acknowledges none of them.
            let said = reading(&mut tuner, t, 4, (90, 40), 1, 20.);
            assert_eq!(
                said[0],
                json!({"type":"request_keyframe","payload":{"session_id":"media-1"}})
            );
            // Auto also takes it as a connection that fell behind.
            assert_eq!(said.len(), if fixed.is_none() { 2 } else { 1 });
            // Asked again only after a pause.
            assert!(reading(&mut tuner, t, 6, (140, 40), 1, 20.).is_empty());
            let again = reading(&mut tuner, t, 10, (190, 40), 1, 20.);
            assert_eq!(again[0]["type"], "request_keyframe");
            // A still screen counts few frames and is not stopped.
            assert!(reading(&mut tuner, t, 20, (192, 40), 1, 20.).is_empty());
        }
    }

    #[test]
    fn a_reopened_session_keeps_the_step_auto_reached() {
        let mut tuner = Tuner::new(None);
        let t = Instant::now();
        opened(&mut tuner, t);
        stats(&mut tuner, t, 2, 40, 0, 20.);
        stats(&mut tuner, t, 4, 80, 3, 20.).unwrap();
        let said = opened(&mut tuner, t + Duration::from_secs(5));
        assert_eq!(said[0]["payload"]["target_bitrate_kbps"], 1500);
    }
}
