use crate::{
    Error, Result, auth, catalog, common, connectors, db, dpop,
    events::EventHub,
    memory::MemoryStore,
    providers,
    rooms::{self, RoomEngine},
    runtime::Runtime,
    services, settings,
};
use axum::{
    Json, Router,
    extract::{
        ConnectInfo, DefaultBodyLimit, Extension, Query, State, WebSocketUpgrade,
        ws::{CloseFrame, Message, WebSocket},
    },
    http::{HeaderMap, HeaderValue, StatusCode},
    response::{Html, IntoResponse, Response},
    routing::{any, get, post},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::HashMap,
    net::SocketAddr,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};

#[path = "server_link.rs"]
mod link;
#[path = "server_media.rs"]
mod media;

pub(crate) const WS_MESSAGE_LIMIT: usize = 64 * 1024 * 1024;
/// Requests one connection runs at once. More wait their turn, so a client
/// never loses its connection for asking too much at once.
const WS_REQUESTS: usize = 64;
/// More than this running and waiting at once is not an app talking.
const WS_REQUESTS_HARD: usize = 1024;

pub struct App {
    pub home: PathBuf,
    pub events: EventHub,
    pub runtime: Arc<Runtime>,
    pub rooms: Arc<RoomEngine>,
    pub dreaming: Arc<crate::dreaming::Dreaming>,
    pub discord: Arc<crate::discord::Discord>,
    memory: MemoryStore,
    tickets: Mutex<HashMap<String, (String, f64)>>,
    /// Answers kept for a client that lost its socket and asks again.
    replies: Arc<link::Replies>,
    send_order: Arc<crate::send_order::SendOrder>,
    media: media::Links,
    tunnels: crate::vm_apps::Tunnels,
    proofs: Arc<dpop::Proofs>,
    route_key: Arc<ring::signature::Ed25519KeyPair>,
    logins: Mutex<HashMap<String, BrowserLogin>>,
    auth_connection: Mutex<rusqlite::Connection>,
    bot_lifecycle: Arc<tokio::sync::Mutex<()>>,
    pub address: SocketAddr,
    _network_guard: common::DaemonListener,
    pub web_dist: Option<PathBuf>,
    stop: tokio::sync::watch::Sender<bool>,
    /// Bot deletion and promotion run one at a time, so a bot made primary
    /// mid-delete never has its sections purged before the refusal.
    roles: Arc<tokio::sync::Mutex<()>>,
    #[cfg(test)]
    section_delete_retired: tokio::sync::Notify,
    #[cfg(test)]
    section_delete_rolled_back: tokio::sync::Notify,
}
struct BrowserLogin {
    client: String,
    verifier: String,
    next: String,
    expires: f64,
    redirect_uri: String,
}
// A CLI request owns its hidden run even if the WebSocket disappears mid-turn.
struct HiddenRun {
    runtime: Arc<Runtime>,
    owner: String,
    stored: String,
}
impl Drop for HiddenRun {
    fn drop(&mut self) {
        let runtime = self.runtime.clone();
        let owner = self.owner.clone();
        let stored = self.stored.clone();
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            handle.spawn(async move {
                let _ = runtime.close_stored(&owner, &stored).await;
            });
        }
    }
}
impl App {
    pub fn new(
        home: PathBuf,
        address: SocketAddr,
        pi: PathBuf,
        web_dist: Option<PathBuf>,
    ) -> Result<Arc<Self>> {
        db::migrate(&home)?;
        if let Err(error) = crate::runtime_store::finish_deletes(&home) {
            eprintln!("Could not finish deleting sections: {}", error.message);
        }
        // Before any client can connect. The daemon starts without it; it
        // fails this way only before it deletes anything.
        if let Err(error) = catalog::one_chat_per_bot(&home) {
            eprintln!(
                "The upgrade to one chat per bot stopped before deleting anything and runs again on the next start: {}",
                error.message
            );
        }
        if let Err(error) = catalog::keep_name_faces(&home) {
            eprintln!("Could not keep the bots' faces: {}", error.message);
        }
        if let Err(error) = crate::machines::migrate(&home) {
            eprintln!("Could not keep the bots' computers: {}", error.message);
        }
        let events = EventHub::new();
        crate::computers::attach(&home, events.clone());
        crate::machines::attach_events(&home, events.clone());
        crate::app_updates::attach_events(&home, events.clone());
        crate::providers::attach(&home, events.clone());
        crate::voice::attach(&home, events.clone());
        let runtime = Runtime::new(home.clone(), events.clone(), pi)?;
        if let Ok(handle) = tokio::runtime::Handle::try_current() {
            let runtime = runtime.clone();
            let home = home.clone();
            handle.spawn(async move {
                match db::open(&home).and_then(|conn| {
                    common::rows(&conn, "SELECT name FROM bots ORDER BY name", &[])
                }) {
                    Ok(bots) => {
                        for bot in bots {
                            if let Some(name) = bot["name"].as_str() {
                                runtime.refresh_description(name).await;
                            }
                        }
                    }
                    Err(error) => {
                        eprintln!("Could not refresh bot descriptions: {}", error.message)
                    }
                }
            });
        }
        let rooms = Arc::new(RoomEngine::new(
            home.clone(),
            runtime.clone(),
            events.clone(),
        ));
        let dreaming =
            crate::dreaming::Dreaming::new(home.clone(), runtime.clone(), events.clone());
        let discord = crate::discord::Discord::new(home.clone(), events.clone(), rooms.clone());
        auth::local_token(&home)?;
        let (stop, _) = tokio::sync::watch::channel(false);
        let app = Arc::new(Self {
            memory: MemoryStore::new(home.clone()),
            auth_connection: Mutex::new(db::open(&home)?),
            bot_lifecycle: Arc::new(tokio::sync::Mutex::new(())),
            home,
            events,
            runtime,
            rooms,
            dreaming,
            discord,
            tickets: Mutex::new(HashMap::new()),
            route_key: services::route_key()?,
            replies: Arc::default(),
            send_order: Arc::default(),
            media: Default::default(),
            tunnels: Default::default(),
            proofs: Arc::new(dpop::Proofs::default()),
            logins: Mutex::new(HashMap::new()),
            address,
            _network_guard: common::DaemonListener::register(address),
            web_dist,
            stop,
            roles: Arc::default(),
            #[cfg(test)]
            section_delete_retired: tokio::sync::Notify::new(),
            #[cfg(test)]
            section_delete_rolled_back: tokio::sync::Notify::new(),
        });
        app.runtime.set_dispatcher(Arc::downgrade(&app));
        // Before the ready line, so the app that started this daemon can tell
        // it is its own (`hosts_daemon` in `hexbot.apps.report`).
        app.install_id()?;
        Ok(app)
    }
    /// Serve another address with the same bots: running turns and the event
    /// log carry over; connections to the old address are closed by `disconnect`.
    pub fn rebind(&self, address: SocketAddr) -> Result<Arc<Self>> {
        let (stop, _) = tokio::sync::watch::channel(false);
        let app = Arc::new(Self {
            memory: MemoryStore::new(self.home.clone()),
            auth_connection: Mutex::new(db::open(&self.home)?),
            bot_lifecycle: self.bot_lifecycle.clone(),
            home: self.home.clone(),
            events: self.events.clone(),
            runtime: self.runtime.clone(),
            rooms: self.rooms.clone(),
            dreaming: self.dreaming.clone(),
            discord: self.discord.clone(),
            tickets: Mutex::new(std::mem::take(&mut *self.tickets.lock().unwrap())),
            replies: self.replies.clone(),
            send_order: self.send_order.clone(),
            media: Default::default(),
            tunnels: Default::default(),
            proofs: self.proofs.clone(),
            route_key: self.route_key.clone(),
            logins: Mutex::new(std::mem::take(&mut *self.logins.lock().unwrap())),
            address,
            _network_guard: common::DaemonListener::register(address),
            web_dist: self.web_dist.clone(),
            stop,
            roles: self.roles.clone(),
            #[cfg(test)]
            section_delete_retired: tokio::sync::Notify::new(),
            #[cfg(test)]
            section_delete_rolled_back: tokio::sync::Notify::new(),
        });
        app.runtime.set_dispatcher(Arc::downgrade(&app));
        Ok(app)
    }
    pub async fn call(self: &Arc<Self>, owner: &str, method: &str, p: &Value) -> Result<Value> {
        let start = common::now() * 1000.;
        let result = self.call_locked(owner, method, p).await;
        crate::diagnostics::get().rpc(method, start, &result);
        crate::usage::rpc(&self.home, method, &result);
        result
    }
    async fn call_locked(self: &Arc<Self>, owner: &str, method: &str, p: &Value) -> Result<Value> {
        // Reserve name reuse in request order before handing deletion to its
        // cancellation-safe task, including through a rebound listener.
        let bot_lifecycle = if matches!(
            method,
            "hexbot.bots.create" | "hexbot.bots.create_primary" | "hexbot.bots.delete"
        ) {
            Some(self.bot_lifecycle.clone().lock_owned().await)
        } else {
            None
        };
        // Bot deletion and promotion run one at a time.
        let roles = if matches!(method, "hexbot.bots.delete" | "hexbot.bots.set_primary") {
            Some(self.roles.clone().lock_owned().await)
        } else {
            None
        };
        if matches!(
            method,
            "hexbot.bots.delete"
                | "hexbot.sections.delete"
                | "hexbot.rooms.delete"
                | "hexbot.rooms.remove_member"
        ) || (method == "hexbot.rooms.update" && p.get("members").is_some())
        {
            // A disconnected/cancelled RPC must not abandon retirement halfway
            // through Pi shutdown. This task owns closure, decision and rollback.
            let app = self.clone();
            let (owner, method, p) = (owner.to_owned(), method.to_owned(), p.clone());
            return tokio::spawn(async move {
                let _locks = (bot_lifecycle, roles);
                Box::pin(app.call_inner(&owner, &method, &p)).await
            })
            .await
            .map_err(|error| Error::new(5200, format!("deletion failed: {error}")))?;
        }
        let _locks = (bot_lifecycle, roles);
        // Boxed: the dispatcher is large, and the primary bot's tools reach it again.
        Box::pin(self.call_inner(owner, method, p)).await
    }
    async fn call_inner(self: &Arc<Self>, owner: &str, method: &str, p: &Value) -> Result<Value> {
        if *self.stop.borrow() {
            return Err(Error::new(5200, "Reconnect to continue"));
        }
        common::user(&self.home, owner)?;
        let mut admission = Vec::new();
        // Drain openers before the final busy check. New opens fail admission
        // until closure and the catalog decision finish.
        if method == "hexbot.bots.delete" {
            let bot = common::required(p, "name")?;
            common::bot_owner(&self.home, owner, bot)?;
            catalog::check_deletable(&self.home, owner, bot)?;
            self.check_bot_delete_idle(bot)?;
            admission.push(
                self.runtime
                    .admission
                    .pause(crate::admission::Scope::Bot(bot.into()))
                    .await,
            );
        }
        let room_post = if method == "hexbot.rooms.send" {
            Some(self.runtime.admission.enter(crate::admission::Scope::Room(
                common::required(p, "id")?.into(),
            ))?)
        } else {
            None
        };
        let mut affected_rooms = Vec::new();
        let mut retirements = Vec::new();
        // Deletes are orchestrated here: admission, close, catalog decision.
        if method == "hexbot.sections.delete" {
            let stored = common::required(p, "id")?;
            catalog::check_section_delete(&self.home, owner, stored)?;
            // The catalog removes its row before its history.
            retirements.push(self.runtime.retire_for_delete(owner, stored).await?);
            #[cfg(test)]
            self.section_delete_retired.notify_waiters();
        }
        if method == "hexbot.bots.delete" {
            let bot = common::required(p, "name")?;
            common::bot_owner(&self.home, owner, bot)?;
            self.check_bot_delete_idle(bot)?;
            affected_rooms = common::rows(
                &db::open(&self.home)?,
                "SELECT r.id,r.owner_id FROM rooms r JOIN room_members m ON m.room_id=r.id WHERE m.member_kind='bot' AND m.member_id=? AND m.left_at IS NULL",
                &[&bot],
            )?;
            for room in &affected_rooms {
                self.rooms
                    .stop_internal(room["id"].as_str().unwrap_or(""))
                    .await?;
            }
            let home = self.home.clone();
            let caller = owner.to_owned();
            let name = bot.to_owned();
            let sessions = tokio::task::spawn_blocking(move || {
                catalog::retire_bot_delete(&home, &caller, &name)
            })
            .await
            .map_err(|error| Error::new(5200, format!("bot retirement failed: {error}")))??;
            let prepared: Result<()> = async {
                for session in sessions {
                    self.runtime.close_stored(
                        common::required(&session, "owner")?,
                        common::required(&session, "id")?,
                    ).await?;
                }
                // Stop recipient threads before archiving them in the catalog transaction.
                let threads = common::rows(
                    &db::open(&self.home)?,
                    "SELECT id FROM sections WHERE peer_bot=? AND owner_id=? AND archived_at IS NULL",
                    &[&bot, &owner],
                )?;
                for thread in threads {
                    self.runtime.close_stored(owner, common::required(&thread, "id")?).await?;
                }
                Ok(())
            }.await;
            if let Err(error) = prepared {
                let (home, name) = (self.home.clone(), bot.to_owned());
                tokio::task::spawn_blocking(move || catalog::rollback_bot_delete(&home, &name))
                    .await
                    .map_err(|e| Error::new(5200, e.to_string()))??;
                return Err(error);
            }
        }
        if method == "hexbot.rooms.update" && p.get("members").is_some() {
            let room = common::required(p, "id")?;
            admission.push(
                self.runtime
                    .admission
                    .pause(crate::admission::Scope::Room(room.into()))
                    .await,
            );
            let current = rooms::get(&self.home, owner, room)?;
            let wanted =
                rooms::validate_update(&db::open(&self.home)?, owner, &current, p)?.unwrap();
            let active = rooms::active_bots(&current);
            let sessions = common::rows(
                &db::open(&self.home)?,
                "SELECT bot,stored_session_id FROM room_sessions WHERE room_id=?",
                &[&room],
            )?;
            for session in sessions {
                let bot = common::required(&session, "bot")?;
                if active.iter().any(|b| b == bot) && !wanted.iter().any(|b| b == bot) {
                    self.runtime
                        .close_stored(owner, common::required(&session, "stored_session_id")?)
                        .await?;
                }
            }
        }
        let mut removed_sessions = Vec::new();
        // Removing a bot or the room closes sessions first, so ownership is
        // checked once here and the rooms helpers below do not repeat it.
        if matches!(method, "hexbot.rooms.delete" | "hexbot.rooms.remove_member") {
            let room = common::required(p, "id")?;
            // Order removals before deciding which one removes the last bot.
            // Joins remain allowed while processes close.
            admission.push(
                self.runtime
                    .admission
                    .pause(crate::admission::Scope::Room(room.into()))
                    .await,
            );
            let row = rooms::get(&self.home, owner, room)?;
            let bot = p["bot"].as_str();
            let active = row["members"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| m["member_kind"] == "bot" && m["left_at"].is_null())
                .map(|m| m["member_id"].as_str())
                .collect::<Vec<_>>();
            // Removing the last bot deletes the room, unless the caller asked to keep it.
            let deleting = method == "hexbot.rooms.delete" || active == [bot];
            if deleting && method == "hexbot.rooms.remove_member" && p["keep_room"] == true {
                return Err(rooms::last_bot());
            }
            if deleting {
                self.rooms.stop_internal(room).await?;
            }
            removed_sessions = common::rows(
                &db::open(&self.home)?,
                "SELECT stored_session_id FROM room_sessions WHERE room_id=?1 AND (?2 OR bot=?3)",
                &[&room, &deleting, &bot],
            )?;
            if deleting {
                // Close before metadata cascades remove the only stored-id mapping.
                self.rooms.stop_internal(room).await?;
                let targets = rooms::delete_targets(&self.home, &db::open(&self.home)?, room)?;
                removed_sessions.clear();
                let prepared: Result<()> = async {
                    for target in targets {
                        retirements.push(
                            self.runtime
                                .retire_for_room_delete(
                                    common::required(&target, "owner")?,
                                    common::required(&target, "id")?,
                                    room,
                                )
                                .await?,
                        );
                    }
                    Ok(())
                }
                .await;
                if let Err(error) = prepared {
                    self.runtime.rollback_retirements(retirements).await?;
                    return Err(error);
                }
            }
        }
        // A concurrent bot deletion can make a non-last removal become the
        // last one in the catalog transaction. Close its bot before that
        // decision too; the other room members keep their processes.
        for session in &removed_sessions {
            self.runtime
                .close_stored(owner, common::required(session, "stored_session_id")?)
                .await?;
        }
        let result = match method {
            "hexbot.cli.send" => {
                let bot = common::required(p, "bot")?;
                common::bot_owner(&self.home, owner, bot)?;
                let stored = format!("cli-{}", common::id());
                let _run = HiddenRun {
                    runtime: self.runtime.clone(),
                    owner: owner.to_owned(),
                    stored: stored.clone(),
                };
                let live = self.runtime.ensure_hidden(owner, bot, &stored).await?;
                self.events.emit(
                    owner,
                    Some(&live),
                    "hexbot.cli.session",
                    json!({"request_id":p["request_id"]}),
                );
                let answer = self
                    .runtime
                    .run_hidden_job(
                        owner,
                        bot,
                        &stored,
                        common::required(p, "text")?,
                        &json!({}),
                    )
                    .await;
                let _ = self.runtime.close_stored(owner, &stored).await;
                answer.map(|text| json!({"text":text}))
            }
            "gateway.ping" => Ok(json!({"pong":true,"timestamp":common::now()})),
            "gateway.capabilities" => Ok(
                json!({"heartbeat":true,"change_events":true,"replay_epoch":self.events.epoch()}),
            ),
            "session.events.since" => Ok(self.events.since_until(
                owner,
                common::required(p, "session_id")?,
                p["last_seen"].as_u64().unwrap_or(0),
                p["until"].as_u64(),
            )),
            "hexbot.info" => Ok(json!({
                "transcript_identity": true,
                "version": crate::version(),
                "hermes_version": serde_json::from_str::<Value>(include_str!("../../pi-runtime/package.json"))
                    .ok()
                    .and_then(|p| {
                        p["dependencies"]["@earendil-works/pi-coding-agent"]
                            .as_str()
                            .map(str::to_owned)
                    }),
                "daemon_name": auth::daemon_name(),
                "install_id": self.install_id()?,
                // Always true; kept for older clients that still read it.
                "auth_required": true,
                "pairing_supported": true,
                // Update everything: apps report here and take requests.
                "app_updates": true,
                "update_capability": std::env::var("HEXBOT_SUPERVISOR")
                    .ok()
                    .filter(|s| matches!(s.as_str(), "desktop" | "service")),
                "lan_enabled": settings::get(&self.home)?["lan_enabled"],
                "addresses": self.addresses(),
                "platform": std::env::consts::OS,
                "sandbox": crate::credentials::sandbox(),
                // Clients describe Manual, Auto and Bypass only to a daemon that has them.
                "approvals": "sandbox",
                "interactive_approvals": true,
                // `hexbot.approvals.rules.*`: persistent Always allow and Ask first rules.
                "approval_rules": true,
                // `hexbot.sections.create` returns the bot's one chat; an older
                // daemon makes a new section every time.
                "one_chat": true,
                // `session.recall` takes back the owner's latest message in a chat.
                "recall": true,
                // `hexbot.sections.history` reads a chat without starting its bot.
                "section_history": true,
                // The history methods take `history_limit` and `history_before`:
                // a long chat opens on its newest rows and pages back.
                "history_pages": true,
                // `hexbot.reactions.*`: an emoji on a message in a bot's chat.
                "reactions": true,
                // `hexbot.search`: words, files and visuals in every chat and room.
                "search": true,
                // Jobs that start on new mail, an event, GitHub or a call.
                "job_triggers": true,
                "home": self.home
            })),
            "hexbot.search" => {
                let (home, owner, p) = (self.home.clone(), owner.to_owned(), p.clone());
                tokio::task::spawn_blocking(move || crate::search::call(&home, &owner, &p))
                    .await
                    .map_err(|error| Error::new(5200, error.to_string()))?
            }
            "hexbot.sections.history" => {
                let (home, owner, p) = (self.home.clone(), owner.to_owned(), p.clone());
                tokio::task::spawn_blocking(move || catalog::section_history(&home, &owner, &p))
                    .await
                    .map_err(|error| Error::new(5200, error.to_string()))?
            }
            "hexbot.diagnostics.get" => {
                let (home, owner, p) = (self.home.clone(), owner.to_owned(), p.clone());
                let load = self.runtime.diagnostic_load();
                tokio::task::spawn_blocking(move || {
                    crate::diagnostics::get().snapshot(&home, &owner, load, &p)
                })
                .await
                .map_err(|error| Error::new(5200, error.to_string()))
            }
            "hexbot.diagnostics.logs" => {
                let (home, p) = (self.home.clone(), p.clone());
                tokio::task::spawn_blocking(move || crate::log_files::read(&home, &p))
                    .await
                    .map_err(|error| Error::new(5200, error.to_string()))?
            }
            "hexbot.diagnostics.trace" => Ok(crate::diagnostics::get().trace(
                p["trace"]
                    .as_u64()
                    .ok_or_else(|| Error::new(4200, "missing parameter: trace"))?,
            )),
            "hexbot.rooms.stop" => {
                Ok(json!({"stopped":self.rooms.stop(owner,common::required(p,"id")?).await?}))
            }
            "hexbot.rooms.delete" => {
                let (home, room_id) = (self.home.clone(), common::required(p, "id")?.to_owned());
                tokio::task::spawn_blocking(move || rooms::delete(&home, &room_id))
                    .await
                    .map_err(|error| Error::new(5200, error.to_string()))?
            }
            "hexbot.rooms.remove_member" => {
                let (home, owner, room_id, bot_name, keep_room) = (
                    self.home.clone(),
                    owner.to_owned(),
                    common::required(p, "id")?.to_owned(),
                    common::required(p, "bot")?.to_owned(),
                    p["keep_room"] == true,
                );
                tokio::task::spawn_blocking(move || {
                    rooms::remove_bot(&home, &owner, &room_id, &bot_name, keep_room)
                })
                .await
                .map_err(|error| Error::new(5200, error.to_string()))?
            }
            _ => {
                if let Some(result) = self.discord.call(owner, method, p).await {
                    result
                } else if let Some(result) = self.dreaming.call(owner, method, p).await {
                    result
                } else if let Some(result) = self.runtime.call(owner, method, p).await {
                    result
                } else if crate::rpc::METHODS.contains(&method) {
                    crate::rpc::call(&self.memory, owner, method, p)
                } else if let Some(result) = {
                    let _gate = if method == "hexbot.devices.revoke" {
                        Some(
                            crate::computers::dispatch_gate(&self.home)
                                .lock_owned()
                                .await,
                        )
                    } else {
                        None
                    };
                    auth::call(&self.home, owner, method, p)
                } {
                    result
                } else if method == "hexbot.sections.delete" {
                    let (home, owner, p) = (self.home.clone(), owner.to_owned(), p.clone());
                    tokio::task::spawn_blocking(move || {
                        catalog::call(&home, &owner, "hexbot.sections.delete", &p)
                            .expect("hexbot.sections.delete is handled by catalog")
                    })
                    .await
                    .map_err(|error| Error::new(5200, error.to_string()))?
                } else if method == "hexbot.bots.delete" {
                    // Run commit, dispatch barrier, all post-commit cleanup,
                    // and client change notifications in one daemon-owned task
                    // so a WebSocket disconnect mid-delete never strands
                    // cleanup, leaves the bot name reserved, or drops events.
                    let home = self.home.clone();
                    let owner_owned = owner.to_owned();
                    let name = common::required(p, "name")?.to_owned();
                    let discord = self.discord.clone();
                    let events = self.events.clone();
                    let delete_rooms = std::mem::take(&mut affected_rooms);
                    tokio::spawn(async move {
                        catalog::commit_bot_delete_async(&home, &owner_owned, &name).await?;
                        let result = tokio::task::spawn_blocking({
                            let (home, name) = (home.clone(), name.clone());
                            move || catalog::complete_bot_delete(&home, &name)
                        })
                        .await
                        .map_err(|error| {
                            Error::new(5200, format!("bot cleanup failed: {error}"))
                        })?;
                        crate::connectors::close_bot(&home, &name).await;
                        crate::computers::forget_bot(&home, &name).await;
                        if let Err(error) = discord
                            .forget(&name)
                            .and_then(|()| crate::discord::forget_bot(&home, &name))
                        {
                            eprintln!(
                                "Could not disconnect {name} from Discord: {}",
                                error.message
                            );
                        }
                        events.emit(
                            &owner_owned,
                            None,
                            "hexbot.bots.changed",
                            json!({"deleted": true, "bot": name, "name": name}),
                        );
                        crate::machines::changed(&home, &owner_owned);
                        crate::vault::changed(&events, &owner_owned);
                        for room in delete_rooms {
                            events.emit(
                                room["owner_id"].as_str().unwrap_or(""),
                                None,
                                "hexbot.rooms.changed",
                                json!({"id": room["id"]}),
                            );
                        }
                        Ok(result)
                    })
                    .await
                    .map_err(|error| Error::new(5200, format!("bot delete task failed: {error}")))?
                } else if let Some(result) = {
                    let _gate = if matches!(method, "hexbot.bots.update" | "profiles.configure") {
                        Some(
                            crate::computers::dispatch_gate(&self.home)
                                .lock_owned()
                                .await,
                        )
                    } else {
                        None
                    };
                    catalog::call(&self.home, owner, method, p)
                } {
                    if let Ok(value) = &result
                        && matches!(
                            method,
                            "hexbot.bots.create"
                                | "hexbot.bots.create_primary"
                                | "hexbot.bots.update"
                                | "profiles.configure"
                        )
                        && let Some(name) = value["bot"]["name"].as_str().or(value["name"].as_str())
                    {
                        self.runtime.spawn_description_refresh(name);
                    }
                    result
                } else if let Some(result) = {
                    let _gate = if method == "hexbot.settings.set"
                        && p["patch"].get("approval_mode").is_some()
                    {
                        Some(
                            crate::computers::dispatch_gate(&self.home)
                                .lock_owned()
                                .await,
                        )
                    } else {
                        None
                    };
                    settings::call(&self.home, owner, method, p)
                } {
                    result
                } else if let Some(result) =
                    crate::approval_rules::call(&self.home, owner, method, p)
                {
                    if result.is_ok() && crate::approval_rules::CHANGES.contains(&method) {
                        self.events
                            .emit(owner, None, "hexbot.approvals.changed", json!({}));
                    }
                    result
                } else if let Some(result) = {
                    let _gate = if method == "hexbot.rooms.update" {
                        Some(
                            crate::computers::dispatch_gate(&self.home)
                                .lock_owned()
                                .await,
                        )
                    } else {
                        None
                    };
                    rooms::call(&self.home, owner, method, p)
                } {
                    result
                } else if let Some(result) =
                    crate::vault::call_async_notifying(&self.home, &self.events, owner, method, p)
                        .await
                {
                    result
                } else if let Some(result) = crate::reactions::call(&self.home, owner, method, p) {
                    // Every app showing the chat draws the reaction.
                    if method == "hexbot.reactions.set"
                        && let Ok(changed) = &result
                    {
                        self.events
                            .emit(owner, None, "hexbot.reactions.changed", changed.clone());
                    }
                    result
                } else if let Some(result) = crate::computers::call(&self.home, method, p).await {
                    result
                } else if let Some(result) =
                    crate::machines::call(&self.home, owner, method, p).await
                {
                    result
                } else if let Some(result) = crate::voice::call(&self.home, owner, method, p).await
                {
                    if result.is_ok() && crate::voice::CHANGES.contains(&method) {
                        self.events
                            .emit(owner, None, "hexbot.voice.changed", json!({}));
                    }
                    result
                } else if method == "hexbot.plugins.install" && p.get("collection").is_some() {
                    crate::plugins::collections::install(&self.home, owner, p).await
                } else if let Some(result) = connectors::call(&self.home, owner, method, p).await {
                    result
                } else if let Some(result) = {
                    let _gate = if matches!(
                        method,
                        "hexbot.plugins.set_bots"
                            | "hexbot.plugins.configure"
                            | "hexbot.plugins.remove"
                    ) {
                        Some(
                            crate::computers::dispatch_gate(&self.home)
                                .lock_owned()
                                .await,
                        )
                    } else {
                        None
                    };
                    crate::plugins::call(&self.home, owner, method, p)
                } {
                    // A changed or removed server's open connections close;
                    // the next call reconnects with its new settings.
                    if result.is_ok()
                        && matches!(method, "hexbot.plugins.configure" | "hexbot.plugins.remove")
                        && let Ok(server) = crate::plugins::server_of(
                            p["kind"].as_str().unwrap_or(""),
                            p["id"].as_str().unwrap_or(""),
                        )
                    {
                        connectors::drop_sessions(&self.home, &server).await;
                    }
                    // A server with a new address may want a sign-in first.
                    let changed = match method {
                        "hexbot.plugins.install" => Some(("package", p["name"].as_str())),
                        "hexbot.plugins.configure" => {
                            Some((p["kind"].as_str().unwrap_or(""), p["id"].as_str()))
                        }
                        _ => None,
                    };
                    if result.is_ok()
                        && let Some((kind, Some(id))) = changed
                        && let Ok(server) = crate::plugins::server_of(kind, id)
                        && let Ok(config) = common::read_config(&self.home)
                        && crate::mcp_oauth::check(
                            &self.home,
                            &server,
                            &config["mcp_servers"][&server],
                        )
                        .await
                    {
                        // The answer says so too.
                        crate::plugins::find(&self.home, owner, kind, id)
                            .map(|plugin| json!({"plugin":plugin}))
                    } else {
                        result
                    }
                } else if method == "hexbot.providers.check_recovery" {
                    common::user(&self.home, owner)?;
                    providers::check_recovery(&self.home, &self.events, true).await
                } else if let Some(result) = providers::call(&self.home, owner, method, p).await {
                    result
                } else if let Some(result) =
                    crate::accounts::call(&self.home, owner, method, p, self.address.port()).await
                {
                    // A sign-in that finished on its own (a Microsoft code, the
                    // browser back on this computer) is seen by the poll.
                    if result.as_ref().is_ok_and(|v| {
                        crate::accounts::CHANGES.contains(&method)
                            || (method == "hexbot.accounts.sign_in_poll" && v["status"] == "done")
                    }) {
                        self.events
                            .emit(owner, None, "hexbot.connectors.changed", json!({}));
                    }
                    result
                } else if let Some(result) = services::call(&self.home, owner, method, p).await {
                    result
                } else {
                    Err(Error::new(-32601, format!("unknown method: {method}")))
                }
            }
        };
        if result.is_err() && method == "hexbot.bots.delete" {
            let (home, name) = (self.home.clone(), common::required(p, "name")?.to_owned());
            tokio::task::spawn_blocking(move || catalog::rollback_bot_delete(&home, &name))
                .await
                .map_err(|error| Error::new(5200, error.to_string()))??;
        }
        if result.is_err() && !retirements.is_empty() {
            self.runtime
                .rollback_retirements(std::mem::take(&mut retirements))
                .await?;
            #[cfg(test)]
            self.section_delete_rolled_back.notify_waiters();
        }
        let mut result = result?;
        // Membership may change while Pi closes. If another bot now keeps the
        // room, removal has no deletion decision to commit these retirements.
        if method == "hexbot.rooms.remove_member"
            && result["room"]["deleted"] != true
            && !retirements.is_empty()
        {
            self.runtime.rollback_retirements(retirements).await?;
        }
        // Open Heartbeat tabs and the CLI's changes meet: the switch and the next run move.
        if method == "hexbot.settings.set"
            && p["patch"]
                .as_object()
                .is_some_and(|patch| patch.contains_key("heartbeat_enabled"))
        {
            self.events
                .emit(owner, None, "hexbot.heartbeat.changed", json!({}));
        }
        // Bots carry the limits in effect, so a new default reaches every open
        // app, whichever app or bot changed it.
        if method == "hexbot.settings.set"
            && p["patch"].as_object().is_some_and(|patch| {
                patch.contains_key("soul_char_limit") || patch.contains_key("memory_char_limit")
            })
        {
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
        }
        // Each running turn lists the cards it still waits on, so a client
        // drops the ones it missed being settled. Opening a room restores them.
        if matches!(method, "hexbot.rooms.get" | "hexbot.rooms.list") {
            let rooms = match result.get_mut("rooms").and_then(Value::as_array_mut) {
                Some(rooms) => rooms.iter_mut().collect::<Vec<_>>(),
                None => vec![&mut result["room"]],
            };
            for room in rooms {
                for turn in room["turns"].as_array_mut().into_iter().flatten() {
                    if let Some(live) = turn["live_session_id"].as_str().map(str::to_owned) {
                        if method == "hexbot.rooms.get" {
                            self.runtime.replay_pending(owner, &live);
                        }
                        if let Some(pending) = self.runtime.pending_requests(owner, &live) {
                            turn["pending_requests"] = json!(pending);
                        }
                        if let Some(turn_id) = self.runtime.active_turn_id(owner, &live) {
                            turn["turn_id"] = json!(turn_id);
                        }
                        if let Some(asks) = self.runtime.turn_asks(owner, &live)
                            && !asks.is_empty()
                        {
                            turn["asks"] = json!(asks);
                        }
                    }
                }
            }
        }
        if method == "hexbot.rooms.archive" && result["room"]["archived_at"].is_number() {
            self.rooms.stop(owner, common::required(p, "id")?).await?;
        }
        if !removed_sessions.is_empty() {
            db::open(&self.home)?.execute(
                "UPDATE room_sessions SET live_session_id=NULL WHERE room_id=? AND bot=?",
                rusqlite::params![common::required(p, "id")?, common::required(p, "bot")?],
            )?;
        }
        if method == "hexbot.pairing.code" {
            let code = result["code"].as_str().unwrap_or("");
            result["link"] = json!(format!(
                "hexbot://pair?host={}&port={}#code={code}",
                self.addresses()
                    .first()
                    .cloned()
                    .unwrap_or_else(|| self.address.ip().to_string()),
                self.address.port()
            ));
            result["addresses"] = json!(self.addresses());
        }
        // Where other computers reach the job: only while the daemon listens there.
        if method == "hexbot.jobs.hook" {
            let hosts = if self.address.ip().is_unspecified() {
                self.addresses()
            } else {
                vec![self.address.ip().to_string()]
            };
            let path = common::required(&result, "path")?.to_owned();
            let mut urls: Vec<_> = hosts
                .iter()
                .map(|host| format!("http://{host}:{}{path}", self.address.port()))
                .collect();
            // Hex Connect's tunnel brings calls from the internet.
            let tunnel = services::ConnectConfig::load(&self.home)?
                .map(|c| c.tunnel_hostname)
                .filter(|host| !host.is_empty());
            result["local_only"] = json!(self.address.ip().is_loopback() && tunnel.is_none());
            urls.extend(tunnel.map(|host| format!("https://{host}{path}")));
            result["urls"] = json!(urls);
        }
        if method == "hexbot.network.get" || method == "hexbot.network.set" {
            result["port"] = json!(self.address.port());
            if method == "hexbot.network.set" {
                // Kept for older apps: the listener moves and clients reconnect,
                // but the daemon and its running turns carry on.
                result["restarting"] = json!(true);
            } else {
                result["bind_host"] = json!(self.address.ip().to_string());
            }
        }
        if method == "hexbot.rooms.send" && result["duplicate"] != true {
            let id = common::required(p, "id")?;
            self.events.emit(
                owner,
                None,
                "hexbot.rooms.event",
                json!({"room_id":id,"event":result["event"]}),
            );
            self.rooms
                .notify_admitted(owner, id, room_post.as_ref().unwrap())?;
        }
        if method == "hexbot.rooms.update"
            && let Some(events) = result.as_object_mut().unwrap().remove("events")
        {
            for event in events.as_array().into_iter().flatten() {
                self.events.emit(
                    owner,
                    None,
                    "hexbot.rooms.event",
                    json!({"room_id":p["id"],"event":event}),
                );
            }
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
        }
        if matches!(
            method,
            "hexbot.rooms.add_member" | "hexbot.rooms.remove_member"
        ) && result["event"].is_object()
        {
            let event = result.as_object_mut().unwrap().remove("event").unwrap();
            self.events.emit(
                owner,
                None,
                "hexbot.rooms.event",
                json!({"room_id":p["id"],"event":event}),
            );
        }
        if method == "hexbot.bots.list" {
            if let Some(bots) = result["bots"].as_array_mut() {
                for bot in bots {
                    self.bot_status(owner, bot);
                }
            }
        } else if method == "hexbot.bots.get" {
            self.bot_status(owner, &mut result["bot"]);
        }
        if method != "hexbot.bots.delete" {
            self.changed(owner, method, p, &result);
        }
        // Creating a bot gives it computers, and a tools change can give or
        // take them: Settings, Devices reads again (bot delete emits inside
        // its daemon-owned cleanup task).
        if matches!(method, "hexbot.bots.create" | "hexbot.bots.create_primary")
            || method == "hexbot.bots.update" && p.get("tools").is_some()
        {
            crate::machines::changed(&self.home, owner);
        }
        for room in affected_rooms {
            self.events.emit(
                room["owner_id"].as_str().unwrap_or(""),
                None,
                "hexbot.rooms.changed",
                json!({"id":room["id"]}),
            );
        }
        Ok(result)
    }
    fn check_bot_delete_idle(&self, bot: &str) -> Result<()> {
        let running: bool = db::open(&self.home)?.query_row(
            "SELECT EXISTS(SELECT 1 FROM room_turns WHERE bot=? AND status='running')",
            [bot],
            |r| r.get(0),
        )?;
        let busy = self.runtime.busy_sections(bot);
        if running || !busy.is_empty() {
            let sections = busy
                .iter()
                .map(|s| json!({"id":s["id"],"status":s["status"]}))
                .collect::<Vec<_>>();
            return Err(Error::new(4211, format!("bot {bot} has unfinished work"))
                .with_data(json!({"sections":sections})));
        }
        Ok(())
    }
    /// Close this App's connections and refuse new calls; bots keep running.
    pub fn disconnect(&self) {
        self.stop.send_replace(true);
    }
    pub async fn shutdown(&self) {
        self.disconnect();
        self.discord.shutdown().await;
        self.rooms.shutdown().await;
        self.dreaming.shutdown().await;
        self.runtime.shutdown().await;
        crate::providers::detach(&self.home);
        crate::voice::stop(&self.home);
        crate::searxng::stop(&self.home).await;
    }
    fn addresses(&self) -> Vec<String> {
        settings::network(&self.home)
            .ok()
            .and_then(|v| v["addresses"].as_array().cloned())
            .unwrap_or_default()
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .collect()
    }
    fn bot_status(&self, owner: &str, bot: &mut Value) {
        if bot["status"] == "stopped" {
            return;
        }
        if let Some(status) = bot["name"]
            .as_str()
            .and_then(|name| self.runtime.status_for_bot(owner, name))
        {
            bot["status"] = status["status"].clone();
            bot["status_detail"] = status["status_detail"].clone();
        }
    }
    fn install_id(&self) -> Result<String> {
        let _guard = self
            .auth_connection
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let path = self.home.join("install_id");
        for candidate in [&path, &self.home.join("install-id")] {
            match std::fs::read_to_string(candidate) {
                Ok(value) if !value.trim().is_empty() => {
                    let id = value.trim().to_owned();
                    if candidate != &path {
                        common::atomic_write(&path, id.as_bytes())?;
                    }
                    return Ok(id);
                }
                Ok(_) => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                Err(error) => return Err(error.into()),
            }
        }
        let id = uuid::Uuid::new_v4().simple().to_string();
        common::atomic_write(&path, id.as_bytes())?;
        Ok(id)
    }
    fn changed(&self, owner: &str, method: &str, p: &Value, result: &Value) {
        // A finished sign-in connects a provider as a key does, so every bot
        // on it says so again.
        if matches!(
            method,
            "hexbot.providers.set_key"
                | "hexbot.providers.clear_key"
                | "hexbot.providers.server_save"
                | "hexbot.providers.server_remove"
                | "model.save_key"
                | "model.disconnect"
        ) || (method == "hexbot.providers.login_poll" && result["status"] == "done")
        {
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
            return;
        }
        // Installing, changing or removing a package touches servers and
        // skills alike, so every open list refreshes.
        if matches!(
            method,
            "hexbot.plugins.install" | "hexbot.plugins.configure" | "hexbot.plugins.remove"
        ) || (method == "hexbot.plugins.set_bots" && p["kind"] == "package")
        {
            for event in [
                "hexbot.connectors.changed",
                "hexbot.skills.changed",
                "hexbot.bots.changed",
            ] {
                self.events.emit(owner, None, event, json!({}));
            }
            return;
        }
        // Plugin assignment reuses each kind's event, so every open list refreshes.
        if matches!(
            method,
            "hexbot.computers.grant_service"
                | "hexbot.computers.access"
                | "hexbot.computers.sharing"
        ) {
            self.events.emit(
                owner,
                None,
                "hexbot.connectors.changed",
                json!({"connector":p["service"]}),
            );
            return;
        }
        if method == "hexbot.plugins.set_bots" {
            let id = json!({"connector":p["id"]});
            match p["kind"].as_str() {
                Some("connector") => {
                    self.events
                        .emit(owner, None, "hexbot.connectors.changed", id);
                }
                Some("skill") => {
                    self.events.emit(
                        owner,
                        None,
                        "hexbot.skills.changed",
                        json!({"name":p["id"]}),
                    );
                }
                _ => {}
            }
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
            return;
        }
        if method.starts_with("hexbot.skills.")
            && !matches!(method, "hexbot.skills.list" | "hexbot.skills.get")
        {
            let global = p["bot"].is_null() || method == "hexbot.skills.share";
            let payload = if global {
                json!({"name":p["name"]})
            } else {
                json!({"name":p["name"],"bot":p["bot"]})
            };
            self.events
                .emit(owner, None, "hexbot.skills.changed", payload);
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
            return;
        }
        if (method == "hexbot.bots.update" && p.get("skills").is_some())
            || (method == "profiles.configure" && p.get("disabled_skills").is_some())
            || (method == "hexbot.connectors.set_for_bot"
                && matches!(p["id"].as_str(), Some("notion")))
        {
            self.changed(
                owner,
                "hexbot.skills.set_for_bot",
                &json!({
                    "bot":p["bot"].as_str().or(p["name"].as_str()),
                    "name":p["id"].as_str(),
                }),
                result,
            );
        }
        let group = method.split('.').nth(1).unwrap_or("");
        let action = method.rsplit('.').next().unwrap_or("");
        if !matches!(
            action,
            "create"
                | "create_primary"
                | "set_primary"
                | "update"
                | "pin"
                | "delete"
                | "clear_status"
                | "setup"
                | "clear"
                | "set_for_bot"
                | "add_mcp"
                | "remove_mcp"
                | "rename"
                | "archive"
                | "unarchive"
                | "touch"
                | "mark_read"
                | "set"
                | "disconnect"
                | "register_poll"
                | "add_member"
                | "remove_member"
                | "run_now"
                | "restore"
        ) {
            return;
        }
        let mut payload = json!({});
        for candidate in [&result["section"], &result["room"], p] {
            if payload.get("id").is_none() && candidate["id"].is_string() {
                payload["id"] = candidate["id"].clone();
            }
        }
        if result["deleted"] == true || result["room"]["deleted"] == true {
            payload["deleted"] = json!(true);
        }
        if let Some(bot) = result["bot"]["name"]
            .as_str()
            .or(result["section"]["bot"].as_str())
            .or(p["bot"].as_str())
            .or(p["name"].as_str())
        {
            payload["bot"] = json!(bot);
            payload["name"] = json!(bot);
        }
        if result["connector"]["id"].is_string() {
            payload["connector"] = result["connector"]["id"].clone();
        }
        let event = if method == "hexbot.memory.user.set" {
            "hexbot.memory.user.changed".to_string()
        } else if matches!(
            group,
            "bots"
                | "sections"
                | "rooms"
                | "connectors"
                | "network"
                | "connect"
                | "dreaming"
                | "users"
        ) {
            format!("hexbot.{group}.changed")
        } else {
            return;
        };
        self.events.emit(owner, None, &event, payload.clone());
        // Room failures count only for the room's current bots.
        if group == "rooms"
            && (payload["deleted"] == true || matches!(action, "add_member" | "remove_member"))
        {
            self.events
                .emit(owner, None, "hexbot.bots.changed", json!({}));
        }
        if group == "connectors" {
            self.events
                .emit(owner, None, "hexbot.bots.changed", payload);
        }
    }
}

fn safe_next(value: &str) -> String {
    if value.starts_with('/')
        && !value.starts_with("//")
        && !value.contains('\\')
        && !value.chars().any(char::is_control)
    {
        value.to_owned()
    } else {
        "/".into()
    }
}
fn registered(app: &App) -> Result<services::ConnectConfig> {
    services::ConnectConfig::load(&app.home)?
        .filter(|c| !c.daemon_id.is_empty())
        .ok_or_else(|| Error::new(4231, "Hex Connect is not set up on this daemon"))
}
/// Only the App on this machine asks: cloudflared and local proxies also
/// connect from loopback, but they forward another Host.
async fn daemon_identity(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> Response {
    let address = peer.map(|Extension(ConnectInfo(address))| address);
    if !loopback_request(&headers, address) {
        return StatusCode::FORBIDDEN.into_response();
    }
    match app.install_id() {
        Ok(id) => Json(json!({"install_id": id, "pid": std::process::id()})).into_response(),
        Err(error) => http_error(error),
    }
}

fn loopback_request(headers: &HeaderMap, peer: Option<SocketAddr>) -> bool {
    let local_host = headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| url::Url::parse(&format!("http://{h}")).ok())
        .is_some_and(|u| match u.host() {
            Some(url::Host::Domain(name)) => name == "localhost",
            Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
            Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
            None => false,
        });
    local_host && peer.is_some_and(|address| address.ip().is_loopback())
}

async fn auth_providers(State(app): State<Arc<App>>) -> Json<Value> {
    let mut providers =
        vec![json!({"name":"hexbot","display_name":"Hexbot pairing","supports_password":true})];
    if registered(&app).is_ok() {
        providers
            .push(json!({"name":"connect","display_name":"Hex Connect","supports_password":false}));
    }
    Json(json!({"providers":providers}))
}
fn pkce_cookie(
    app: &App,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    value: &str,
    max_age: u32,
) -> HeaderValue {
    HeaderValue::from_str(&format!(
        "hermes_session_pkce={value}; Path=/; HttpOnly; SameSite=Lax; Max-Age={max_age}{}",
        if secure_request(app, headers, peer) {
            "; Secure"
        } else {
            ""
        }
    ))
    .expect("PKCE cookie")
}
async fn browser_login(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(p): Query<HashMap<String, String>>,
) -> Response {
    let address = peer.as_ref().map(|Extension(ConnectInfo(p))| *p);
    let result = (|| {
        if p.get("provider").map(String::as_str) != Some("connect") {
            return Err(Error::new(4231, "invalid provider"));
        }
        let config = registered(&app)?;
        if !tunnel_host(&headers, &config.tunnel_hostname) {
            let mut target =
                url::Url::parse(&format!("https://{}/auth/login", config.tunnel_hostname))
                    .map_err(|_| Error::new(4231, "invalid tunnel hostname"))?;
            target.query_pairs_mut().extend_pairs(p.iter());
            return Ok(axum::response::Redirect::to(target.as_str()).into_response());
        }
        let next = safe_next(p.get("next").map(String::as_str).unwrap_or("/"));
        // Coming from another site, the browser withholds the Strict session
        // cookie for the whole redirect chain. Start a same-origin navigation
        // before deciding that this browser needs a new pairing.
        if !p.contains_key("resume")
            && headers
                .get("sec-fetch-site")
                .is_some_and(|v| v == "cross-site")
        {
            let query = url::form_urlencoded::Serializer::new(String::new())
                .append_pair("provider", "connect")
                .append_pair("resume", "1")
                .append_pair("next", &next)
                .finish();
            let url = escape_html(&format!("/auth/login?{query}"));
            return Ok(Html(format!(
                r#"<!doctype html><meta http-equiv="refresh" content="0;url={url}"><title>Hexbot</title><a href="{url}">Continue to Hexbot</a>"#,
            )).into_response());
        }
        if page_session(&app, &headers).is_some() {
            return Ok(axum::response::Redirect::to(&next).into_response());
        }
        let client = client_address(&app, peer, &headers);
        let state = format!("{}{}", common::id(), common::id());
        let verifier = format!("{}{}", common::id(), common::id());
        let challenge = URL_SAFE_NO_PAD.encode(Sha256::digest(verifier.as_bytes()));
        let redirect_uri = format!("https://{}/auth/callback", config.tunnel_hostname);
        let mut target = url::Url::parse(&format!("{}/connect/browser", config.api_base))
            .map_err(|_| Error::new(4231, "invalid Hex Connect URL"))?;
        target.query_pairs_mut().extend_pairs([
            ("daemon", config.daemon_id.as_str()),
            ("state", &state),
            ("code_challenge", &challenge),
            ("redirect_uri", &redirect_uri),
        ]);
        let mut logins = app.logins.lock().unwrap_or_else(|e| e.into_inner());
        logins.retain(|_, login| login.expires > common::now());
        if logins.len() >= 4096
            || logins
                .values()
                .filter(|login| login.client == client)
                .count()
                >= 8
        {
            return Err(Error::new(4232, "too many attempts"));
        }
        logins.insert(
            state.clone(),
            BrowserLogin {
                client,
                verifier: verifier.clone(),
                next,
                expires: common::now() + 600.,
                redirect_uri,
            },
        );
        let mut response = axum::response::Redirect::to(target.as_str()).into_response();
        response.headers_mut().insert(
            "set-cookie",
            pkce_cookie(&app, &headers, address, &format!("{state}.{verifier}"), 600),
        );
        response
            .headers_mut()
            .insert("cache-control", HeaderValue::from_static("no-store"));
        Ok(response)
    })();
    result.unwrap_or_else(http_error)
}
fn take_browser_login(app: &App, headers: &HeaderMap, state: &str) -> Result<BrowserLogin> {
    let invalid = || Error::new(4231, "Sign-in expired or invalid. Try again.");
    let cookie = cookie_value(headers, "hermes_session_pkce").ok_or_else(invalid)?;
    let (cookie_state, verifier) = cookie.split_once('.').ok_or_else(invalid)?;
    if cookie_state != state {
        return Err(invalid());
    }
    let mut logins = app.logins.lock().unwrap_or_else(|e| e.into_inner());
    let login = logins.get(state).ok_or_else(invalid)?;
    if login.expires <= common::now() || login.verifier != verifier {
        return Err(invalid());
    }
    Ok(logins.remove(state).expect("checked login"))
}
/// Where Google sends the browser after a sign-in for one of its
/// connectors (`accounts.rs`), and an MCP server's sign-in service after one
/// for that server (`mcp_oauth.rs`). Only a browser on this computer gets
/// here, as both return to the loopback address; the state names the sign-in.
async fn sign_in_return(
    State(app): State<Arc<App>>,
    uri: axum::http::Uri,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    axum::extract::RawQuery(query): axum::extract::RawQuery,
) -> Response {
    if peer.is_some_and(|Extension(ConnectInfo(p))| !p.ip().is_loopback()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let query = query.unwrap_or_default();
    let (ok, page) = if uri.path() == "/oauth/mcp" {
        crate::mcp_oauth::callback(&app.home, &query).await
    } else {
        crate::accounts::callback(&app.home, &query).await
    };
    let mut response = axum::response::Html(page).into_response();
    if !ok {
        *response.status_mut() = StatusCode::BAD_REQUEST;
    }
    response.headers_mut().insert(
        axum::http::header::CACHE_CONTROL,
        HeaderValue::from_static("no-store"),
    );
    response
}
async fn browser_callback(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(p): Query<HashMap<String, String>>,
) -> Response {
    let address = peer.map(|Extension(ConnectInfo(p))| p);
    let result = async {
        let login = take_browser_login(
            &app,
            &headers,
            p.get("state").map(String::as_str).unwrap_or(""),
        )?;
        let code = p
            .get("code")
            .filter(|s| !s.is_empty())
            .ok_or_else(|| Error::new(4231, "Missing sign-in code"))?;
        let config = registered(&app)?;
        if login.redirect_uri != format!("https://{}/auth/callback", config.tunnel_hostname) {
            return Err(Error::new(
                4231,
                "Hex Connect registration changed. Sign in again.",
            ));
        }
        let grant = services::exchange_browser_grant(
            &app.home,
            &config,
            code,
            &login.verifier,
            &login.redirect_uri,
        )
        .await?;
        let device = services::redeem_grant(&app.home, &grant, "", "connect", None).await?;
        let mut response = axum::response::Redirect::to(&login.next).into_response();
        response.headers_mut().insert(
            "set-cookie",
            session_cookie(
                &app,
                &headers,
                address,
                common::required(&device, "device_token")?,
            ),
        );
        Ok(response)
    }
    .await;
    let mut response = result.unwrap_or_else(http_error);
    response
        .headers_mut()
        .append("set-cookie", pkce_cookie(&app, &headers, address, "", 0));
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}
fn escape_html(value: &str) -> String {
    value
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&#39;")
}
async fn login_page(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Query(p): Query<HashMap<String, String>>,
) -> Response {
    let next = safe_next(p.get("next").map(String::as_str).unwrap_or("/"));
    // A one-time sign-in link (`hexbot serve` prints one) carries an ordinary pairing
    // code. Redeeming it here sets the same cookie the form would; the page is the
    // only place a credential ever goes, and only after the code is spent.
    let mut notice = "";
    // A browser that is already signed in keeps its session: a link cannot swap it
    // for a device someone else minted, and the code stays unused.
    let signed_in = || page_session(&app, &headers).is_some();
    // Only a navigation the user started spends a code. A terminal link sends no
    // Sec-Fetch-Site or `none`; a page from another site cannot sign this browser
    // in by linking here.
    let own_navigation = || {
        headers
            .get("sec-fetch-site")
            .is_none_or(|site| matches!(site.to_str(), Ok("none") | Ok("same-origin")))
    };
    if p.contains_key("code") && signed_in() {
        let mut response = axum::response::Redirect::to(&next).into_response();
        response
            .headers_mut()
            .insert("cache-control", HeaderValue::from_static("no-store"));
        return response;
    }
    if p.contains_key("code") && !own_navigation() {
        notice = "<p class=\"form-error\" role=\"alert\">Sign-in links work only when opened directly. Enter the pairing code instead.</p>";
    } else if let Some(code) = p.get("code") {
        let address = peer.as_ref().map(|Extension(ConnectInfo(p))| *p);
        let local = address.is_some_and(|a| a.ip().is_loopback())
            && !headers.contains_key("cf-connecting-ip");
        let client = client_address(&app, peer, &headers);
        let name = if local {
            "Browser on this computer"
        } else {
            "Browser"
        };
        match auth::redeem_code_from(&app.home, code, name, "browser", &client, None) {
            Ok(device) => {
                let mut response = axum::response::Redirect::to(&next).into_response();
                if let Some(token) = device["device_token"].as_str() {
                    response
                        .headers_mut()
                        .insert("set-cookie", session_cookie(&app, &headers, address, token));
                }
                response
                    .headers_mut()
                    .insert("cache-control", HeaderValue::from_static("no-store"));
                return response;
            }
            Err(error) if error.code == 4232 => {
                notice = "<p class=\"form-error\" role=\"alert\">Too many attempts. Wait a minute and try again.</p>";
            }
            Err(_) => {
                notice = "<p class=\"form-error\" role=\"alert\">That sign-in link has been used or has expired. Enter a new pairing code.</p>";
            }
        }
    }
    let query = url::form_urlencoded::Serializer::new(String::new())
        .append_pair("provider", "connect")
        .append_pair("next", &next)
        .finish();
    let connect = if registered(&app).is_ok() {
        format!(
            "<a class=\"provider-btn\" href=\"/auth/login?{}\">Sign in with Hex Connect</a><div class=\"or\">or</div>",
            escape_html(&query)
        )
    } else {
        String::new()
    };
    let mut response = Html(
        LOGIN_PAGE
            .replace("<!--NOTICE-->", notice)
            .replace("<!--CONNECT-->", &connect)
            .replace("<!--NEXT-->", &escape_html(&next)),
    )
    .into_response();
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}

fn cookie_value(headers: &HeaderMap, name: &str) -> Option<String> {
    headers
        .get("cookie")?
        .to_str()
        .ok()?
        .split(';')
        .find_map(|part| {
            let (key, value) = part.trim().split_once('=')?;
            (key == name).then(|| value.to_owned())
        })
}
/// Browsers scope cookies by host, not port, so the plain cookie carries the daemon's
/// port: two daemons on one machine (pnpm dev worktrees) must not sign each other out.
fn cookie_name(app: &App) -> String {
    format!("hermes_session_at_{}", app.address.port())
}
fn cookie(app: &App, headers: &HeaderMap) -> Option<String> {
    [
        "__Host-hermes_session_at".to_owned(),
        "__Secure-hermes_session_at".to_owned(),
        cookie_name(app),
        "hermes_session_at".to_owned(),
    ]
    .iter()
    .find_map(|name| cookie_value(headers, name))
}
fn secure_request(app: &App, headers: &HeaderMap, peer: Option<SocketAddr>) -> bool {
    let public_https = common::read_config(&app.home)
        .ok()
        .and_then(|c| c["dashboard"]["public_url"].as_str().map(str::to_owned))
        .and_then(|u| url::Url::parse(&u).ok())
        .is_some_and(|u| {
            u.scheme() == "https"
                && headers.get("host").and_then(|h| h.to_str().ok())
                    == Some(&u[url::Position::BeforeHost..url::Position::AfterPort])
        });
    public_https
        || (peer.is_some_and(|p| p.ip().is_loopback())
            && services::ConnectConfig::load(&app.home)
                .ok()
                .flatten()
                .is_some_and(|c| {
                    !c.tunnel_hostname.is_empty() && tunnel_host(headers, &c.tunnel_hostname)
                }))
}
fn session_cookie(
    app: &App,
    headers: &HeaderMap,
    peer: Option<SocketAddr>,
    token: &str,
) -> HeaderValue {
    let secure = secure_request(app, headers, peer);
    let name = if secure {
        "__Host-hermes_session_at".to_owned()
    } else {
        cookie_name(app)
    };
    HeaderValue::from_str(&format!(
        "{name}={token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=315360000{}",
        if secure { "; Secure" } else { "" }
    ))
    .expect("device cookie")
}
fn bearer(app: &App, headers: &HeaderMap) -> Option<String> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_owned)
        .or_else(|| cookie(app, headers))
}
fn proof_key(
    app: &App,
    headers: &HeaderMap,
    method: &str,
    path: &str,
    token: Option<&str>,
    expected: Option<&str>,
) -> Result<Option<String>> {
    let mut values = headers.get_all("dpop").iter();
    let Some(value) = values.next() else {
        return if expected.is_some() {
            Err(Error::new(dpop::REQUIRED, "device proof required"))
        } else {
            Ok(None)
        };
    };
    if values.next().is_some() {
        return Err(dpop::invalid());
    }
    let proof = value.to_str().map_err(|_| dpop::invalid())?;
    let host = headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .ok_or_else(dpop::invalid)?;
    app.proofs
        .verify(
            proof,
            &dpop::ProofRequest {
                method,
                host,
                path,
                token,
                expected_key: expected,
            },
        )
        .map(Some)
}
fn request_device(
    app: &App,
    headers: &HeaderMap,
    method: &str,
    path: &str,
    token: &str,
) -> Result<Option<Value>> {
    let conn = db::open(&app.home)?;
    let Some(mut device) = auth::lookup_token_with(&conn, token)? else {
        return Ok(None);
    };
    if let Some(jkt) = device["jkt"].as_str() {
        proof_key(app, headers, method, path, Some(token), Some(jkt))?;
    }
    auth::touch_device(&conn, &mut device)?;
    Ok(Some(device))
}
fn page_session(app: &App, headers: &HeaderMap) -> Option<Value> {
    let token = cookie(app, headers)?;
    let conn = db::open(&app.home).ok()?;
    let mut device = auth::lookup_token_with(&conn, &token).ok()??;
    if !device["jkt"].is_null() {
        return None;
    }
    auth::touch_device(&conn, &mut device).ok()?;
    Some(device)
}
fn valid_origin(app: &App, headers: &HeaderMap) -> bool {
    let Some(origin) = headers.get("origin") else {
        return true;
    };
    let Ok(origin) = origin.to_str() else {
        return false;
    };
    if origin == "hexbot-app://app" {
        return true;
    }
    let Ok(url) = url::Url::parse(origin) else {
        return false;
    };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    if std::env::var("HEXBOT_WEB_DEV_URL").ok().as_deref() == Some(origin) {
        return true;
    }
    let authority = &url[url::Position::BeforeHost..url::Position::AfterPort];
    let own = authority == app.address.to_string()
        || (app.address.ip().is_loopback()
            && authority == format!("localhost:{}", app.address.port()));
    let configured = common::read_config(&app.home)
        .ok()
        .and_then(|c| c["dashboard"]["public_url"].as_str().map(str::to_owned));
    let tunnel = services::ConnectConfig::load(&app.home)
        .ok()
        .flatten()
        .map(|c| format!("https://{}", c.tunnel_hostname));
    let same_daemon = url.port_or_known_default() == Some(app.address.port())
        && headers.get("host").and_then(|h| h.to_str().ok()) == Some(authority);
    own || same_daemon || configured.as_deref() == Some(origin) || tunnel.as_deref() == Some(origin)
}

async fn origin_guard(
    State(app): State<Arc<App>>,
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    // Identity is public and never consumes credentials. A dev desktop renderer
    // and a daemon-served browser bundle may both check a different daemon.
    if request.uri().path() == "/api/connect/identity"
        && matches!(
            *request.method(),
            axum::http::Method::GET | axum::http::Method::OPTIONS
        )
    {
        let mut response = if request.method() == axum::http::Method::OPTIONS {
            StatusCode::NO_CONTENT.into_response()
        } else {
            next.run(request).await
        };
        response
            .headers_mut()
            .insert("access-control-allow-origin", HeaderValue::from_static("*"));
        response.headers_mut().insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, OPTIONS"),
        );
        return response;
    }
    // Sandboxed VM pages have an opaque origin. Only their own capability
    // URLs can be used from that origin, never the daemon API.
    if request.uri().path().starts_with("/hexbot/apps/")
        && request.headers().get("origin").is_some_and(|v| v == "null")
    {
        return crate::vm_apps::opaque_request(request, next).await;
    }
    if !valid_origin(&app, request.headers()) {
        return StatusCode::FORBIDDEN.into_response();
    }
    let origin = request.headers().get("origin").cloned();
    let options = request.method() == axum::http::Method::OPTIONS;
    let mut response = if options {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    if let Some(origin) = origin {
        response
            .headers_mut()
            .insert("access-control-allow-origin", origin);
        response
            .headers_mut()
            .append("vary", HeaderValue::from_static("Origin"));
        response.headers_mut().insert(
            "access-control-allow-headers",
            HeaderValue::from_static("Content-Type, Authorization, DPoP, Range"),
        );
        response.headers_mut().insert(
            "access-control-expose-headers",
            HeaderValue::from_static("WWW-Authenticate, Retry-After"),
        );
        response.headers_mut().insert(
            "access-control-allow-methods",
            HeaderValue::from_static("GET, HEAD, POST, OPTIONS"),
        );
        response.headers_mut().insert(
            "access-control-allow-credentials",
            HeaderValue::from_static("true"),
        );
    }
    response
}
fn http_error(error: Error) -> Response {
    if let Some(code) = dpop::error_code(error.code) {
        let busy = error.code == dpop::CACHE_FULL;
        let status = if busy {
            StatusCode::SERVICE_UNAVAILABLE
        } else {
            StatusCode::UNAUTHORIZED
        };
        let mut body = json!({"error":"invalid_dpop_proof","code":code,"message":error.message});
        if let Some(data) = error.data {
            body.as_object_mut()
                .unwrap()
                .extend(data.as_object().unwrap().clone());
        }
        let mut response = (status, Json(body)).into_response();
        response.headers_mut().insert(
            "www-authenticate",
            HeaderValue::from_static("DPoP error=\"invalid_dpop_proof\""),
        );
        response
            .headers_mut()
            .insert("cache-control", HeaderValue::from_static("no-store"));
        if busy {
            response
                .headers_mut()
                .insert("retry-after", HeaderValue::from_static("1"));
        }
        return response;
    }
    let status = match error.code {
        4301 | 4302 => StatusCode::FORBIDDEN,
        4231 => StatusCode::UNAUTHORIZED,
        4232 => StatusCode::TOO_MANY_REQUESTS,
        4200..=4299 => StatusCode::BAD_REQUEST,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    (
        status,
        Json(json!({"error":error.message,"code":error.code})),
    )
        .into_response()
}
async fn login(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(p): Json<Value>,
) -> Response {
    let address = peer.as_ref().map(|Extension(ConnectInfo(p))| *p);
    let client = client_address(&app, peer, &headers);
    let result = async {
        if p["provider"].as_str().unwrap_or("hexbot") != "hexbot" {
            return Err(Error::new(4231, "invalid provider"));
        }
        let password = common::required(&p, "password")?;
        let name = p["username"]
            .as_str()
            .unwrap_or("Unnamed device")
            .trim()
            .chars()
            .take(80)
            .collect::<String>();
        if password.starts_with("cg_") {
            auth::check_attempt(&app.home, &client)?;
        }
        let jkt = proof_key(
            &app,
            &headers,
            "POST",
            "/auth/password-login",
            password.starts_with("cg_").then_some(password),
            None,
        )?;
        if let Some(grant) = password.strip_prefix("cg_") {
            services::redeem_grant(&app.home, grant, &name, "connect", jkt.as_deref()).await
        } else {
            auth::redeem_code_at(
                &app.home,
                password,
                &name,
                "browser",
                &client,
                jkt.as_deref(),
                headers.get("host").and_then(|h| h.to_str().ok()),
            )
        }
    }
    .await;
    match result {
        Ok(device) => {
            let mut body = json!({"ok":true,"daemon_name":device["daemon_name"],"next":safe_next(p["next"].as_str().unwrap_or("/"))});
            // Only proof-capable clients receive a token in the response body.
            if headers.contains_key("dpop") {
                body["device_token"] = device["device_token"].clone();
                body["device_id"] = device["device_id"].clone();
            }
            let mut response = Json(body).into_response();
            response
                .headers_mut()
                .insert("cache-control", HeaderValue::from_static("no-store"));
            if let Some(token) = device["device_token"].as_str() {
                response
                    .headers_mut()
                    .insert("set-cookie", session_cookie(&app, &headers, address, token));
            }
            response
        }
        Err(e) => http_error(e),
    }
}
// A public probe can check this pairing's current opt-in without sending its
// device id or credentials. A daemon restart invalidates the opaque handle.
fn lan_check(app: &App, target: &str) -> String {
    URL_SAFE_NO_PAD.encode(Sha256::digest(format!("{}:{target}", app.events.epoch())))
}

/// Host is lower-case, without a trailing DNS dot or the default HTTP(S) port.
/// Forwarded headers are deliberately ignored.
async fn connect_identity(
    State(app): State<Arc<App>>,
    headers: HeaderMap,
    Query(query): Query<HashMap<String, String>>,
) -> Response {
    let Some(nonce) = query.get("nonce").filter(|nonce| {
        (22..=86).contains(&nonce.len())
            && URL_SAFE_NO_PAD
                .decode(nonce)
                .is_ok_and(|bytes| (16..=64).contains(&bytes.len()))
    }) else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let Some(host) = headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .and_then(|h| h.parse::<axum::http::uri::Authority>().ok())
    else {
        return StatusCode::BAD_REQUEST.into_response();
    };
    let mut normalized = host.host().trim_end_matches('.').to_ascii_lowercase();
    if let Some(port) = host.port_u16().filter(|p| !matches!(p, 80 | 443)) {
        normalized.push_str(&format!(":{port}"));
    }
    if let Some(route) = query.get("route") {
        let mut scope = app.events.epoch().to_owned();
        if route != "1" {
            let allowed = route.len() == 43
                && common::read_config_cached(&app.home).is_ok_and(|c| {
                    c["computers"].as_object().is_some_and(|entries| {
                        entries.iter().any(|(target, settings)| {
                            settings["direct_lan"] == true && lan_check(&app, target) == *route
                        })
                    })
                });
            if !allowed {
                return StatusCode::FORBIDDEN.into_response();
            }
            // A plain identity proof cannot be substituted for a consent proof.
            scope.push('.');
            scope.push_str(route);
        }
        let proof = services::signed_identity(&app.route_key, &scope, &normalized, nonce);
        return ([("cache-control", "no-store")], Json(proof)).into_response();
    }
    match services::identity_response(&app.home, &normalized, nonce).await {
        Ok(Some(value)) => ([("cache-control", "no-store")], Json(value)).into_response(),
        Ok(None) => StatusCode::NOT_FOUND.into_response(),
        Err(_) => (
            StatusCode::SERVICE_UNAVAILABLE,
            Json(json!({"error":"Daemon identity is unavailable", "code":"identity_unavailable"})),
        )
            .into_response(),
    }
}

fn tunnel_host(headers: &HeaderMap, hostname: &str) -> bool {
    headers
        .get("host")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|host| {
            host.eq_ignore_ascii_case(hostname)
                || host.eq_ignore_ascii_case(&format!("{hostname}:443"))
        })
}
fn client_address(
    app: &App,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: &HeaderMap,
) -> String {
    let Some(Extension(ConnectInfo(address))) = peer else {
        return "unknown".into();
    };
    let mut ip = address.ip();
    // Trust Cloudflare's overwritten header only at the tunnel's local origin.
    if ip.is_loopback()
        && services::ConnectConfig::load(&app.home)
            .ok()
            .flatten()
            .is_some_and(|config| {
                !config.tunnel_hostname.is_empty() && tunnel_host(headers, &config.tunnel_hostname)
            })
        && let Some(forwarded) = headers
            .get("cf-connecting-ip")
            .and_then(|h| h.to_str().ok())
            .and_then(|h| h.parse().ok())
    {
        ip = forwarded;
    }
    match ip {
        std::net::IpAddr::V4(ip) => ip.to_string(),
        std::net::IpAddr::V6(ip) => match ip.to_ipv4_mapped() {
            Some(ip) => ip.to_string(),
            None => {
                let bits = u128::from(ip) & (u128::MAX << 64);
                format!("{}/64", std::net::Ipv6Addr::from(bits))
            }
        },
    }
}
async fn pair(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
    Json(p): Json<Value>,
) -> Response {
    match common::required(&p, "code").and_then(|code| {
        let jkt = proof_key(&app, &headers, "POST", "/hexbot/pair", None, None)?;
        auth::redeem_code_at(
            &app.home,
            code,
            p["device_name"].as_str().unwrap_or("Unnamed device"),
            // Only the daemon may create a local client. Those fold into
            // the host in Devices and cannot be revoked from the list.
            p["platform"]
                .as_str()
                .filter(|p| *p != "local")
                .unwrap_or("browser"),
            &client_address(&app, peer, &headers),
            jkt.as_deref(),
            headers.get("host").and_then(|h| h.to_str().ok()),
        )
    }) {
        Ok(value) => Json(value).into_response(),
        Err(e) => http_error(e),
    }
}
async fn session(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    headers: HeaderMap,
) -> Response {
    let address = peer.map(|Extension(ConnectInfo(p))| p);
    let token = bearer(&app, &headers).unwrap_or_default();
    match request_device(&app, &headers, "POST", "/hexbot/session", &token) {
        Ok(Some(_)) => (),
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(error) => return http_error(error),
    }
    let mut response = Json(json!({"ok":true})).into_response();
    response.headers_mut().insert(
        "set-cookie",
        session_cookie(&app, &headers, address, &token),
    );
    response
}
fn overlay_ip(ip: std::net::Ipv4Addr) -> bool {
    matches!(ip.octets(), [100, 64..=127, _, _])
}

// These are addresses of this listener, never a scan of the client's network.
// Session-only proof keys work on a private LAN without a Connect registration.
fn route_hints(app: &App, device: &Value) -> Option<Value> {
    use ring::signature::KeyPair;
    if !device["jkt"].is_string() || device["platform"] == "local" {
        return None;
    }
    let mut origins = vec![];
    if !app.address.ip().is_loopback() {
        for ip in app
            .addresses()
            .iter()
            .filter_map(|ip| ip.parse::<std::net::Ipv4Addr>().ok())
        {
            if (ip.is_private() || overlay_ip(ip))
                && (app.address.ip().is_unspecified() || app.address.ip() == ip)
            {
                origins.push(format!("http://{ip}:{}", app.address.port()));
            }
        }
    }
    origins.truncate(8);
    if let Ok(Some(config)) = services::ConnectConfig::load(&app.home) {
        let host = config.tunnel_hostname;
        if !host.is_empty()
            && host
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".-".contains(&b))
        {
            origins.push(format!("https://{host}"));
        }
    }
    if origins.is_empty() {
        return None;
    }
    let target = crate::machines::device_computer(device["id"].as_str()?);
    let lan = common::read_config_cached(&app.home)
        .ok()
        .is_some_and(|c| c["computers"][&target]["direct_lan"] == true);
    Some(
        json!({"id":app.events.epoch(),"identity_key":URL_SAFE_NO_PAD.encode(app.route_key.public_key().as_ref()),
        "origins":origins,"direct_lan":lan,"lan_check":lan.then(|| lan_check(app,&target))}),
    )
}

async fn ticket(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    let token = bearer(&app, &headers).unwrap_or_default();
    let device = match request_device(&app, &headers, "POST", "/api/auth/ws-ticket", &token) {
        Ok(Some(device)) => device,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(error) => return http_error(error),
    };
    let ticket = format!("{}{}", common::id(), common::id());
    let mut tickets = app.tickets.lock().unwrap_or_else(|e| e.into_inner());
    tickets.retain(|_, (_, deadline)| *deadline > common::now());
    if tickets.len() >= 4096 {
        return StatusCode::TOO_MANY_REQUESTS.into_response();
    }
    tickets.insert(ticket.clone(), (token, common::now() + 30.));
    drop(tickets);
    let mut response = json!({"ticket":ticket});
    if let Some(hints) = route_hints(&app, &device) {
        response["routes"] = hints;
    }
    Json(response).into_response()
}
async fn index(State(app): State<Arc<App>>, headers: HeaderMap) -> Response {
    // The page never carries a credential, whatever the bind address: any local process
    // can fetch it. A browser signs in at /login with a pairing code or the one-time
    // link `hexbot serve` prints; the app reads its private token file.
    if headers
        .get("accept")
        .and_then(|h| h.to_str().ok())
        .is_some_and(|h| h.contains("text/html"))
        && page_session(&app, &headers).is_none()
    {
        return axum::response::Redirect::to("/login").into_response();
    }
    let mut body = app
        .web_dist
        .as_ref()
        .and_then(|p| std::fs::read_to_string(p.join("index.html")).ok())
        .unwrap_or_else(|| {
            "<!doctype html><html><head><title>Hexbot</title></head><body>Hexbot daemon is running. Build apps/web to serve the browser app.</body></html>"
                .into()
        });
    // Kept for older clients: the web bundle reads it only as a "served by
    // a daemon" marker, and the daemon always requires sign-in.
    body = body.replacen(
        "</head>",
        "<script>window.__HERMES_AUTH_REQUIRED__=true;</script></head>",
        1,
    );
    let mut response = Html(body).into_response();
    response
        .headers_mut()
        .insert("cache-control", HeaderValue::from_static("no-store"));
    response
}
async fn spa(State(app): State<Arc<App>>, headers: HeaderMap, uri: axum::http::Uri) -> Response {
    if uri.path().starts_with("/api/")
        || uri
            .path()
            .rsplit('/')
            .next()
            .is_some_and(|name| name.contains('.'))
    {
        return StatusCode::NOT_FOUND.into_response();
    }
    index(State(app), headers).await
}
async fn upgrade(
    State(app): State<Arc<App>>,
    peer: Option<Extension<ConnectInfo<SocketAddr>>>,
    Query(p): Query<HashMap<String, String>>,
    headers: HeaderMap,
    ws: WebSocketUpgrade,
) -> Response {
    let address = peer.as_ref().map(|Extension(ConnectInfo(p))| *p);
    // Long-lived credentials in URLs are a local compatibility path only.
    // A loopback proxy with a remote Host does not make a remote client local.
    if p.contains_key("token")
        && !loopback_request(
            &headers,
            peer.map(|Extension(ConnectInfo(address))| address),
        )
    {
        return StatusCode::FORBIDDEN.into_response();
    }
    let token = if let Some(ticket) = p.get("ticket") {
        app.tickets
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(ticket)
            .filter(|(_, expiry)| *expiry > common::now())
            .map(|(token, _)| token)
    } else {
        p.get("token").cloned().or_else(|| bearer(&app, &headers))
    };
    let Some(token) = token else {
        return StatusCode::UNAUTHORIZED.into_response();
    };
    let verified = if p.contains_key("ticket") {
        // The single-use ticket was minted only after the device proof succeeded.
        auth::verify_token(&app.home, &token)
    } else {
        request_device(&app, &headers, "GET", "/api/ws", &token)
    };
    let device = match verified {
        Ok(Some(device)) => device,
        Ok(None) => return StatusCode::UNAUTHORIZED.into_response(),
        Err(error) => return http_error(error),
    };
    let owner = device["owner_id"].as_str().unwrap_or("").to_owned();
    let id = device["id"].as_str().unwrap_or("").to_owned();
    let is_app = headers
        .get("origin")
        .is_some_and(|origin| origin == "hexbot-app://app");
    let route = connection_route(&app, &headers, address);
    let link = link::Link::from_query(&p);
    ws.max_message_size(WS_MESSAGE_LIMIT)
        .max_frame_size(WS_MESSAGE_LIMIT)
        // Every frame goes to the socket at once, so a slow link is felt
        // here, where waiting text can still join into fewer frames.
        .write_buffer_size(0)
        .on_upgrade(move |socket| connection(app, socket, owner, id, token, is_app, link, route))
}
#[derive(Debug)]
enum ComputerFrameAction {
    Send(Option<Arc<tokio::sync::Notify>>),
    Drop,
    /// Transient database error while verifying the device token: fail/drop
    /// this frame without closing the socket with `4401` (which signs out the client).
    DropError,
    CloseRevoked,
}
fn check_computer_frame(
    app: &App,
    token: &str,
    device_id: &str,
    connection_id: u64,
    frame: &Value,
) -> ComputerFrameAction {
    // Use the read-only token lookup (never updating `last_seen_at`) and
    // reserve `4401` strictly for `Ok(None)` so a transient SQLite error never
    // signs out a valid paired device.
    match auth::lookup_token_with(
        &app.auth_connection
            .lock()
            .unwrap_or_else(|e| e.into_inner()),
        token,
    ) {
        Ok(Some(_)) => {}
        Ok(None) => return ComputerFrameAction::CloseRevoked,
        Err(_) => return ComputerFrameAction::DropError,
    }
    if frame["params"]["type"] == "hexbot.computers.request"
        && matches!(
            frame["params"]["payload"]["kind"].as_str(),
            Some("terminal" | "desktop" | "mac" | "phone")
        )
    {
        let request_id = frame["params"]["payload"]["request_id"]
            .as_str()
            .unwrap_or("");
        if request_id.is_empty() {
            return ComputerFrameAction::Drop;
        }
        return match crate::machines::request_cancel_signal(
            &app.home,
            device_id,
            connection_id,
            request_id,
        ) {
            Some(notify) => ComputerFrameAction::Send(Some(notify)),
            None => ComputerFrameAction::Drop,
        };
    }
    ComputerFrameAction::Send(None)
}
/// Returns `true` ONLY when a read-only token lookup succeeds and finds no
/// active device/user (`Ok(None)`), reserving WebSocket close code `4401`
/// strictly for confirmed revocation (never transient SQLite or `last_seen_at`
/// update errors). Best-effort updates `last_seen_at` when the token is active.
fn is_token_revoked_periodic(app: &App, token: &str) -> bool {
    let conn = app
        .auth_connection
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    match auth::lookup_token_with(&conn, token) {
        Ok(Some(mut device)) => {
            let _ = auth::touch_device(&conn, &mut device);
            false
        }
        Ok(None) => true,
        Err(_) => false,
    }
}
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SendOutcome {
    Sent,
    /// The request was cancelled before `start_send` buffered any bytes into
    /// Tungstenite, so the frame can be dropped without closing a healthy socket.
    DroppedBeforeBuffer,
    /// The socket failed, the device was revoked, or cancellation arrived after
    /// Tungstenite may have buffered frame bytes: drop the socket immediately
    /// without calling `send(Close)`.
    AbortConnection,
}
#[cfg(test)]
fn send_before_critical_hooks() -> &'static Mutex<HashMap<PathBuf, std::sync::mpsc::Sender<()>>> {
    static HOOKS: std::sync::OnceLock<Mutex<HashMap<PathBuf, std::sync::mpsc::Sender<()>>>> =
        std::sync::OnceLock::new();
    HOOKS.get_or_init(Default::default)
}
#[cfg(test)]
fn arm_send_before_critical(home: &std::path::Path) -> std::sync::mpsc::Receiver<()> {
    let (tx, rx) = std::sync::mpsc::channel();
    send_before_critical_hooks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(home.to_owned(), tx);
    rx
}
#[cfg(test)]
fn signal_send_before_critical(home: &std::path::Path) {
    let tx = send_before_critical_hooks()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(home);
    if let Some(tx) = tx {
        let _ = tx.send(());
    }
}
/// Sends one WebSocket frame while racing against device revocation,
/// per-request cancellation (Stop, grant removal, approval-mode change, or
/// timeout), and direct Stop intent (`computers::notify_stop`). Each
/// non-blocking `poll_ready` / `start_send` / `poll_flush` step runs under
/// `computers::dispatch_critical(home)` right after re-checking revocation and
/// `still_live()`, eliminating any race window between checking cancellation
/// and writing/flushing frame bytes onto the socket.
async fn send_or_abort_on_cancel<S, M, E, F>(
    home: &std::path::Path,
    sink: &mut S,
    message: M,
    revoked_rx: &mut tokio::sync::oneshot::Receiver<()>,
    cancel_notify: Option<Arc<tokio::sync::Notify>>,
    still_live: F,
) -> SendOutcome
where
    S: futures_util::Sink<M, Error = E> + Unpin,
    F: Fn() -> bool,
{
    use std::future::Future;
    use std::pin::Pin;
    use std::task::Poll;

    let tracked = cancel_notify.is_some();
    let mut pending = Some(message);
    let mut cancel_fut = cancel_notify.as_ref().map(|n| Box::pin(n.notified()));
    let stop_notify = crate::computers::stop_notify(home);
    let mut stop_fut = Box::pin(stop_notify.notified());

    futures_util::future::poll_fn(|cx| {
        // 1. Register wakers before acquiring `dispatch_critical` so any
        //    revocation, cancellation, or Stop intent published right after we
        //    release the critical section wakes this task immediately.
        if Pin::new(&mut *revoked_rx).poll(cx).is_ready() {
            return Poll::Ready(SendOutcome::AbortConnection);
        }
        if let Some(fut) = cancel_fut.as_mut()
            && fut.as_mut().poll(cx).is_ready()
        {
            return Poll::Ready(if pending.is_some() {
                SendOutcome::DroppedBeforeBuffer
            } else {
                SendOutcome::AbortConnection
            });
        }
        if stop_fut.as_mut().poll(cx).is_ready() {
            // Re-arm for subsequent Stop signals (e.g. if an unrelated
            // conversation stopped) and fall through to `still_live()` under
            // `dispatch_critical`.
            stop_fut = Box::pin(stop_notify.notified());
            let _ = stop_fut.as_mut().poll(cx);
        }

        // 2. Serialize the final revocation/liveness/Stop check atomically
        //    with each non-blocking `poll_ready` / `start_send` / `poll_flush`.
        #[cfg(test)]
        signal_send_before_critical(home);
        let _crit = crate::computers::dispatch_critical(home);
        if !matches!(
            revoked_rx.try_recv(),
            Err(tokio::sync::oneshot::error::TryRecvError::Empty)
        ) {
            return Poll::Ready(SendOutcome::AbortConnection);
        }
        if tracked && !still_live() {
            return Poll::Ready(if pending.is_some() {
                SendOutcome::DroppedBeforeBuffer
            } else {
                SendOutcome::AbortConnection
            });
        }
        if pending.is_some() {
            match Pin::new(&mut *sink).poll_ready(cx) {
                Poll::Pending => return Poll::Pending,
                Poll::Ready(Err(_)) => return Poll::Ready(SendOutcome::AbortConnection),
                Poll::Ready(Ok(())) => {
                    let msg = pending.take().unwrap();
                    if Pin::new(&mut *sink).start_send(msg).is_err() {
                        return Poll::Ready(SendOutcome::AbortConnection);
                    }
                }
            }
        }
        match Pin::new(&mut *sink).poll_flush(cx) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Ok(())) => Poll::Ready(SendOutcome::Sent),
            Poll::Ready(Err(_)) => Poll::Ready(SendOutcome::AbortConnection),
        }
    })
    .await
}
/// How often the daemon pings a connection, and how long one may stay
/// silent before it is taken for dead. Apps answer pings without being asked.
const PING_EVERY: Duration = Duration::from_secs(20);
const SILENT_FOR: Duration = Duration::from_secs(75);
/// A close frame is a courtesy: a socket that cannot take it is dropped.
async fn close<S>(sink: &mut S, code: u16, reason: &'static str)
where
    S: futures_util::Sink<Message> + Unpin,
{
    use futures_util::SinkExt;
    let frame = Message::Close(Some(CloseFrame {
        code,
        reason: reason.into(),
    }));
    let _ = tokio::time::timeout(Duration::from_secs(2), sink.send(frame)).await;
}
fn connection_route(app: &App, headers: &HeaderMap, peer: Option<SocketAddr>) -> &'static str {
    if loopback_request(headers, peer) {
        return "Local";
    }
    if peer.is_some_and(|p| p.ip().is_loopback())
        && services::ConnectConfig::load(&app.home)
            .ok()
            .flatten()
            .is_some_and(|config| {
                !config.tunnel_hostname.is_empty() && tunnel_host(headers, &config.tunnel_hostname)
            })
    {
        return "Hex Connect";
    }
    match peer.map(|p| p.ip().to_canonical()) {
        Some(std::net::IpAddr::V4(ip)) if overlay_ip(ip) => "Tailscale",
        Some(std::net::IpAddr::V4(ip)) if ip.is_private() || ip.is_link_local() => "LAN",
        Some(std::net::IpAddr::V6(ip)) if ip.is_unique_local() || ip.is_unicast_link_local() => {
            "LAN"
        }
        _ => "Direct",
    }
}

#[allow(clippy::too_many_arguments)]
async fn connection(
    app: Arc<App>,
    socket: WebSocket,
    owner: String,
    device_id: String,
    token: String,
    is_app: bool,
    link: link::Link,
    route: &'static str,
) {
    use futures_util::StreamExt;
    let _counted = crate::diagnostics::get().socket();
    let _phone = crate::dreaming::heartbeat::PhoneApp::open(&app.home, &owner, &device_id);
    let (mut events, started) = app.events.subscribe_at();
    let mut stop = app.stop.subscribe();
    if *stop.borrow() {
        return;
    }
    let (mut sink, mut stream) = socket.split();
    let mut out = link::Outbox::new(link.clone());
    // The newest event this connection has queued; older ones are never sent twice.
    let mut forwarded = started;
    // `seq` is where this connection's events start: a client that resumes
    // before any event arrived continues from there.
    // `flow`: the client may report what it has read (`gateway.ack`).
    let mut ready = json!({"change_events":true,"heartbeat":true,"resume":true,"flow":true,"seq":started,"replay_epoch":app.events.epoch()});
    let mut missed = Vec::new();
    if let Some((epoch, last)) = &link.resume {
        // A client that lost its socket continues where it stopped, when this
        // is the same process and every event since is still held.
        let (frames, complete) = if epoch == app.events.epoch() {
            app.events.since_all(&owner, *last)
        } else {
            (Vec::new(), false)
        };
        ready["resumed"] = json!({"complete":complete,"events":frames.len()});
        if complete {
            forwarded = frames
                .last()
                .and_then(|frame| frame["params"]["seq"].as_u64())
                .unwrap_or(started);
            missed = frames;
        }
    }
    let ready =
        json!({"jsonrpc":"2.0","method":"event","params":{"type":"gateway.ready","payload":ready}});
    out.urgent(Message::Text(format!("{ready}\n").into()));
    for frame in &missed {
        out.event(frame);
    }
    drop(missed);
    let mut verify = tokio::time::interval(Duration::from_secs(1));
    let mut ping = tokio::time::interval_at(tokio::time::Instant::now() + PING_EVERY, PING_EVERY);
    let mut heard = tokio::time::Instant::now();
    let mut tasks = tokio::task::JoinSet::new();
    // Requests beyond `WS_REQUESTS`, in the order they came, with their bytes.
    let mut waiting = std::collections::VecDeque::new();
    let bytes = Arc::new(tokio::sync::Semaphore::new(WS_MESSAGE_LIMIT));
    // Work for this app's own computer, once it attaches (machines.rs).
    let (computer_tx, mut computer_rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let connection_id = crate::machines::connection_id();
    let mut revoked_rx =
        crate::machines::register_revoke_signal(&app.home, &device_id, connection_id);
    crate::machines::note_connection(&app.home, &device_id, connection_id, route, None);
    struct RevokeSignalGuard {
        home: PathBuf,
        device_id: String,
        connection_id: u64,
    }
    impl Drop for RevokeSignalGuard {
        fn drop(&mut self) {
            crate::machines::unregister_revoke_signal(
                &self.home,
                &self.device_id,
                self.connection_id,
            );
        }
    }
    let _revoke_guard = RevokeSignalGuard {
        home: app.home.clone(),
        device_id: device_id.clone(),
        connection_id,
    };
    if is_app {
        // An app that never reports is too old to update from here.
        crate::app_updates::connected(&app.home, &owner, &device_id, connection_id);
    }
    'connection: loop {
        // Requests that waited for a free slot start, oldest first, unless
        // answers are piling up unread.
        while out.takes_requests()
            && tasks.len() < WS_REQUESTS
            && let Some((permit, request)) = waiting.pop_front()
        {
            run_request(
                &mut tasks,
                &app,
                &owner,
                &device_id,
                &token,
                (computer_tx.clone(), connection_id),
                &link,
                permit,
                request,
            );
        }
        // Once due, a held delta goes when the window and the socket allow;
        // a deadline already past must not keep waking the loop.
        let held = out
            .held_until()
            .filter(|due| *due > std::time::Instant::now());
        tokio::select! {
            _ = &mut revoked_rx => {
                close(&mut sink, 4401, "Device revoked").await;
                break;
            }
            Some(frame) = computer_rx.recv() => {
                // Verify the device token has not been revoked before writing
                // any buffered computer request onto the WebSocket, and drop
                // stale/cancelled/timed-out terminal/desktop requests.
                let cancel_notify = match check_computer_frame(&app, &token, &device_id, connection_id, &frame) {
                    ComputerFrameAction::CloseRevoked => {
                        close(&mut sink, 4401, "Device revoked").await;
                        break;
                    }
                    ComputerFrameAction::Drop => {
                        if let Some(request_id) =
                            frame["params"]["payload"]["request_id"].as_str()
                        {
                            crate::machines::fail_dropped_request(
                                &app.home,
                                &device_id,
                                request_id,
                            );
                        }
                        continue;
                    }
                    ComputerFrameAction::DropError => {
                        if let Some(request_id) =
                            frame["params"]["payload"]["request_id"].as_str()
                        {
                            crate::machines::fail_request_on_error(
                                &app.home,
                                &device_id,
                                connection_id,
                                request_id,
                            );
                        }
                        continue;
                    }
                    ComputerFrameAction::Send(notify) => notify,
                };
                let request_id = frame["params"]["payload"]["request_id"]
                    .as_str()
                    .unwrap_or("");
                let tracked = cancel_notify.is_some();
                let text = format!("{frame}\n");
                let length = text.len();
                // If revocation OR per-request cancellation (Stop, grant removal,
                // approval-mode change) fires while the send is backpressured,
                // drop the socket immediately instead of sending a Close frame
                // through the same Tungstenite sink (which could flush buffered
                // request bytes first). It goes straight to the socket, ahead of
                // what the outbox still holds: a request to this computer has no
                // place in the order of events.
                match send_or_abort_on_cancel(
                    &app.home,
                    &mut sink,
                    Message::Text(text.into()),
                    &mut revoked_rx,
                    cancel_notify,
                    || {
                        crate::machines::is_request_live(
                            &app.home,
                            &device_id,
                            connection_id,
                            request_id,
                        )
                    },
                )
                .await
                {
                    // The client counts it among what it read.
                    SendOutcome::Sent => out.sent_elsewhere(length),
                    SendOutcome::DroppedBeforeBuffer => {
                        if tracked && !request_id.is_empty() {
                            crate::machines::fail_dropped_request(
                                &app.home,
                                &device_id,
                                request_id,
                            );
                        }
                        continue;
                    }
                    SendOutcome::AbortConnection => {
                        if tracked && !request_id.is_empty() {
                            crate::machines::fail_dropped_request(
                                &app.home,
                                &device_id,
                                request_id,
                            );
                        }
                        break;
                    }
                }
            }
            _ = stop.changed() => {
                close(&mut sink, 1012, "Reconnect to continue").await;
                break;
            }
            _ = verify.tick() => {
                if is_token_revoked_periodic(&app, &token) {
                    close(&mut sink, 4401, "Device revoked").await;
                    break;
                }
            }
            _ = ping.tick() => {
                // A connection that died without a word would otherwise keep
                // its place, and this app's computer, until the next write failed.
                if !out.takes_requests() {
                    // Not listening is not silence.
                    heard = tokio::time::Instant::now();
                } else if heard.elapsed() > SILENT_FOR {
                    break;
                }
                out.urgent(Message::Ping(Vec::new().into()));
            }
            result = events.recv() => match result {
                Ok(event) => {
                    if let Some(frame) = event.frame_for(&owner) {
                        let seq = frame["params"]["seq"].as_u64().unwrap_or(0);
                        if seq > forwarded {
                            forwarded = seq;
                            out.event(frame);
                        }
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                    // This connection fell behind the others: what it skipped
                    // is still in the event log, unless too much happened.
                    let (frames, complete) = app.events.since_all(&owner, forwarded);
                    if !complete {
                        close(&mut sink, 1013, "Reconnect to recover missed events").await;
                        break;
                    }
                    for frame in &frames {
                        forwarded = frame["params"]["seq"].as_u64().unwrap_or(forwarded);
                        out.event(frame);
                    }
                }
                Err(tokio::sync::broadcast::error::RecvError::Closed) => {
                    close(&mut sink, 1013, "Reconnect to recover missed events").await;
                    break;
                }
            },
            Some(result) = tasks.join_next(), if !tasks.is_empty() => {
                if let Ok(Some((encoded, background))) = result {
                    out.reply(encoded, background);
                }
            }
            result = out.drive(&mut sink), if out.pending() => {
                if result.is_err() {
                    break;
                }
            }
            // A lone streamed delta waits briefly for the next tokens.
            _ = tokio::time::sleep_until(
                held.unwrap_or_else(std::time::Instant::now).into()
            ), if held.is_some() => {}
            // While too much of answers waits to be written, nothing more is
            // read, so a client that asks without reading feels it.
            incoming = stream.next(), if out.takes_requests() => match incoming {
                Some(Ok(Message::Text(text))) => {
                    heard = tokio::time::Instant::now();
                    for line in text.split('\n').filter(|s| !s.trim().is_empty()) {
                        let Ok(permit) = bytes.clone().try_acquire_many_owned(line.len() as u32) else {
                            close(&mut sink, 1013, "Too many request bytes").await;
                            break 'connection;
                        };
                        let request = serde_json::from_str::<Value>(line);
                        // How much of the background answers has arrived; it
                        // is not a request and takes no place among them.
                        if let Ok(note) = &request
                            && note["method"] == "gateway.received"
                            && note.get("id").is_none()
                        {
                            out.received(note["params"]["background"].as_u64().unwrap_or(0));
                            continue;
                        }
                        // How many messages the client has read (`flow`).
                        if let Ok(note) = &request
                            && note["method"] == "gateway.ack"
                            && note.get("id").is_none()
                        {
                            if let Some(count) = note["params"]["n"].as_u64() {
                                out.ack(count);
                                crate::machines::note_connection(&app.home, &device_id, connection_id, route, out.latency());
                            }
                            continue;
                        }
                        // A ping says whether the link works: it never waits its turn.
                        let ping = request
                            .as_ref()
                            .is_ok_and(|request| request["method"] == "gateway.ping");
                        if tasks.len() + waiting.len() >= WS_REQUESTS_HARD {
                            close(&mut sink, 1013, "Too many requests").await;
                            break 'connection;
                        } else if ping || (tasks.len() < WS_REQUESTS && waiting.is_empty()) {
                            run_request(
                                &mut tasks,
                                &app,
                                &owner,
                                &device_id,
                                &token,
                                (computer_tx.clone(), connection_id),
                                &link,
                                permit,
                                request,
                            );
                        } else {
                            waiting.push_back((permit, request));
                        }
                    }
                }
                Some(Ok(Message::Ping(data))) => {
                    heard = tokio::time::Instant::now();
                    out.urgent(Message::Pong(data));
                }
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                Some(Ok(_)) => heard = tokio::time::Instant::now(),
            },
        }
        out.set_paused(!out.takes_requests());
        if out.overloaded() {
            // The client resumes from the event log rather than from here.
            close(&mut sink, 1013, "Reconnect to recover missed events").await;
            break;
        }
    }
    // Runtime RPCs own their command tasks. One-shot requests still cancel
    // with this connection and run their scoped cleanup. Waited for, so an
    // attach already running can't offer this computer after it detaches.
    tasks.shutdown().await;
    app.media.disconnect(connection_id);
    crate::machines::detach(&app.home, &device_id, connection_id);
    crate::app_updates::detach(&app.home, connection_id);
}
/// Starts one request of this connection; its answer goes to the outbox.
#[allow(clippy::too_many_arguments)]
fn run_request(
    tasks: &mut tokio::task::JoinSet<Option<(link::Encoded, bool)>>,
    app: &Arc<App>,
    owner: &str,
    device_id: &str,
    token: &str,
    computer: (tokio::sync::mpsc::UnboundedSender<Value>, u64),
    link: &link::Link,
    permit: tokio::sync::OwnedSemaphorePermit,
    request: std::result::Result<Value, serde_json::Error>,
) {
    let app = app.clone();
    let owner = owner.to_owned();
    let device_id = device_id.to_owned();
    let token = token.to_owned();
    let link = link.clone();
    // Tasks start in any order, so a message takes its place in line here. Both
    // steps are one across sockets: the copy that runs must be the one ahead.
    static INTAKE: Mutex<()> = Mutex::new(());
    let intake = INTAKE.lock().unwrap_or_else(|e| e.into_inner());
    let claim = request.as_ref().ok().and_then(|request| {
        let key = request["key"].as_str()?;
        let method = request["method"].as_str()?;
        let id = request.get("id")?;
        ((1..=128).contains(&key.len())
            && (id.is_string() || id.is_number())
            && !link::connection_scoped(method))
        .then(|| {
            (
                key.to_owned(),
                id.clone(),
                app.replies.begin(&device_id, key),
            )
        })
    });
    let place = request
        .as_ref()
        .ok()
        .and_then(|request| app.send_order.join(&owner, request));
    drop(intake);
    tasks.spawn(async move {
        let _permit = permit;
        let background = request
            .as_ref()
            .is_ok_and(|request| request["background"] == true);
        let response = answer(
            app, owner, device_id, token, computer, request, claim, place,
        )
        .await?;
        Some((link::encode(response, link).await, background))
    });
}
/// One request, run at most once however often a client sends it. A request
/// with a `key` that already ran answers what it answered then; one still
/// running for a connection that dropped is waited for. Without a key, or
/// from an app that sends none, every request runs.
#[allow(clippy::too_many_arguments)]
async fn answer(
    app: Arc<App>,
    owner: String,
    device_id: String,
    token: String,
    computer: (tokio::sync::mpsc::UnboundedSender<Value>, u64),
    request: std::result::Result<Value, serde_json::Error>,
    claim: Option<(String, Value, link::Begin)>,
    mut place: Option<crate::send_order::Place>,
) -> Option<Value> {
    let Some((key, id, mut begun)) = claim else {
        return handle_request(app, owner, device_id, token, computer, request, place).await;
    };
    let kept = |reply: &Value| {
        let mut reply = reply.clone();
        reply["id"] = id.clone();
        reply
    };
    loop {
        match begun {
            // A revoked device is refused by the request itself.
            link::Begin::Done(reply)
                if auth::verify_token(&app.home, &token)
                    .ok()
                    .flatten()
                    .is_some() =>
            {
                return Some(kept(&reply));
            }
            link::Begin::Done(_) => {
                return handle_request(app, owner, device_id, token, computer, request, place)
                    .await;
            }
            link::Begin::Wait(mut running) => {
                loop {
                    if let Some(reply) = running.borrow_and_update().as_deref() {
                        return Some(kept(reply));
                    }
                    if running.changed().await.is_err() {
                        break;
                    }
                }
                if let Some(reply) = running.borrow().as_deref() {
                    return Some(kept(reply));
                }
                // It was cancelled with its connection: this one runs it, unless
                // another copy did first, whose place may be behind this one.
                begun = app.replies.begin(&device_id, &key);
                if matches!(begun, link::Begin::Wait(_)) {
                    place = None;
                }
            }
            link::Begin::Run(running) => {
                // It finishes even if this connection goes first: the client
                // asks again on its next socket under the same key and must
                // get this answer, not a second run of half of it.
                let run = tokio::spawn(async move {
                    let response =
                        handle_request(app, owner, device_id, token, computer, request, place)
                            .await;
                    if let Some(response) = &response {
                        running.finish(response);
                    }
                    response
                });
                return run.await.ok().flatten();
            }
        }
    }
}
async fn handle_request(
    app: Arc<App>,
    owner: String,
    device_id: String,
    token: String,
    computer: (tokio::sync::mpsc::UnboundedSender<Value>, u64),
    request: std::result::Result<Value, serde_json::Error>,
    mut place: Option<crate::send_order::Place>,
) -> Option<Value> {
    if let Some(place) = &mut place {
        place.turn().await;
    }
    let request = match request {
        Ok(value) => value,
        Err(_) => return Some(crate::rpc::parse_error()),
    };
    let id = request.get("id").cloned().unwrap_or(Value::Null);
    if request["jsonrpc"] != "2.0"
        || !request["method"].is_string()
        || !(id.is_null() || id.is_string() || id.is_number())
    {
        return Some(
            json!({"jsonrpc":"2.0","id":null,"error":{"code":-32600,"message":"invalid request"}}),
        );
    }
    let method = request["method"].as_str().unwrap();
    let params = request.get("params").cloned().unwrap_or_else(|| json!({}));
    let result = if auth::verify_token(&app.home, &token)
        .ok()
        .flatten()
        .is_none()
    {
        Err(Error::new(4302, "device revoked"))
    } else if !params.is_object() {
        Err(Error::new(-32602, "params must be an object"))
    } else if method == "hexbot.computer.tunnel" {
        app.tunnels
            .open(&app.home, &owner, &token, &params, app.stop.subscribe())
            .await
    } else if method == "hexbot.devices.set_push" {
        set_push(&app.home, &owner, &device_id, &params)
    } else if method == "hexbot.devices.set_push_sounds" {
        set_push_sounds(&app.home, &owner, &device_id, &params)
    } else if method == "hexbot.devices.routes" {
        crate::machines::report_routes(&app.home, &device_id, computer.1, &params)
    } else if method == "hexbot.computers.attach" {
        // Keep a dispatch using legacy grants from reaching the endpoint
        // published by an offer that switches to independent screen grants.
        let _gate = crate::computers::dispatch_gate(&app.home)
            .lock_owned()
            .await;
        crate::machines::attach(
            &app.home, &owner, &device_id, computer.1, computer.0, &params,
        )
    } else if method == "hexbot.apps.report" {
        crate::app_updates::report(
            &app.home, &owner, &device_id, computer.1, computer.0, &params,
        )
    } else if method == "hexbot.apps.list" {
        crate::app_updates::list(&app.home, &owner, computer.1)
    } else if method == "hexbot.apps.update" {
        crate::app_updates::update(&app.home, &owner, &device_id, &params)
    } else if method == "hexbot.update.run" {
        crate::app_updates::run(&app.home, &owner, &device_id, &params)
    } else if method == "hexbot.computers.reply" {
        crate::machines::reply(&app.home, &device_id, &params)
    } else {
        app.call(&owner, method, &params).await
    };
    let result = if method == "hexbot.files.read" && params["stream_media"] == true {
        result.and_then(|mut info| {
            if info.get("text").is_none() && info.get("data_url").is_none() {
                let session = common::required(&params, "session_id")?;
                let path = common::required(&info, "path")?;
                let version = common::required(&info, "version")?;
                info["media_path"] =
                    json!(app.media.link(computer.1, &token, session, path, version)?);
            }
            Ok(info)
        })
    } else {
        result
    };
    request.get("id")?;
    Some(match result {
        Ok(mut value) => {
            if matches!(method, "hexbot.devices.list" | "hexbot.computers.list")
                && let Some(devices) = value["devices"].as_array_mut()
            {
                for device in devices {
                    device["current"] = json!(device["id"] == device_id);
                }
            }
            json!({"jsonrpc":"2.0","id":id,"result":value})
        }
        Err(error) => json!({"jsonrpc":"2.0","id":id,"error":error.rpc_value()}),
    })
}
fn push_sounds(choices: &Value) -> Result<String> {
    if choices.as_object().is_none_or(|map| map.len() != 4)
        || ["message", "done", "ask", "stopped"]
            .iter()
            .any(|kind| choices[kind].as_u64().is_none_or(|id| id > 20))
    {
        return Err(Error::new(4202, "invalid notification sounds"));
    }
    Ok(choices.to_string())
}

/// A phone can have both LAN and Connect pairings to this daemon. Updating
/// sounds on an inactive pairing must never claim the active one's token.
fn set_push_sounds(home: &std::path::Path, owner: &str, device: &str, p: &Value) -> Result<Value> {
    let sounds = push_sounds(&p["sounds"])?;
    db::open(home)?.execute(
        "UPDATE devices SET push_sounds=? WHERE id=? AND owner_id=? AND revoked_at IS NULL AND push_token IS NOT NULL",
        rusqlite::params![sounds, device, owner],
    )?;
    Ok(json!({"ok":true}))
}
/// A phone's push token, for heartbeat messages and unread replies. Only the calling device's own
/// row changes; a null token stops pushes to it.
fn set_push(home: &std::path::Path, owner: &str, device: &str, p: &Value) -> Result<Value> {
    // Only a string sets it and only null clears it; anything else is a mistake.
    if !(p["token"].is_null() || p["token"].is_string()) {
        return Err(Error::new(4202, "invalid push token"));
    }
    let token = p["token"].as_str();
    let valid = token.is_none_or(services::valid_push_token);
    let platform = p["platform"].as_str();
    if !valid || (token.is_some() && !matches!(platform, Some("ios" | "android"))) {
        return Err(Error::new(4202, "invalid push token"));
    }
    // Only phones with the bundled sounds supply these four indices.
    let sounds = if token.is_some() && !p["sounds"].is_null() {
        Some(push_sounds(&p["sounds"])?)
    } else {
        None
    };
    // A phone that can open sealed alerts sends the key to seal them for.
    let key = match &p["key"] {
        Value::Null => None,
        Value::String(key) if crate::push_seal::valid_key(key) => token.map(|_| key),
        _ => return Err(Error::new(4202, "invalid push key")),
    };
    let mut conn = db::open(home)?;
    let tx = conn.transaction()?;
    let changed = tx.execute(
        "UPDATE devices SET push_token=?,push_platform=?,push_sounds=?,push_key=? WHERE id=? AND owner_id=? AND revoked_at IS NULL",
        rusqlite::params![token, token.and(platform), sounds, key, device, owner],
    )?;
    if changed == 0 {
        return Err(Error::new(4302, "this connection has no paired device"));
    }
    // A phone paired again keeps its token; it moves to the new pairing, so
    // the phone gets each push once.
    if let Some(token) = token {
        tx.execute(
            "UPDATE devices SET push_token=NULL,push_platform=NULL,push_sounds=NULL,push_key=NULL WHERE push_token=? AND id<>?",
            rusqlite::params![token, device],
        )?;
    }
    tx.commit()?;
    Ok(json!({"ok":true}))
}
async fn app_tunnel(
    State(app): State<Arc<App>>,
    axum::extract::Path(key): axum::extract::Path<String>,
    ws: WebSocketUpgrade,
) -> Response {
    app.tunnels.socket(&app.home, &key, ws).await
}

async fn app_page(
    State(app): State<Arc<App>>,
    axum::extract::Path(params): axum::extract::Path<HashMap<String, String>>,
    request: axum::extract::Request,
) -> Response {
    app.tunnels.page(&app.home, &params["key"], request).await
}

/// A bot's computer screen, from the link `hexbot.computer.view` gave out.
async fn computer_view(
    axum::extract::Path((token, _rest)): axum::extract::Path<(String, String)>,
    request: axum::extract::Request,
) -> Response {
    crate::computers::proxy(token, request).await
}
/// Frames on a daemon page may only load from the daemon, or a `blob:` the
/// page made itself (a PDF opened beside the chat). A bot's visual runs in a
/// sandboxed frame (`/visual-frame.html`); this keeps its script from
/// navigating that frame to another site with data in the URL.
///
/// Only the app's own pages run with the daemon's origin, and no other site
/// may frame them. Everything else the daemon serves (the icon, bundle
/// files, JSON, files) is sandboxed: opened as a page, as a bot driving a
/// browser could, it has no origin, so its console can't use the owner's
/// session (its requests carry `Origin: null` and no cookie). The computer
/// viewer, behind its own short-lived token and framed by the apps, and PDFs,
/// which run no script with the page's origin, are left as they are.
async fn frame_policy(request: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let path = request.uri().path().to_owned();
    let mut response = next.run(request).await;
    let html = response
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/html"));
    let pdf = response
        .headers()
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("application/pdf"));
    let last = path.rsplit('/').next().unwrap_or("");
    let app_page = html
        && (matches!(path.as_str(), "/" | "/login")
            || path.starts_with("/auth/")
            || path.starts_with("/oauth/")
            || !path.starts_with("/api/") && !path.starts_with("/hexbot/") && !last.contains('.'));
    let headers = response.headers_mut();
    headers
        .entry(axum::http::header::CONTENT_SECURITY_POLICY)
        .or_insert(HeaderValue::from_static("frame-src 'self' blob:"));
    let extra = if path.starts_with("/hexbot/apps/") {
        Some(
            "sandbox allow-scripts allow-forms; frame-ancestors 'none'; worker-src 'none'; frame-src 'none'; object-src 'none'",
        )
    } else if path == "/visual-frame.html" {
        Some("sandbox allow-scripts")
    } else if app_page {
        Some("frame-ancestors 'self'")
    } else if path.starts_with("/hexbot/computer/") || pdf {
        None
    } else {
        Some("sandbox")
    };
    if let Some(extra) = extra {
        headers.append(
            axum::http::header::CONTENT_SECURITY_POLICY,
            HeaderValue::from_static(extra),
        );
    }
    response
}
/// A call to a scheduled job's own address, from any service that knows it:
/// the address is the whole permission (`job_triggers.rs`).
async fn job_hook(
    State(app): State<Arc<App>>,
    axum::extract::Path(token): axum::extract::Path<String>,
    uri: axum::http::Uri,
    body: axum::body::Bytes,
) -> Response {
    use crate::dreaming::job_triggers::Hook;
    let mut text = String::from_utf8_lossy(&body).into_owned();
    if let Some(query) = uri.query().filter(|q| !q.is_empty()) {
        text = format!("Query: {query}\n{text}");
    }
    let (status, message) = match app.dreaming.hook(&token, &text) {
        Ok(Hook::Taken) => return (StatusCode::ACCEPTED, Json(json!({"ok":true}))).into_response(),
        Ok(Hook::Unknown) => (StatusCode::NOT_FOUND, "No job has this address."),
        Ok(Hook::Paused) => (StatusCode::CONFLICT, "This job is paused."),
        Ok(Hook::Full) => (
            StatusCode::TOO_MANY_REQUESTS,
            "Too many calls are waiting for this job.",
        ),
        Err(error) => {
            eprintln!("A job's address could not be served: {}", error.message);
            (StatusCode::INTERNAL_SERVER_ERROR, "Try again later.")
        }
    };
    (status, Json(json!({"ok":false,"error":message}))).into_response()
}
/// Vite names every file under `/assets/` by its content hash, so a browser
/// keeps it until a new bundle names another and reloads without asking.
/// The build writes a `.br` and a `.gz` beside each one, which `ServeDir`
/// picks by Accept-Encoding.
async fn immutable_assets(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    let hashed = request.uri().path().starts_with("/assets/");
    let mut response = next.run(request).await;
    if hashed
        && matches!(
            response.status(),
            StatusCode::OK | StatusCode::PARTIAL_CONTENT | StatusCode::NOT_MODIFIED
        )
    {
        let headers = response.headers_mut();
        headers
            .entry(axum::http::header::CACHE_CONTROL)
            .or_insert(HeaderValue::from_static(
                "public, max-age=31536000, immutable",
            ));
        headers.append(
            axum::http::header::VARY,
            HeaderValue::from_static("Accept-Encoding"),
        );
    }
    response
}
pub fn router(app: Arc<App>) -> Router {
    let mut router = Router::new()
        .route("/", get(index))
        .route("/login", get(login_page))
        .route("/api/auth/providers", get(auth_providers))
        .route("/api/connect/identity", get(connect_identity))
        .route("/api/daemon/identity", get(daemon_identity))
        .route("/auth/login", get(browser_login))
        .route("/auth/callback", get(browser_callback))
        .route("/oauth/google", get(sign_in_return))
        .route("/oauth/mcp", get(sign_in_return))
        .route("/api/ws", get(upgrade))
        .route(
            "/api/hooks/{token}",
            post(job_hook).layer(DefaultBodyLimit::max(64 * 1024)),
        )
        .route("/api/media/{key}", get(media::serve))
        .route("/api/app-tunnel/{key}", get(app_tunnel))
        .route("/hexbot/apps/{key}", any(app_page))
        .route("/hexbot/apps/{key}/", any(app_page))
        .route("/hexbot/apps/{key}/{*rest}", any(app_page))
        .route("/auth/password-login", post(login))
        .route("/api/auth/ws-ticket", post(ticket))
        .route("/hexbot/pair", post(pair))
        .route("/hexbot/session", post(session))
        .route("/hexbot/computer/{token}/{*rest}", any(computer_view));
    if let Some(dist) = app.web_dist.clone() {
        router = router.fallback_service(
            tower_http::services::ServeDir::new(dist)
                .precompressed_br()
                .precompressed_gzip()
                .fallback(get(spa).with_state(app.clone())),
        );
    }
    router
        .layer(axum::middleware::from_fn(immutable_assets))
        .layer(axum::middleware::from_fn(frame_policy))
        .layer(DefaultBodyLimit::max(16 * 1024 * 1024))
        .layer(axum::middleware::from_fn_with_state(
            app.clone(),
            origin_guard,
        ))
        .with_state(app)
}

// Self-contained sign-in page preserving the existing browser login flow.
#[rustfmt::skip]
const LOGIN_PAGE: &str = r###"<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in · Hexbot</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A//www.w3.org/2000/svg%22%20viewBox%3D%220%200%20100%20100%22%20aria-hidden%3D%22true%22%3E%3Cpath%20d%3D%22M44%206a12%2012%200%200%201%2012%200l30%2017a12%2012%200%200%201%206%2010v34a12%2012%200%200%201-6%2010L56%2094a12%2012%200%200%201-12%200L14%2077a12%2012%200%200%201-6-10V33a12%2012%200%200%201%206-10Z%22%20fill%3D%22%23141414%22/%3E%3Crect%20x%3D%2231%22%20y%3D%2235%22%20width%3D%2213%22%20height%3D%2230%22%20rx%3D%226.5%22%20fill%3D%22%23fff%22/%3E%3Crect%20x%3D%2256%22%20y%3D%2235%22%20width%3D%2213%22%20height%3D%2230%22%20rx%3D%226.5%22%20fill%3D%22%23fff%22/%3E%3C/svg%3E">
<style>
  :root { --bg: #fff; --surface: #f5f5f5; --text: #141414; --muted: #767676; --border: #e3e3e3; --danger: #d92d20;
    font-family: -apple-system, BlinkMacSystemFont, 'SF Pro Text', system-ui, Inter, 'Segoe UI', sans-serif; }
  @media (prefers-color-scheme: dark) {
    :root { --bg: #0e0e0e; --surface: #171717; --text: #f4f4f4; --muted: #8e8e8e; --border: #2a2a2a; --danger: #f4645b; }
  }
  * { box-sizing: border-box; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px; background: var(--surface);
    color: var(--text); font-size: 15px; line-height: 1.5; -webkit-font-smoothing: antialiased; }
  main { width: 100%; max-width: 380px; }
  .brand { display: flex; align-items: center; gap: 10px; justify-content: center; margin-bottom: 20px;
    font-weight: 600; font-size: 20px; }
  .brand svg { width: 32px; height: 32px; }
  .card { background: var(--bg); border: 1px solid var(--border); border-radius: 16px; padding: 28px; }
  h1 { margin: 0 0 6px; font-size: 22px; font-weight: 600; letter-spacing: -0.01em; }
  p { margin: 0; color: var(--muted); }
  .stack { display: grid; gap: 12px; margin-top: 22px; }
  .provider-btn { display: block; width: 100%; padding: 11px 16px; border: 0; border-radius: 999px; background: var(--text);
    color: var(--bg); font: inherit; font-weight: 600; text-align: center; text-decoration: none; cursor: pointer; }
  .provider-btn:disabled { opacity: .5; cursor: default; }
  .or { display: flex; align-items: center; gap: 12px; color: var(--muted); font-size: 13px; }
  .or::before, .or::after { content: ""; flex: 1; height: 1px; background: var(--border); }
  form { display: grid; gap: 12px; }
  label { display: grid; gap: 6px; font-size: 13px; font-weight: 500; }
  input { width: 100%; padding: 10px 12px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg);
    color: var(--text); font: inherit; }
  input:focus { outline: 2px solid var(--text); outline-offset: 1px; }
  .code { font-family: ui-monospace, 'SF Mono', Menlo, monospace; letter-spacing: .12em; text-transform: uppercase; }
  .hint, .form-error { font-size: 13px; }
  .form-error { color: var(--danger); }
  code { font-family: ui-monospace, 'SF Mono', Menlo, monospace; font-size: 13px; }
</style>
</head>
<body>
<main>
  <div class="brand"><svg viewBox="0 0 100 100" aria-hidden="true"><path d="M44 6a12 12 0 0 1 12 0l30 17a12 12 0 0 1 6 10v34a12 12 0 0 1-6 10L56 94a12 12 0 0 1-12 0L14 77a12 12 0 0 1-6-10V33a12 12 0 0 1 6-10Z" fill="currentColor"/><rect x="31" y="35" width="13" height="30" rx="6.5" fill="var(--bg)"/><rect x="56" y="35" width="13" height="30" rx="6.5" fill="var(--bg)"/></svg>Hexbot</div>
  <div class="card">
<h1>Sign in</h1><p>This daemon asks who you are before it lets a new device in.</p><div class="stack"><!--NOTICE--><!--CONNECT-->
<form class="provider-form" data-provider="hexbot"><input type="hidden" name="next" value="<!--NEXT-->">
<label>Device name<input name="username" autocomplete="username" placeholder="My laptop" required></label>
<label>Pairing code<input class="code" name="password" autocomplete="one-time-code" autocapitalize="characters" spellcheck="false" placeholder="XXXX-XXXX" required></label>
<div class="form-error" role="alert" hidden></div><button class="provider-btn" type="submit">Sign in with a pairing code</button>
<p class="hint">Get a code in the Hexbot app under Settings, Devices, Pair a device, or run <code>hexbot pair</code> where the daemon runs.</p></form></div>
  </div>
</main>
<script>
document.querySelectorAll('form.provider-form').forEach(function (form) {
  form.addEventListener('submit', function (event) {
    event.preventDefault();
    var error = form.querySelector('.form-error'), button = form.querySelector('button');
    error.hidden = true; button.disabled = true;
    var value = function (name) { return form.querySelector('[name=' + name + ']').value; };
    fetch('/auth/password-login', { method: 'POST', credentials: 'same-origin', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: form.dataset.provider, username: value('username'), password: value('password'), next: value('next') }) })
      .then(function (response) {
        if (response.ok) return response.json().then(function (data) { window.location.assign((data && data.next) || '/'); });
        throw new Error(response.status === 429 ? 'Too many attempts. Wait a minute and try again.'
          : response.status === 401 ? 'That code did not work. Codes expire after ten minutes.' : 'Sign-in failed. Try again.');
      })
      .catch(function (reason) {
        error.textContent = reason instanceof TypeError ? 'Could not reach the daemon. Try again.' : reason.message;
        error.hidden = false; button.disabled = false;
      });
  });
});
</script>
</body>
</html>
"###;

#[cfg(test)]
mod auth_tests {
    use super::*;
    fn connect_fixture() -> (tempfile::TempDir, Arc<App>) {
        let home = tempfile::tempdir().unwrap();
        let app = App::new(
            home.path().into(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        common::atomic_write(
            &home.path().join("connect.json"),
            json!({
                "api_base": "https://connect.hexbot.app",
                "daemon_id": "daemon",
                "owner_id": "alice",
                "issuer": "https://issuer.test",
                "keys": [{}],
                "tunnel_hostname": "owl.hexbot.app"
            })
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        (home, app)
    }
    #[tokio::test]
    async fn switching_to_screen_grants_waits_for_dispatch_before_publishing() {
        use crate::machines::{self, DESKTOP, TERMINAL};
        let (home, app) = connect_fixture();
        let h = home.path();
        let code = auth::new_code(h, "local").unwrap();
        let paired = auth::redeem_code_from(
            h,
            code["code"].as_str().unwrap(),
            "Mac",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let id = paired["device_id"].as_str().unwrap();
        let computer = machines::device_computer(id);
        machines::set(h, &computer, TERMINAL, "owl", true).unwrap();
        machines::set_computer_use(h, "owl", true).unwrap();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let connection = machines::connection_id();
        // A desktop action has checked the old grant but not yet looked up the endpoint.
        let dispatch = crate::computers::dispatch_gate(h).lock_owned().await;
        assert!(machines::has(h, "owl", &computer, DESKTOP).unwrap());
        let mut attach = std::pin::pin!(handle_request(
            app,
            "local".into(),
            id.into(),
            paired["device_token"].as_str().unwrap().into(),
            (tx, connection),
            Ok(
                json!({"jsonrpc":"2.0","method":"hexbot.computers.attach","id":1,
                "params":{"desktop":true,"os":"macOS","screen_grants":true}})
            ),
            None,
        ));
        assert!(futures_util::poll!(&mut attach).is_pending());
        assert!(machines::has(h, "owl", &computer, DESKTOP).unwrap());
        drop(dispatch);
        assert_eq!(attach.await.unwrap()["result"]["attached"], true);
        assert!(!machines::has(h, "owl", &computer, DESKTOP).unwrap());
        machines::detach(h, id, connection);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn messages_are_stored_in_the_order_they_arrived() {
        let (home, app) = connect_fixture();
        let h = home.path();
        let code = auth::new_code(h, "local").unwrap();
        let paired = auth::redeem_code_from(
            h,
            code["code"].as_str().unwrap(),
            "Mac",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let room = app
            .call(
                "local",
                "hexbot.rooms.create",
                &json!({"name":"Garden","members":[]}),
            )
            .await
            .unwrap()["room"]["id"]
            .clone();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        let link = link::Link::from_query(&HashMap::new());
        let bytes = Arc::new(tokio::sync::Semaphore::new(WS_MESSAGE_LIMIT));
        let mut tasks = tokio::task::JoinSet::new();
        let sent = (0..40).map(|n| n.to_string()).collect::<Vec<_>>();
        // Each is followed by a second copy of the one before it, as after a reconnect.
        let sends = (0..sent.len()).flat_map(|id| [id, id.saturating_sub(1)]);
        for id in sends {
            run_request(
                &mut tasks,
                &app,
                "local",
                paired["device_id"].as_str().unwrap(),
                paired["device_token"].as_str().unwrap(),
                (tx.clone(), 1),
                &link,
                bytes.clone().try_acquire_owned().unwrap(),
                Ok(json!({"jsonrpc":"2.0","id":id,"key":format!("key-{id}"),
                    "method":"hexbot.rooms.send","params":{"id":room,"text":sent[id]}})),
            );
        }
        while let Some(done) = tasks.join_next().await {
            done.unwrap().unwrap();
        }
        let log = crate::rooms::log(h, "local", room.as_str().unwrap(), 0, None, 200).unwrap();
        let stored = log
            .iter()
            .filter(|event| event["kind"] == "message.user")
            .map(|event| event["payload"]["text"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>();
        assert_eq!(stored, sent);
    }

    #[tokio::test]
    async fn route_proofs_are_bound_to_the_session_address_and_challenge() {
        use ring::signature::{ED25519, UnparsedPublicKey};
        let (_home, app) = connect_fixture();
        assert!(route_hints(&app, &json!({"id":"test"})).is_none());
        let hints = route_hints(&app, &json!({"id":"test","jkt":"paired"})).unwrap();
        assert_eq!(hints["origins"], json!(["https://owl.hexbot.app"]));
        assert_eq!(hints["direct_lan"], false);
        let nonce = URL_SAFE_NO_PAD.encode([3u8; 32]);
        let mut headers = HeaderMap::new();
        headers.insert("host", "192.168.1.2:9119".parse().unwrap());
        let probe = |route: &str| {
            connect_identity(
                State(app.clone()),
                headers.clone(),
                Query(HashMap::from([
                    ("nonce".into(), nonce.clone()),
                    ("route".into(), route.to_owned()),
                ])),
            )
        };
        let allow = |on| {
            common::update_config(&app.home, |cfg| {
                cfg["computers"]["device:test"]["direct_lan"] = json!(on);
                Ok(())
            })
            .unwrap()
        };
        allow(true);
        let enabled = route_hints(&app, &json!({"id":"test","jkt":"paired"})).unwrap();
        let check = enabled["lan_check"].as_str().unwrap();
        assert_eq!(
            probe(&lan_check(&app, "device:other")).await.status(),
            StatusCode::FORBIDDEN
        );
        let response = probe(check).await;
        allow(false);
        assert_eq!(probe(check).await.status(), StatusCode::FORBIDDEN);
        assert_eq!(probe("1").await.status(), StatusCode::OK);
        let proof: Value = serde_json::from_slice(
            &axum::body::to_bytes(response.into_body(), 4096)
                .await
                .unwrap(),
        )
        .unwrap();
        let key = UnparsedPublicKey::new(
            &ED25519,
            URL_SAFE_NO_PAD
                .decode(hints["identity_key"].as_str().unwrap())
                .unwrap(),
        );
        let signature = URL_SAFE_NO_PAD
            .decode(proof["signature"].as_str().unwrap())
            .unwrap();
        let message = |host: &str| {
            format!(
                "hexbot-identity-v1\n{}.{check}\n{host}\n{nonce}",
                hints["id"].as_str().unwrap()
            )
        };
        key.verify(message("192.168.1.2:9119").as_bytes(), &signature)
            .unwrap();
        assert!(
            key.verify(message("192.168.1.3:9119").as_bytes(), &signature)
                .is_err()
        );
    }

    #[tokio::test]
    async fn daemon_identity_is_tied_to_the_home_and_local_process() {
        let (_home, app) = connect_fixture();
        let host = |value: &str| {
            let mut headers = HeaderMap::new();
            headers.insert("host", value.parse().unwrap());
            headers
        };
        let local = || Some(Extension(ConnectInfo("127.0.0.1:1234".parse().unwrap())));
        let response = daemon_identity(State(app.clone()), local(), host("127.0.0.1:9119")).await;
        assert_eq!(response.status(), StatusCode::OK);
        let bytes = axum::body::to_bytes(response.into_body(), 4096)
            .await
            .unwrap();
        let identity: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(identity["install_id"], app.install_id().unwrap());
        assert_eq!(identity["pid"], std::process::id());
        for peer in [
            None,
            Some(Extension(ConnectInfo("192.168.1.2:1234".parse().unwrap()))),
        ] {
            assert_eq!(
                daemon_identity(State(app.clone()), peer, host("127.0.0.1:9119"))
                    .await
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        // cloudflared connects from loopback but forwards the tunnel hostname.
        for value in ["owl.hexbot.app", "owl.hexbot.app:443", "example.com", ""] {
            let headers = if value.is_empty() {
                HeaderMap::new()
            } else {
                host(value)
            };
            assert_eq!(
                daemon_identity(State(app.clone()), local(), headers)
                    .await
                    .status(),
                StatusCode::FORBIDDEN
            );
        }
        for value in ["localhost:9119", "[::1]:9119"] {
            assert_eq!(
                daemon_identity(State(app.clone()), local(), host(value))
                    .await
                    .status(),
                StatusCode::OK
            );
        }
    }

    #[test]
    fn cookies_use_public_https_from_lan_and_trust_connect_only_on_loopback() {
        let (home, app) = connect_fixture();
        let mut headers = HeaderMap::new();
        let local = Some("127.0.0.1:4000".parse().unwrap());
        let remote = Some("192.168.1.2:4000".parse().unwrap());
        headers.insert("host", "localhost:9119".parse().unwrap());
        headers.insert("x-forwarded-proto", "https".parse().unwrap());
        for peer in [None, local, remote] {
            assert!(!secure_request(&app, &headers, peer));
            let cookie = session_cookie(&app, &headers, peer, "fixture");
            assert!(
                cookie
                    .to_str()
                    .unwrap()
                    .starts_with(&format!("{}=", cookie_name(&app)))
            );
            assert!(!cookie.to_str().unwrap().contains("; Secure"));
        }
        headers.insert("host", "OWL.HEXBOT.APP:443".parse().unwrap());
        assert!(secure_request(&app, &headers, local));
        assert!(!secure_request(&app, &headers, remote));
        assert!(
            session_cookie(&app, &headers, local, "fixture")
                .to_str()
                .unwrap()
                .starts_with("__Host-hermes_session_at=")
        );
        common::write_config(
            home.path(),
            &json!({"dashboard":{"public_url":"https://public.test:8443"}}),
        )
        .unwrap();
        headers.insert("host", "public.test:8443".parse().unwrap());
        assert!(secure_request(&app, &headers, local));
        for peer in [None, local, remote] {
            assert!(secure_request(&app, &headers, peer));
            let cookie = session_cookie(&app, &headers, peer, "fixture");
            assert!(
                cookie
                    .to_str()
                    .unwrap()
                    .starts_with("__Host-hermes_session_at=")
            );
            assert!(cookie.to_str().unwrap().contains("; Secure"));
        }
        headers.insert("host", "unconfigured.test".parse().unwrap());
        assert!(!secure_request(&app, &headers, local));
    }
    #[test]
    fn install_identity_preserves_legacy_and_early_native_files() {
        for legacy in [true, false] {
            let home = tempfile::tempdir().unwrap();
            // The files are there before the daemon starts, which reads them.
            let name = if legacy { "install_id" } else { "install-id" };
            std::fs::write(home.path().join(name), "0123456789abcdef0123456789abcdef\n").unwrap();
            if legacy {
                std::fs::write(home.path().join("install-id"), "different-native-id").unwrap();
            }
            let app = App::new(
                home.path().into(),
                "127.0.0.1:9119".parse().unwrap(),
                "unused".into(),
                None,
            )
            .unwrap();
            assert_eq!(
                app.install_id().unwrap(),
                "0123456789abcdef0123456789abcdef"
            );
            assert_eq!(
                std::fs::read_to_string(home.path().join("install_id"))
                    .unwrap()
                    .trim(),
                app.install_id().unwrap()
            );
        }
        let home = tempfile::tempdir().unwrap();
        let app = App::new(
            home.path().into(),
            "127.0.0.1:9119".parse().unwrap(),
            "unused".into(),
            None,
        )
        .unwrap();
        let tasks: Vec<_> = (0..8)
            .map(|_| {
                let app = app.clone();
                std::thread::spawn(move || app.install_id().unwrap())
            })
            .collect();
        let ids: std::collections::HashSet<_> =
            tasks.into_iter().map(|t| t.join().unwrap()).collect();
        assert_eq!(ids.len(), 1);
        assert!(home.path().join("install_id").is_file());
    }
    #[tokio::test]
    async fn connect_reuses_an_existing_browser_session_before_starting_pkce() {
        let (home, app) = connect_fixture();
        let code = auth::new_code(home.path(), "local").unwrap();
        let browser = auth::redeem_code_from(
            home.path(),
            code["code"].as_str().unwrap(),
            "Chrome",
            "connect",
            "fixture",
            None,
        )
        .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert("host", "owl.hexbot.app".parse().unwrap());
        let params = HashMap::from([
            ("provider".into(), "connect".into()),
            ("next".into(), "/rooms?x=1".into()),
        ]);
        headers.insert("sec-fetch-site", "cross-site".parse().unwrap());
        let landing = browser_login(
            State(app.clone()),
            None,
            headers.clone(),
            Query(params.clone()),
        )
        .await;
        assert_eq!(landing.status(), 200);
        assert!(app.logins.lock().unwrap().is_empty());
        headers.insert("sec-fetch-site", "same-origin".parse().unwrap());
        headers.insert(
            "cookie",
            format!(
                "__Host-hermes_session_at={}",
                browser["device_token"].as_str().unwrap()
            )
            .parse()
            .unwrap(),
        );
        let resume = browser_login(
            State(app.clone()),
            None,
            headers.clone(),
            Query(params.clone()),
        )
        .await;
        assert_eq!(resume.headers()["location"], "/rooms?x=1");
        assert!(app.logins.lock().unwrap().is_empty());
        auth::call(
            home.path(),
            "local",
            "hexbot.devices.revoke",
            &json!({"id":browser["device_id"]}),
        )
        .unwrap()
        .unwrap();
        let login = browser_login(State(app.clone()), None, headers, Query(params)).await;
        assert!(login.headers().contains_key("set-cookie"));
        assert_eq!(app.logins.lock().unwrap().len(), 1);
    }
    #[tokio::test]
    async fn lan_signin_redirects_before_setting_cookie_and_tunnel_logins_are_bounded() {
        let (_home, app) = connect_fixture();
        let mut headers = HeaderMap::new();
        headers.insert("host", "localhost:9119".parse().unwrap());
        let params = HashMap::from([
            ("provider".into(), "connect".into()),
            ("next".into(), "/rooms?x=1".into()),
        ]);
        let response = browser_login(
            State(app.clone()),
            None,
            headers.clone(),
            Query(params.clone()),
        )
        .await;
        assert!(
            response.headers()["location"]
                .to_str()
                .unwrap()
                .starts_with("https://owl.hexbot.app/auth/login?")
        );
        assert!(!response.headers().contains_key("set-cookie"));
        assert!(app.logins.lock().unwrap().is_empty());
        headers.insert("host", "owl.hexbot.app".parse().unwrap());
        headers.insert("cf-connecting-ip", "2001:db8::1".parse().unwrap());
        for _ in 0..8 {
            let response = browser_login(
                State(app.clone()),
                Some(Extension(ConnectInfo("127.0.0.1:4000".parse().unwrap()))),
                headers.clone(),
                Query(params.clone()),
            )
            .await;
            assert!(response.headers().contains_key("set-cookie"));
        }
        headers.insert("cf-connecting-ip", "2001:db8::2".parse().unwrap());
        let response = browser_login(
            State(app.clone()),
            Some(Extension(ConnectInfo("127.0.0.1:4000".parse().unwrap()))),
            headers,
            Query(params),
        )
        .await;
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(app.logins.lock().unwrap().len(), 8);
    }
    #[test]
    fn tunnel_client_keys_trust_only_local_tunnel_requests_and_group_ipv6() {
        let (_home, app) = connect_fixture();
        let mut headers = HeaderMap::new();
        headers.insert("host", "owl.hexbot.app".parse().unwrap());
        headers.insert(
            "cf-connecting-ip",
            "2001:db8:abcd:1234::1234".parse().unwrap(),
        );
        let key = |peer: &str, headers: &HeaderMap| {
            client_address(
                &app,
                Some(Extension(ConnectInfo(peer.parse().unwrap()))),
                headers,
            )
        };
        assert_eq!(key("127.0.0.1:4000", &headers), "2001:db8:abcd:1234::/64");
        assert_eq!(key("192.168.1.2:4000", &headers), "192.168.1.2");
        headers.insert("host", "localhost:9119".parse().unwrap());
        assert_eq!(key("127.0.0.1:4000", &headers), "127.0.0.1");
    }
    #[test]
    fn callback_state_expiry_single_use_and_safe_redirects() {
        let home = tempfile::tempdir().unwrap();
        let app = App::new(
            home.path().to_owned(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        let mut headers = HeaderMap::new();
        headers.insert(
            "cookie",
            "hermes_session_pkce=state.verifier".parse().unwrap(),
        );
        let login = |expires| BrowserLogin {
            client: "test".into(),
            verifier: "verifier".into(),
            next: "/rooms".into(),
            expires,
            redirect_uri: "https://fixture.test/auth/callback".into(),
        };
        app.logins
            .lock()
            .unwrap()
            .insert("state".into(), login(common::now() + 60.));
        assert!(take_browser_login(&app, &headers, "wrong").is_err());
        headers.insert("cookie", "hermes_session_pkce=state.wrong".parse().unwrap());
        assert!(take_browser_login(&app, &headers, "state").is_err());
        headers.insert(
            "cookie",
            "hermes_session_pkce=state.verifier".parse().unwrap(),
        );
        assert_eq!(
            take_browser_login(&app, &headers, "state").unwrap().next,
            "/rooms"
        );
        assert!(take_browser_login(&app, &headers, "state").is_err());
        app.logins
            .lock()
            .unwrap()
            .insert("state".into(), login(common::now() - 1.));
        assert!(take_browser_login(&app, &headers, "state").is_err());
        for next in [
            "//evil.test",
            "https://evil.test",
            "/\\evil.test",
            "/\r\nLocation: evil",
        ] {
            assert_eq!(safe_next(next), "/");
        }
        assert_eq!(safe_next("/rooms?tab=recent"), "/rooms?tab=recent");
    }
    #[test]
    fn reads_all_cookie_names_and_rejects_unrelated_local_origins() {
        let home = tempfile::tempdir().unwrap();
        let app = App::new(
            home.path().to_owned(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        let mut headers = HeaderMap::new();
        for name in [
            "hermes_session_at_9119",
            "hermes_session_at",
            "__Secure-hermes_session_at",
            "__Host-hermes_session_at",
        ] {
            headers.insert("cookie", format!("{name}=credential").parse().unwrap());
            assert_eq!(cookie(&app, &headers).as_deref(), Some("credential"));
        }
        // Another daemon's cookie on the same host is not this daemon's session.
        headers.insert(
            "cookie",
            "hermes_session_at_9120=credential".parse().unwrap(),
        );
        assert_eq!(cookie(&app, &headers), None);
        headers.insert("host", "127.0.0.1:9119".parse().unwrap());
        for origin in [
            "http://localhost:1111",
            "http://127.0.0.1:1111",
            "https://attacker.test",
        ] {
            headers.insert("origin", origin.parse().unwrap());
            assert!(!valid_origin(&app, &headers));
        }
        for origin in [
            "http://127.0.0.1:9119",
            "http://localhost:9119",
            "hexbot-app://app",
        ] {
            headers.insert("origin", origin.parse().unwrap());
            assert!(valid_origin(&app, &headers));
        }
    }
    #[test]
    fn buffered_computer_frames_drop_on_detach_and_close_on_revocation() {
        let home = tempfile::tempdir().unwrap();
        let app = App::new(
            home.path().to_owned(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        let owner = "local";
        let code = auth::new_code(home.path(), owner).unwrap();
        let paired = auth::redeem_code_from(
            home.path(),
            code["code"].as_str().unwrap(),
            "Laptop",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let token = paired["device_token"].as_str().unwrap();
        let device_id = paired["device_id"].as_str().unwrap();
        let connection_id = crate::machines::connection_id();
        let mut revoked_rx =
            crate::machines::register_revoke_signal(home.path(), device_id, connection_id);
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        crate::machines::attach(
            home.path(),
            owner,
            device_id,
            connection_id,
            tx,
            &json!({"terminal": true, "desktop": true}),
        )
        .unwrap();
        let _p1 = crate::machines::insert_pending_for_test(
            home.path(),
            device_id,
            connection_id,
            "r1",
            Some("owl"),
            "terminal",
        );
        let _p2 = crate::machines::insert_pending_for_test(
            home.path(),
            device_id,
            connection_id,
            "r2",
            Some("owl"),
            "desktop",
        );
        let _p3 = crate::machines::insert_pending_for_test(
            home.path(),
            device_id,
            connection_id,
            "r4",
            Some("fox"),
            "desktop",
        );
        let term = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":"r1"}}});
        let desk = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"desktop","request_id":"r2"}}});
        let fox_desk = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"desktop","request_id":"r4"}}});
        let cancel = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"cancel","request_id":"r3"}}});
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &term),
            ComputerFrameAction::Send(Some(_))
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &desk),
            ComputerFrameAction::Send(Some(_))
        ));
        // Revoking a bot's computer grant cancels its queued terminal & desktop
        // requests immediately while leaving other bots' requests live.
        crate::machines::set(
            home.path(),
            &format!("device:{device_id}"),
            "terminal",
            "owl",
            false,
        )
        .unwrap();
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &term),
            ComputerFrameAction::Drop
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &desk),
            ComputerFrameAction::Drop
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &fox_desk),
            ComputerFrameAction::Send(Some(_))
        ));
        // Changing approval_mode invalidates queued requests admitted under the
        // older approval mode (e.g. Bypass -> Manual) before delivery.
        let _p4 = crate::machines::insert_pending_for_test(
            home.path(),
            device_id,
            connection_id,
            "r5",
            Some("fox"),
            "terminal",
        );
        let fox_term = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":"r5"}}});
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &fox_term),
            ComputerFrameAction::Send(Some(_))
        ));
        crate::computers::bump_global_approval_epoch(home.path());
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &fox_term),
            ComputerFrameAction::Drop
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &fox_desk),
            ComputerFrameAction::Drop
        ));
        // Switching a room's approval mode to Manual via `hexbot.rooms.update`
        // invalidates queued paired-device requests for that room while leaving
        // requests from other rooms live.
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT OR IGNORE INTO bots(name,owner_id) VALUES('owl','local'),('fox','local');",
            )
            .unwrap();
        let room_a = rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.create",
            &json!({"name": "Alpha", "bots": ["fox"], "approval_mode": "off"}),
        )
        .unwrap()
        .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let room_b = rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.create",
            &json!({"name": "Beta", "bots": ["fox"], "approval_mode": "off"}),
        )
        .unwrap()
        .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let _pr_a = crate::machines::insert_pending_full_for_test(
            home.path(),
            device_id,
            connection_id,
            "r_room_a",
            Some("fox"),
            Some(&room_a),
            "terminal",
            None,
        );
        let _pr_b = crate::machines::insert_pending_full_for_test(
            home.path(),
            device_id,
            connection_id,
            "r_room_b",
            Some("fox"),
            Some(&room_b),
            "desktop",
            None,
        );
        let room_a_frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":"r_room_a"}}});
        let room_b_frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"desktop","request_id":"r_room_b"}}});
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &room_a_frame),
            ComputerFrameAction::Send(Some(_))
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &room_b_frame),
            ComputerFrameAction::Send(Some(_))
        ));
        rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.update",
            &json!({"id": room_a, "approval_mode": "manual"}),
        )
        .unwrap()
        .unwrap();
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &room_a_frame),
            ComputerFrameAction::Drop
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &room_b_frame),
            ComputerFrameAction::Send(Some(_))
        ));
        // Removing a pending entry (timeout/completion) also drops buffered frames.
        crate::machines::remove_pending_for_test(home.path(), "r4");
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &fox_desk),
            ComputerFrameAction::Drop
        ));
        // Once detached (without revocation), cancel notifications still reach
        // the still-valid app.
        crate::machines::detach(home.path(), device_id, connection_id);
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &cancel),
            ComputerFrameAction::Send(None)
        ));
        assert!(revoked_rx.try_recv().is_err());
        // Once revoked, the socket revocation signal fires immediately and any
        // buffered frame returns CloseRevoked (sent with close code 4401).
        auth::call(
            home.path(),
            owner,
            "hexbot.devices.revoke",
            &json!({"id": device_id}),
        )
        .unwrap()
        .unwrap();
        assert!(
            revoked_rx.try_recv().is_ok(),
            "revocation must immediately fire the socket revocation signal"
        );
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &term),
            ComputerFrameAction::CloseRevoked
        ));
        assert!(matches!(
            check_computer_frame(&app, token, device_id, connection_id, &cancel),
            ComputerFrameAction::CloseRevoked
        ));
    }
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn backpressured_socket_send_aborts_without_flushing_on_revocation() {
        use futures_util::StreamExt;
        use std::pin::Pin;
        use std::task::{Context, Poll};
        use tokio_tungstenite::{
            WebSocketStream,
            tungstenite::{Message as WsMessage, protocol::Role},
        };
        struct FlushProbe<S> {
            inner: S,
            stalled: Option<tokio::sync::oneshot::Sender<()>>,
        }
        impl<S, M> futures_util::Sink<M> for FlushProbe<S>
        where
            S: futures_util::Sink<M> + Unpin,
        {
            type Error = S::Error;
            fn poll_ready(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                Pin::new(&mut self.inner).poll_ready(cx)
            }
            fn start_send(
                mut self: Pin<&mut Self>,
                item: M,
            ) -> std::result::Result<(), Self::Error> {
                Pin::new(&mut self.inner).start_send(item)
            }
            fn poll_flush(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                let res = Pin::new(&mut self.inner).poll_flush(cx);
                if res.is_pending()
                    && let Some(tx) = self.stalled.take()
                {
                    let _ = tx.send(());
                }
                res
            }
            fn poll_close(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                Pin::new(&mut self.inner).poll_close(cx)
            }
        }

        let home = tempfile::tempdir().unwrap();
        let home_path = home.path().to_owned();
        // 1. Device revocation under 64-byte duplex transport backpressure.
        let (client_io, server_io) = tokio::io::duplex(64);
        let server_ws = WebSocketStream::from_raw_socket(server_io, Role::Server, None).await;
        let mut client_ws = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let (stalled_tx1, stalled_rx1) = tokio::sync::oneshot::channel();
        let mut probe1 = FlushProbe {
            inner: server_ws,
            stalled: Some(stalled_tx1),
        };
        let (revoked_tx, mut revoked_rx) = tokio::sync::oneshot::channel();
        let big_payload = "x".repeat(16 * 1024);
        let h1 = home_path.clone();
        let server_task = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h1,
                &mut probe1,
                WsMessage::Text(big_payload.into()),
                &mut revoked_rx,
                None,
                || true,
            )
            .await;
            assert_eq!(outcome, SendOutcome::AbortConnection);
        });
        stalled_rx1.await.unwrap();
        let _ = revoked_tx.send(());
        tokio::time::timeout(Duration::from_secs(5), server_task)
            .await
            .expect("revoked backpressured send did not abort")
            .unwrap();
        while let Some(item) = client_ws.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!(
                    "revoked backpressured request was flushed to client ({} bytes)",
                    text.len()
                );
            }
        }

        // 2. Per-request cancellation (grant removal or approval-mode change)
        //    while Tungstenite is backpressured MUST also abort and drop the
        //    socket without flushing the buffered request frame.
        let (client_io2, server_io2) = tokio::io::duplex(64);
        let server_ws2 = WebSocketStream::from_raw_socket(server_io2, Role::Server, None).await;
        let mut client_ws2 = WebSocketStream::from_raw_socket(client_io2, Role::Client, None).await;
        let (stalled_tx2, stalled_rx2) = tokio::sync::oneshot::channel();
        let mut probe2 = FlushProbe {
            inner: server_ws2,
            stalled: Some(stalled_tx2),
        };
        let (_revoked_tx2, mut revoked_rx2) = tokio::sync::oneshot::channel();
        let cancel_notify = Arc::new(tokio::sync::Notify::new());
        let live = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let cancel_send = cancel_notify.clone();
        let live_send = live.clone();
        let big_payload2 = "y".repeat(16 * 1024);
        let h2 = home_path.clone();
        let server_task2 = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h2,
                &mut probe2,
                WsMessage::Text(big_payload2.into()),
                &mut revoked_rx2,
                Some(cancel_send),
                || live_send.load(std::sync::atomic::Ordering::Acquire),
            )
            .await;
            assert_eq!(outcome, SendOutcome::AbortConnection);
        });
        stalled_rx2.await.unwrap();
        {
            let _crit = crate::computers::dispatch_critical(&home_path);
            live.store(false, std::sync::atomic::Ordering::Release);
            cancel_notify.notify_waiters();
        }
        tokio::time::timeout(Duration::from_secs(5), server_task2)
            .await
            .expect("cancelled backpressured send did not abort")
            .unwrap();
        while let Some(item) = client_ws2.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!(
                    "cancelled backpressured request was flushed to client ({} bytes)",
                    text.len()
                );
            }
        }

        // 3. Direct Stop intent serialized with `dispatch_critical` beats even
        //    an immediately-writable socket before `start_send`, returning
        //    `DroppedBeforeBuffer` without sending any bytes.
        let app = App::new(
            home.path().to_owned(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        let owner = "local";
        let code = auth::new_code(home.path(), owner).unwrap();
        let paired = auth::redeem_code_from(
            home.path(),
            code["code"].as_str().unwrap(),
            "Laptop",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let device_id = paired["device_id"].as_str().unwrap().to_owned();
        let connection_id = crate::machines::connection_id();
        let (ep_tx, _ep_rx) = tokio::sync::mpsc::unbounded_channel();
        crate::machines::attach(
            home.path(),
            owner,
            &device_id,
            connection_id,
            ep_tx,
            &json!({"terminal": true, "desktop": true}),
        )
        .unwrap();
        let stopped_flag = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_check: crate::computers::Check = {
            let flag = stopped_flag.clone();
            Arc::new(move || {
                if flag.load(std::sync::atomic::Ordering::Acquire) {
                    Err(Error::new(5201, "stopped"))
                } else {
                    Ok(())
                }
            })
        };
        let _p_stop1 = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_stop_fast",
            Some("owl"),
            None,
            "desktop",
            Some(stop_check.clone()),
        );
        let cancel1 = crate::machines::request_cancel_signal(
            home.path(),
            &device_id,
            connection_id,
            "r_stop_fast",
        )
        .unwrap();
        let (client_io3, server_io3) = tokio::io::duplex(4096);
        let mut server_ws3 = WebSocketStream::from_raw_socket(server_io3, Role::Server, None).await;
        let mut client_ws3 = WebSocketStream::from_raw_socket(client_io3, Role::Client, None).await;
        let (_revoked_tx3, mut revoked_rx3) = tokio::sync::oneshot::channel();
        // Hold `dispatch_critical` while the sender enters `poll_fn`, publish
        // Stop intent BEFORE releasing `dispatch_critical` (never touching any
        // `watch::Sender` or dialog state), then release `dispatch_critical`.
        let entered_rx = arm_send_before_critical(&home_path);
        let crit = crate::computers::dispatch_critical(&home_path);
        let h3 = home_path.clone();
        let dev3 = device_id.clone();
        let server_task3 = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h3,
                &mut server_ws3,
                WsMessage::Text("immediate-action".into()),
                &mut revoked_rx3,
                Some(cancel1),
                || crate::machines::is_request_live(&h3, &dev3, connection_id, "r_stop_fast"),
            )
            .await;
            assert_eq!(outcome, SendOutcome::DroppedBeforeBuffer);
            drop(server_ws3);
        });
        // Wait deterministically until the sender has registered all three
        // cancellation wakers (`Pending`) and is about to acquire
        // `dispatch_critical`, then publish Stop intent before releasing it.
        entered_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("sender did not register wakers before dispatch_critical");
        stopped_flag.store(true, std::sync::atomic::Ordering::Release);
        drop(crit);
        crate::computers::notify_stop(&home_path);
        tokio::time::timeout(Duration::from_secs(5), server_task3)
            .await
            .expect("stop-intent immediate send did not drop")
            .unwrap();
        while let Some(item) = client_ws3.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!("stopped immediate request reached client ({text})");
            }
        }

        // 4. Direct Stop intent (`computers::notify_stop`) while Tungstenite is
        //    backpressured mid-flush MUST wake and abort immediately even before
        //    dialog cleanup / `watch::Sender` runs.
        let stopped_flag2 = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let stop_check2: crate::computers::Check = {
            let flag = stopped_flag2.clone();
            Arc::new(move || {
                if flag.load(std::sync::atomic::Ordering::Acquire) {
                    Err(Error::new(5201, "stopped"))
                } else {
                    Ok(())
                }
            })
        };
        let _p_stop2 = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_stop_bp",
            Some("owl"),
            None,
            "desktop",
            Some(stop_check2),
        );
        let cancel2 = crate::machines::request_cancel_signal(
            home.path(),
            &device_id,
            connection_id,
            "r_stop_bp",
        )
        .unwrap();
        let (client_io4, server_io4) = tokio::io::duplex(64);
        let server_ws4 = WebSocketStream::from_raw_socket(server_io4, Role::Server, None).await;
        let mut client_ws4 = WebSocketStream::from_raw_socket(client_io4, Role::Client, None).await;
        let (stalled_tx4, stalled_rx4) = tokio::sync::oneshot::channel();
        let mut probe4 = FlushProbe {
            inner: server_ws4,
            stalled: Some(stalled_tx4),
        };
        let (_revoked_tx4, mut revoked_rx4) = tokio::sync::oneshot::channel();
        let big_payload4 = "z".repeat(16 * 1024);
        let h4 = home_path.clone();
        let dev4 = device_id.clone();
        let server_task4 = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h4,
                &mut probe4,
                WsMessage::Text(big_payload4.into()),
                &mut revoked_rx4,
                Some(cancel2),
                || crate::machines::is_request_live(&h4, &dev4, connection_id, "r_stop_bp"),
            )
            .await;
            assert_eq!(outcome, SendOutcome::AbortConnection);
        });
        stalled_rx4.await.unwrap();
        {
            let _crit = crate::computers::dispatch_critical(&home_path);
            stopped_flag2.store(true, std::sync::atomic::Ordering::Release);
        }
        crate::computers::notify_stop(&home_path);
        tokio::time::timeout(Duration::from_secs(5), server_task4)
            .await
            .expect("stop-intent backpressured send did not abort")
            .unwrap();
        while let Some(item) = client_ws4.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!(
                    "stop-intent backpressured request was flushed to client ({} bytes)",
                    text.len()
                );
            }
        }
        drop(app);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn rpc_policy_and_revoke_fence_paired_device_before_commit() {
        use futures_util::StreamExt;
        use std::pin::Pin;
        use std::sync::atomic::{AtomicUsize, Ordering};
        use std::task::{Context, Poll};
        use tokio::io::{AsyncRead, AsyncWrite, ReadBuf};
        use tokio_tungstenite::{
            WebSocketStream,
            tungstenite::{Message as WsMessage, protocol::Role},
        };
        struct CountingIo<T> {
            inner: T,
            written: Arc<AtomicUsize>,
        }
        impl<T: AsyncRead + Unpin> AsyncRead for CountingIo<T> {
            fn poll_read(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &mut ReadBuf<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_read(cx, buf)
            }
        }
        impl<T: AsyncWrite + Unpin> AsyncWrite for CountingIo<T> {
            fn poll_write(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
                buf: &[u8],
            ) -> Poll<std::io::Result<usize>> {
                let res = Pin::new(&mut self.inner).poll_write(cx, buf);
                if let Poll::Ready(Ok(n)) = res {
                    self.written.fetch_add(n, Ordering::AcqRel);
                }
                res
            }
            fn poll_flush(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_flush(cx)
            }
            fn poll_shutdown(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::io::Result<()>> {
                Pin::new(&mut self.inner).poll_shutdown(cx)
            }
        }
        struct FlushProbe<S> {
            inner: S,
            stalled: Option<tokio::sync::oneshot::Sender<()>>,
        }
        impl<S, M> futures_util::Sink<M> for FlushProbe<S>
        where
            S: futures_util::Sink<M> + Unpin,
        {
            type Error = S::Error;
            fn poll_ready(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                Pin::new(&mut self.inner).poll_ready(cx)
            }
            fn start_send(
                mut self: Pin<&mut Self>,
                item: M,
            ) -> std::result::Result<(), Self::Error> {
                Pin::new(&mut self.inner).start_send(item)
            }
            fn poll_flush(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                let res = Pin::new(&mut self.inner).poll_flush(cx);
                if res.is_pending()
                    && let Some(tx) = self.stalled.take()
                {
                    let _ = tx.send(());
                }
                res
            }
            fn poll_close(
                mut self: Pin<&mut Self>,
                cx: &mut Context<'_>,
            ) -> Poll<std::result::Result<(), Self::Error>> {
                Pin::new(&mut self.inner).poll_close(cx)
            }
        }

        let home = tempfile::tempdir().unwrap();
        let app = Arc::new(
            App::new(
                home.path().to_owned(),
                "127.0.0.1:9119".parse().unwrap(),
                PathBuf::from("unused"),
                None,
            )
            .unwrap(),
        );
        let owner = "local";
        db::open(home.path())
            .unwrap()
            .execute_batch("INSERT OR IGNORE INTO bots(name,owner_id) VALUES('fox','local');")
            .unwrap();
        let room_a = app
            .call(
                owner,
                "hexbot.rooms.create",
                &json!({"name": "Alpha", "bots": ["fox"], "approval_mode": "off"}),
            )
            .await
            .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let room_default = app
            .call(
                owner,
                "hexbot.rooms.create",
                &json!({"name": "Default", "bots": ["fox"]}),
            )
            .await
            .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        // Register a room root session plus a child delegate and grandchild
        // delegate; `runtime::session_room_id` must walk `parent_session` to
        // the root so delegates inherit room approval invalidation.
        db::open(home.path())
            .unwrap()
            .execute(
                "INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES(?,'fox','room-root-1')",
                [&room_a],
            )
            .unwrap();
        let store = crate::runtime_store::open(home.path()).unwrap();
        store
            .execute_batch(
                "INSERT INTO native_sessions(stored_id,owner,bot,prompt,options) VALUES
                 ('room-root-1','local','fox','','{}'),
                 ('room-delegate-1','local','fox','','{\"parent_session\":\"room-root-1\"}'),
                 ('room-grandchild-1','local','fox','','{\"parent_session\":\"room-delegate-1\"}');",
            )
            .unwrap();
        let delegate_room =
            crate::runtime::session_room_id(home.path(), owner, "room-delegate-1").unwrap();
        assert_eq!(delegate_room.as_deref(), Some(room_a.as_str()));
        assert_eq!(
            crate::runtime::session_room_id(home.path(), owner, "room-grandchild-1")
                .unwrap()
                .as_deref(),
            Some(room_a.as_str())
        );

        let code = auth::new_code(home.path(), owner).unwrap();
        let paired = auth::redeem_code_from(
            home.path(),
            code["code"].as_str().unwrap(),
            "Laptop",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let device_id = paired["device_id"].as_str().unwrap().to_owned();
        let device_token = paired["device_token"].as_str().unwrap().to_owned();
        let connection_id = crate::machines::connection_id();
        let (ep_tx, _ep_rx) = tokio::sync::mpsc::unbounded_channel();
        crate::machines::attach(
            home.path(),
            owner,
            &device_id,
            connection_id,
            ep_tx,
            &json!({"terminal": true, "desktop": true}),
        )
        .unwrap();

        // 0. Renaming a room while resubmitting an unchanged `approval_mode`
        //    (including mobile's `"inherit"` for a NULL column or `"off"` for
        //    an `"off"` room) must NOT bump the room epoch or cancel requests.
        let _p_del = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_delegate",
            Some("fox"),
            delegate_room.as_deref(),
            "terminal",
            None,
        );
        let default_ep_before = crate::computers::room_approval_epoch(home.path(), &room_default);
        app.call(
            owner,
            "hexbot.rooms.update",
            &json!({"id": room_default, "name": "Default Renamed", "approval_mode": "inherit"}),
        )
        .await
        .unwrap();
        assert_eq!(
            crate::computers::room_approval_epoch(home.path(), &room_default),
            default_ep_before,
            "resubmitting inherit for a NULL room approval_mode must not bump epoch"
        );
        app.call(
            owner,
            "hexbot.rooms.update",
            &json!({"id": room_a, "name": "Alpha Renamed", "approval_mode": "off"}),
        )
        .await
        .unwrap();
        assert!(
            crate::machines::is_request_live(home.path(), &device_id, connection_id, "r_delegate"),
            "renaming a room with unchanged approval_mode must keep queued paired-device work live"
        );

        // 1. `hexbot.rooms.update` RPC must fence a backpressured paired-device
        //    frame from a room delegate BEFORE SQLite commits the room update,
        //    with zero additional transport bytes written after the fence.
        let cancel_del = crate::machines::request_cancel_signal(
            home.path(),
            &device_id,
            connection_id,
            "r_delegate",
        )
        .unwrap();
        let (client_io, server_io) = tokio::io::duplex(64);
        let written1 = Arc::new(AtomicUsize::new(0));
        let server_ws = WebSocketStream::from_raw_socket(
            CountingIo {
                inner: server_io,
                written: written1.clone(),
            },
            Role::Server,
            None,
        )
        .await;
        let mut client_ws = WebSocketStream::from_raw_socket(client_io, Role::Client, None).await;
        let (stalled_tx, stalled_rx) = tokio::sync::oneshot::channel();
        let mut probe = FlushProbe {
            inner: server_ws,
            stalled: Some(stalled_tx),
        };
        let (_rev_tx, mut rev_rx) = tokio::sync::oneshot::channel();
        let h1 = home.path().to_owned();
        let dev1 = device_id.clone();
        let send_task = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h1,
                &mut probe,
                WsMessage::Text("d".repeat(16 * 1024).into()),
                &mut rev_rx,
                Some(cancel_del),
                || crate::machines::is_request_live(&h1, &dev1, connection_id, "r_delegate"),
            )
            .await;
            assert_eq!(outcome, SendOutcome::AbortConnection);
        });
        stalled_rx.await.unwrap();
        // Wait for the stalled `poll_flush` to exit `dispatch_critical`, then
        // record exact transport bytes written before triggering the fence.
        drop(crate::computers::dispatch_critical(home.path()));
        let bytes_before_room_fence = written1.load(Ordering::Acquire);
        // Halt SQLite right before the room UPDATE commits: the fence must have
        // ALREADY aborted the buffered frame before SQLite could commit.
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER halt_room_update BEFORE UPDATE ON rooms
                 BEGIN
                   SELECT RAISE(ABORT, 'halt before room commit');
                 END;",
            )
            .unwrap();
        assert!(
            app.call(
                owner,
                "hexbot.rooms.update",
                &json!({"id": room_a, "approval_mode": "manual"}),
            )
            .await
            .is_err()
        );
        tokio::time::timeout(Duration::from_secs(5), send_task)
            .await
            .expect("hexbot.rooms.update did not fence backpressured delegate frame before commit")
            .unwrap();
        assert_eq!(
            written1.load(Ordering::Acquire),
            bytes_before_room_fence,
            "zero additional transport bytes may be written after room approval fence"
        );
        while let Some(item) = client_ws.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!(
                    "delegate frame flushed despite hexbot.rooms.update fence ({} bytes)",
                    text.len()
                );
            }
        }
        db::open(home.path())
            .unwrap()
            .execute_batch("DROP TRIGGER halt_room_update;")
            .unwrap();
        app.call(
            owner,
            "hexbot.rooms.update",
            &json!({"id": room_a, "approval_mode": "manual"}),
        )
        .await
        .unwrap();

        // 2. `hexbot.devices.revoke` RPC must fence a backpressured paired-device
        //    computer request BEFORE SQLite commits `revoked_at`, while NOT
        //    signalling `4401` on an idle still-paired socket if SQLite rolls
        //    back; once commit succeeds, `4401` fires immediately.
        let mut revoked_rx_idle =
            crate::machines::register_revoke_signal(home.path(), &device_id, connection_id);
        let _p_rev = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_revoke",
            Some("fox"),
            None,
            "terminal",
            None,
        );
        let cancel_rev = crate::machines::request_cancel_signal(
            home.path(),
            &device_id,
            connection_id,
            "r_revoke",
        )
        .unwrap();
        let (client_io2, server_io2) = tokio::io::duplex(64);
        let written2 = Arc::new(AtomicUsize::new(0));
        let server_ws2 = WebSocketStream::from_raw_socket(
            CountingIo {
                inner: server_io2,
                written: written2.clone(),
            },
            Role::Server,
            None,
        )
        .await;
        let mut client_ws2 = WebSocketStream::from_raw_socket(client_io2, Role::Client, None).await;
        let (stalled_tx2, stalled_rx2) = tokio::sync::oneshot::channel();
        let mut probe2 = FlushProbe {
            inner: server_ws2,
            stalled: Some(stalled_tx2),
        };
        let (_rev_tx2, mut rev_rx2) = tokio::sync::oneshot::channel();
        let h2 = home.path().to_owned();
        let dev2 = device_id.clone();
        let send_task2 = tokio::spawn(async move {
            let outcome = send_or_abort_on_cancel(
                &h2,
                &mut probe2,
                WsMessage::Text("r".repeat(16 * 1024).into()),
                &mut rev_rx2,
                Some(cancel_rev),
                || crate::machines::is_request_live(&h2, &dev2, connection_id, "r_revoke"),
            )
            .await;
            assert_eq!(outcome, SendOutcome::AbortConnection);
        });
        stalled_rx2.await.unwrap();
        drop(crate::computers::dispatch_critical(home.path()));
        let bytes_before_revoke_fence = written2.load(Ordering::Acquire);
        // Force `last_seen_at = 0` so a write-side `verify_token_with` would
        // have tried to `UPDATE devices` and tripped `halt_device_revoke`;
        // `check_computer_frame` must use read-only `lookup_token_with`.
        db::open(home.path())
            .unwrap()
            .execute("UPDATE devices SET last_seen_at=0 WHERE id=?", [&device_id])
            .unwrap();
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "CREATE TRIGGER halt_device_revoke BEFORE UPDATE ON devices
                 BEGIN
                   SELECT RAISE(ABORT, 'halt before device revoke commit');
                 END;",
            )
            .unwrap();
        assert!(
            app.call(owner, "hexbot.devices.revoke", &json!({"id": device_id}))
                .await
                .is_err()
        );
        tokio::time::timeout(Duration::from_secs(5), send_task2)
            .await
            .expect("hexbot.devices.revoke did not fence backpressured frame before commit")
            .unwrap();
        assert_eq!(
            written2.load(Ordering::Acquire),
            bytes_before_revoke_fence,
            "zero additional transport bytes may be written after device revoke fence"
        );
        assert!(
            matches!(
                revoked_rx_idle.try_recv(),
                Err(tokio::sync::oneshot::error::TryRecvError::Empty)
            ),
            "a rolled-back device revoke must leave the idle socket's revocation signal open and empty (neither fired nor closed)"
        );
        // After a rolled-back revoke, a fresh request MUST still be able to use
        // the exact same attachment (and read-only `check_computer_frame` must
        // succeed even while `UPDATE devices` is blocked by the trigger).
        let mut p_fresh = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_after_rollback",
            Some("fox"),
            None,
            "terminal",
            None,
        );
        let fresh_frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":"r_after_rollback"}}});
        assert!(
            matches!(
                check_computer_frame(&app, &device_token, &device_id, connection_id, &fresh_frame),
                ComputerFrameAction::Send(Some(_))
            ),
            "rolled-back revoke must keep the desktop attachment usable for fresh requests without hitting UPDATE devices"
        );
        assert!(
            !is_token_revoked_periodic(&app, &device_token),
            "periodic verifier must not treat a failed last_seen_at UPDATE as revocation (4401)"
        );
        while let Some(item) = client_ws2.next().await {
            if let Ok(WsMessage::Text(text)) = item {
                panic!(
                    "frame flushed despite hexbot.devices.revoke fence ({} bytes)",
                    text.len()
                );
            }
        }
        db::open(home.path())
            .unwrap()
            .execute_batch("DROP TRIGGER halt_device_revoke;")
            .unwrap();
        let revoked = app
            .call(owner, "hexbot.devices.revoke", &json!({"id": device_id}))
            .await
            .unwrap();
        assert_eq!(revoked["revoked"], true);
        assert!(
            revoked_rx_idle.try_recv().is_ok(),
            "committed device revoke must fire 4401 on the idle socket immediately"
        );
        assert!(
            is_token_revoked_periodic(&app, &device_token),
            "periodic verifier must return true once the device is durably revoked"
        );
        // 3. A transient database lookup error in `check_computer_frame` must
        //    return `DropError` (never `CloseRevoked` / `4401`) and fail only
        //    the single pending request cleanly; periodic verification must
        //    likewise refuse to treat SQLite errors as `4401`.
        let _ = p_fresh.try_recv();
        let mut p_err = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_lookup_err",
            Some("fox"),
            None,
            "terminal",
            None,
        );
        let err_frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":"r_lookup_err"}}});
        db::open(home.path())
            .unwrap()
            .execute_batch("DROP TABLE devices;")
            .unwrap();
        assert!(
            matches!(
                check_computer_frame(&app, &device_token, &device_id, connection_id, &err_frame),
                ComputerFrameAction::DropError
            ),
            "transient DB lookup error must return DropError rather than CloseRevoked (4401)"
        );
        assert!(
            !is_token_revoked_periodic(&app, &device_token),
            "periodic verifier must not treat a SQLite lookup error as revocation (4401)"
        );
        crate::machines::fail_request_on_error(
            home.path(),
            &device_id,
            connection_id,
            "r_lookup_err",
        );
        assert_eq!(
            p_err.try_recv().unwrap().unwrap_err().code,
            5200,
            "DropError must fail the waiting caller immediately"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn bot_delete_disconnect_still_completes_cleanup() {
        let home = tempfile::tempdir().unwrap();
        let app = Arc::new(
            App::new(
                home.path().to_owned(),
                "127.0.0.1:9119".parse().unwrap(),
                PathBuf::from("unused"),
                None,
            )
            .unwrap(),
        );
        let owner = "local";
        app.call(
            owner,
            "hexbot.bots.create",
            &json!({"name": "tempbot", "display_name": "Temp Bot"}),
        )
        .await
        .unwrap();
        // Hold `dispatch_gate` so the daemon-owned delete task finishes
        // `commit_bot_delete_inner` and parks at the `dispatch_gate` barrier,
        // then cancel the caller RPC task to simulate WebSocket disconnect.
        let mut events = app.events.subscribe();
        let probe = crate::computers::dispatch_probe(home.path());
        let seen_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let gate = crate::computers::dispatch_gate(home.path())
            .lock_owned()
            .await;
        let app_del = app.clone();
        let mut rpc_task = tokio::spawn(async move {
            app_del
                .call(owner, "hexbot.bots.delete", &json!({"name": "tempbot"}))
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_before {
                    break;
                }
                tokio::select! {
                    _ = notified => {}
                    early = &mut rpc_task => {
                        panic!("bot delete finished unexpectedly before dispatch_gate: {early:?}");
                    }
                }
            }
        })
        .await
        .expect("bot delete commit did not reach dispatch_gate in time");
        let journal: String = db::open(home.path())
            .unwrap()
            .query_row(
                "SELECT value FROM settings WHERE key='pending_bot_delete:tempbot'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            serde_json::from_str::<Value>(&journal).unwrap()["committed"],
            true,
            "bot delete commit must persist committed pending_bot_delete:tempbot before dispatch_gate"
        );
        // Disconnect the caller while `pending_bot_delete:tempbot` is still
        // present and parked behind `dispatch_gate`.
        rpc_task.abort();
        let _ = rpc_task.await;
        drop(gate);
        // Await the daemon-owned cleanup completion event with a bounded wait
        // (zero sleep polling) and verify the real journal row is gone.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(event) = events.recv().await
                    && let Some(frame) = event.frame_for(owner)
                    && frame["params"]["type"] == "hexbot.bots.changed"
                    && frame["params"]["payload"]["deleted"] == true
                    && frame["params"]["payload"]["name"] == "tempbot"
                {
                    break;
                }
            }
        })
        .await
        .expect("disconnected bot delete did not emit hexbot.bots.changed after cleanup");
        let pending_journal: i64 = db::open(home.path())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM settings WHERE key='pending_bot_delete:tempbot'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            pending_journal, 0,
            "disconnected bot delete must clear pending_bot_delete:tempbot"
        );
        app.call(
            owner,
            "hexbot.bots.create",
            &json!({"name": "tempbot", "display_name": "Temp Bot Reborn"}),
        )
        .await
        .unwrap();
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn section_delete_disconnect_rolls_back_retirement_on_catalog_failure() {
        let home = tempfile::tempdir().unwrap();
        let app = Arc::new(
            App::new(
                home.path().to_owned(),
                "127.0.0.1:9119".parse().unwrap(),
                PathBuf::from("unused"),
                None,
            )
            .unwrap(),
        );
        let owner = "local";
        app.call(
            owner,
            "hexbot.bots.create",
            &json!({"name": "tempbot", "display_name": "Temp Bot"}),
        )
        .await
        .unwrap();
        let section_id = "checkins-disconnect-test";
        let now = common::now();
        {
            let conn = db::open(home.path()).unwrap();
            conn.execute(
                "INSERT INTO sections(id,bot,title,owner_id,purpose,created_at,updated_at) VALUES (?,'tempbot','Check-ins',?,'checkins',?,?)",
                rusqlite::params![section_id, owner, now, now],
            )
            .unwrap();
            // Inject a catalog failure on DELETE so the rollback path runs.
            conn.execute_batch(
                "CREATE TRIGGER fail_section_delete BEFORE DELETE ON sections BEGIN SELECT RAISE(ABORT, 'injected section delete failure'); END;",
            )
            .unwrap();
        }
        // Hold a catalog write lock so `catalog::call("hexbot.sections.delete")`
        // blocks after `retire_for_delete` writes `native_deleted`.
        let lock_conn = db::open(home.path()).unwrap();
        lock_conn.execute_batch("BEGIN IMMEDIATE").unwrap();
        let retired = app.section_delete_retired.notified();
        tokio::pin!(retired);
        retired.as_mut().enable();
        let rolled_back = app.section_delete_rolled_back.notified();
        tokio::pin!(rolled_back);
        rolled_back.as_mut().enable();
        let app_del = app.clone();
        let rpc_task = tokio::spawn(async move {
            app_del
                .call(owner, "hexbot.sections.delete", &json!({"id": section_id}))
                .await
        });
        tokio::time::timeout(Duration::from_secs(5), retired)
            .await
            .expect("section delete did not reach retirement");
        let deleted_before: i64 = crate::runtime_store::open(home.path())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM native_deleted WHERE session_id=?",
                [section_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            deleted_before, 1,
            "retirement must record native_deleted before catalog delete"
        );
        // Simulate client WebSocket disconnect BEFORE releasing the catalog lock.
        rpc_task.abort();
        let _ = rpc_task.await;
        lock_conn.execute_batch("ROLLBACK").unwrap();
        drop(lock_conn);
        // The daemon-owned delete task must survive disconnect, hit the
        // injected catalog error, and roll back the runtime retirement claim.
        tokio::time::timeout(Duration::from_secs(5), rolled_back)
            .await
            .expect(
                "disconnected section delete did not roll back retirement after catalog failure",
            );
        let catalog_rows: i64 = db::open(home.path())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM sections WHERE id=?",
                [section_id],
                |r| r.get(0),
            )
            .unwrap();
        let deleted_after: i64 = crate::runtime_store::open(home.path())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM native_deleted WHERE session_id=?",
                [section_id],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(catalog_rows, 1, "section row must remain in catalog");
        assert_eq!(
            deleted_after, 0,
            "failed disconnected section delete must release native_deleted tombstone"
        );
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn vault_edit_disconnect_still_emits_changed_event() {
        let home = tempfile::tempdir().unwrap();
        let app = Arc::new(
            App::new(
                home.path().to_owned(),
                "127.0.0.1:9119".parse().unwrap(),
                PathBuf::from("unused"),
                None,
            )
            .unwrap(),
        );
        let owner = "local";
        let saved = app
            .call(
                owner,
                "hexbot.vault.save",
                &json!({"url": "https://vault.example", "username": "u", "password": "initial"}),
            )
            .await
            .unwrap();
        let id = saved["item"]["id"].as_str().unwrap().to_owned();
        let mut events = app.events.subscribe();
        let probe = crate::computers::dispatch_probe(home.path());
        let seen_before = probe.count.load(std::sync::atomic::Ordering::Acquire);

        let gate = crate::computers::dispatch_gate(home.path())
            .lock_owned()
            .await;
        let app_edit = app.clone();
        let id_edit = id.clone();
        let mut rpc_task = tokio::spawn(async move {
            app_edit
                .call(
                    owner,
                    "hexbot.vault.save",
                    &json!({"id": id_edit, "password": "rotated"}),
                )
                .await
        });
        // Wait until the Vault edit has staged its KDBX write and parked at
        // `dispatch_gate`, bounding the wait and reporting any early error.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_before {
                    break;
                }
                tokio::select! {
                    _ = notified => {}
                    early = &mut rpc_task => {
                        panic!("vault edit finished unexpectedly before dispatch_gate: {early:?}");
                    }
                }
            }
        })
        .await
        .expect("vault edit did not reach dispatch_gate in time");
        // Disconnect the caller WebSocket RPC while the blocking worker is
        // parked at `dispatch_gate`, then release `dispatch_gate`.
        rpc_task.abort();
        let _ = rpc_task.await;
        drop(gate);
        // The blocking worker still commits the edit AND MUST emit
        // `hexbot.vault.changed` so other open clients do not show stale data.
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                if let Ok(event) = events.recv().await
                    && let Some(frame) = event.frame_for(owner)
                    && frame["params"]["type"] == "hexbot.vault.changed"
                {
                    break;
                }
            }
        })
        .await
        .expect("disconnected vault edit committed without emitting hexbot.vault.changed");
        assert_eq!(
            crate::vault::secret(home.path(), owner, &id, "password").unwrap(),
            "rotated"
        );
    }

    #[tokio::test]
    async fn paired_device_approval_invalidation_respects_explicit_overrides() {
        let home = common::TestHome::new();
        let app = App::new(
            home.path().to_owned(),
            "127.0.0.1:9119".parse().unwrap(),
            PathBuf::from("unused"),
            None,
        )
        .unwrap();
        let owner = "local";
        let code = auth::new_code(home.path(), owner).unwrap();
        let paired = auth::redeem_code_from(
            home.path(),
            code["code"].as_str().unwrap(),
            "Laptop",
            "desktop",
            "127.0.0.1",
            None,
        )
        .unwrap();
        let token = paired["device_token"].as_str().unwrap().to_owned();
        let device_id = paired["device_id"].as_str().unwrap().to_owned();
        let connection_id = crate::machines::connection_id();
        let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
        crate::machines::attach(
            home.path(),
            owner,
            &device_id,
            connection_id,
            tx,
            &json!({"terminal": true, "desktop": true}),
        )
        .unwrap();
        for bot in ["owl", "fox"] {
            std::fs::create_dir_all(home.path().join("profiles").join(bot)).unwrap();
            std::fs::write(
                home.path().join("profiles").join(bot).join("config.yaml"),
                "model:\n  provider: openai\n  default: fixture\n",
            )
            .unwrap();
        }
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO bots(name,owner_id,approval_mode) VALUES('owl','local','inherit'),('fox','local','off');",
            )
            .unwrap();
        let room_explicit = rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.create",
            &json!({"name": "Explicit", "members": ["owl", "fox"], "approval_mode": "off"}),
        )
        .unwrap()
        .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();
        let room_inherit = rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.create",
            &json!({"name": "Inherit", "members": ["owl", "fox"]}),
        )
        .unwrap()
        .unwrap()["room"]["id"]
            .as_str()
            .unwrap()
            .to_owned();

        let _p_owl_chat = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_owl_chat",
            Some("owl"),
            None,
            "terminal",
            None,
        );
        let _p_fox_chat = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_fox_chat",
            Some("fox"),
            None,
            "terminal",
            None,
        );
        let _p_owl_explicit = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_owl_explicit",
            Some("owl"),
            Some(&room_explicit),
            "terminal",
            None,
        );
        let _p_fox_inherit = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_fox_inherit",
            Some("fox"),
            Some(&room_inherit),
            "terminal",
            None,
        );
        let _p_owl_inherit = crate::machines::insert_pending_full_for_test(
            home.path(),
            &device_id,
            connection_id,
            "r_owl_inherit",
            Some("owl"),
            Some(&room_inherit),
            "terminal",
            None,
        );

        let frame = |id: &str| json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","payload":{"kind":"terminal","request_id":id}}});
        let is_send = |id: &str| {
            matches!(
                check_computer_frame(&app, &token, &device_id, connection_id, &frame(id)),
                ComputerFrameAction::Send(Some(_))
            )
        };
        for id in [
            "r_owl_chat",
            "r_fox_chat",
            "r_owl_explicit",
            "r_fox_inherit",
            "r_owl_inherit",
        ] {
            assert!(is_send(id), "{id} should start live");
        }

        // 1. Changing the global default approval_mode cancels only requests
        //    that inherit the global setting (`owl` chat + `owl` in inheriting
        //    room) and preserves bots/rooms with explicit overrides.
        crate::settings::update(home.path(), owner, &json!({"approval_mode": "manual"})).unwrap();
        assert!(!is_send("r_owl_chat"), "inheriting bot must be cancelled");
        assert!(
            !is_send("r_owl_inherit"),
            "inheriting bot in inheriting room must be cancelled"
        );
        assert!(
            is_send("r_fox_chat"),
            "explicit bot override must survive global approval_mode change"
        );
        assert!(
            is_send("r_fox_inherit"),
            "explicit bot override in inheriting room must survive global change"
        );
        assert!(
            is_send("r_owl_explicit"),
            "explicit room override must survive global approval_mode change"
        );

        // 2. Changing `owl`'s per-bot override must NOT cancel `owl` running in
        //    a room with its own explicit override.
        crate::catalog::call(
            home.path(),
            owner,
            "hexbot.bots.update",
            &json!({"name": "owl", "approval_mode": "manual"}),
        )
        .unwrap()
        .unwrap();
        assert!(
            is_send("r_owl_explicit"),
            "explicit room override must survive bot approval_mode change"
        );

        // 3. Changing `fox`'s per-bot override cancels both `fox`'s chat and
        //    `fox` in the inheriting room.
        crate::catalog::call(
            home.path(),
            owner,
            "hexbot.bots.update",
            &json!({"name": "fox", "approval_mode": "manual"}),
        )
        .unwrap()
        .unwrap();
        assert!(!is_send("r_fox_chat"));
        assert!(!is_send("r_fox_inherit"));
        assert!(is_send("r_owl_explicit"));

        // 4. Changing the explicit room's approval_mode cancels its request.
        rooms::call(
            home.path(),
            owner,
            "hexbot.rooms.update",
            &json!({"id": room_explicit, "approval_mode": "manual"}),
        )
        .unwrap()
        .unwrap();
        assert!(!is_send("r_owl_explicit"));
    }
}
