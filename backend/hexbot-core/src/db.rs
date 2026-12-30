//! Compatible storage for the Hexbot-owned database, using an explicit home.

use std::{collections::BTreeMap, fs, io::Write, path::Path, time::Duration};

use rusqlite::{Connection, OptionalExtension, TransactionBehavior};

use crate::{Error, Result};

pub const SCHEMA_VERSION: i64 = 16;
/// Version 13 made a daemon one person's: earlier accounts fold into the owner.
const ONE_PERSON_VERSION: i64 = 13;

/// Native scheduler tables live in hexbot-runtime.db, separate from the legacy schema.
/// `native_resumes` holds what a stopping daemon cut off (`resume.rs`).
pub(crate) fn migrate_runtime(conn: &Connection) -> Result<()> {
    conn.execute_batch("CREATE TABLE IF NOT EXISTS native_jobs(id TEXT PRIMARY KEY,owner TEXT NOT NULL,bot TEXT NOT NULL,job_json TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS native_job_imports(bot TEXT PRIMARY KEY);
        CREATE TABLE IF NOT EXISTS native_resumes(kind TEXT NOT NULL,owner TEXT NOT NULL,bot TEXT NOT NULL,target TEXT NOT NULL,extra TEXT,created_at REAL NOT NULL,PRIMARY KEY(kind,bot,target));")?;
    Ok(())
}

const TABLES: &str = "
CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bots(name TEXT PRIMARY KEY, display_name TEXT, title TEXT,
 description TEXT, owner_id TEXT NOT NULL DEFAULT 'local', created_at REAL,
 updated_at REAL, last_activity_at REAL);
CREATE TABLE IF NOT EXISTS sections(id TEXT PRIMARY KEY, bot TEXT NOT NULL, title TEXT,
 owner_id TEXT NOT NULL DEFAULT 'local', created_at REAL, updated_at REAL,
 archived_at REAL, last_live_session_id TEXT);
CREATE TABLE IF NOT EXISTS devices(id TEXT PRIMARY KEY, name TEXT, platform TEXT,
 token_hash TEXT UNIQUE, owner_id TEXT NOT NULL DEFAULT 'local', created_at REAL,
 last_seen_at REAL, revoked_at REAL);
CREATE TABLE IF NOT EXISTS pairing_codes(code_hash TEXT PRIMARY KEY, created_at REAL,
 expires_at REAL, used_at REAL);
CREATE TABLE IF NOT EXISTS spent_grants(jti TEXT PRIMARY KEY, exp REAL NOT NULL);
CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS rooms(
 id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_id TEXT NOT NULL DEFAULT 'local',
 main_bot TEXT, approval_mode TEXT, limits_json TEXT NOT NULL DEFAULT '{}',
 created_at REAL, updated_at REAL, last_activity_at REAL, archived_at REAL);
CREATE TABLE IF NOT EXISTS room_members(
 room_id TEXT NOT NULL, member_kind TEXT NOT NULL CHECK(member_kind IN ('human','bot')),
 member_id TEXT NOT NULL, added_by TEXT, added_at REAL, left_at REAL,
 last_read_seq INTEGER NOT NULL DEFAULT 0,
 PRIMARY KEY(room_id,member_kind,member_id),
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS room_events(
 room_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
 actor_kind TEXT, actor_id TEXT, payload_json TEXT NOT NULL DEFAULT '{}', created_at REAL,
 PRIMARY KEY(room_id,seq), FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS room_sessions(
 room_id TEXT NOT NULL, bot TEXT NOT NULL, stored_session_id TEXT NOT NULL,
 live_session_id TEXT, PRIMARY KEY(room_id,bot),
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS room_turns(
 id TEXT PRIMARY KEY, room_id TEXT NOT NULL, bot TEXT NOT NULL, trigger_seq INTEGER NOT NULL,
 started_at REAL, finished_at REAL, status TEXT NOT NULL,
 input_tokens INTEGER NOT NULL DEFAULT 0, output_tokens INTEGER NOT NULL DEFAULT 0,
 cost_usd REAL NOT NULL DEFAULT 0,
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS bot_messages(
 id TEXT PRIMARY KEY, from_bot TEXT NOT NULL, to_bot TEXT NOT NULL,
 room_id TEXT, section_id TEXT, created_at REAL, text TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS dreams(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, room_id TEXT, started_at REAL NOT NULL,
 finished_at REAL, status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '');
-- Pinned rooms. A table of its own: older daemons insert rooms by position.
CREATE TABLE IF NOT EXISTS room_pins(
 room_id TEXT PRIMARY KEY, pinned_at REAL NOT NULL,
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS room_memory(
 room_id TEXT PRIMARY KEY, text TEXT NOT NULL DEFAULT '', updated_at REAL NOT NULL,
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
-- One row: the owner, id 'local'. role and limits_json are left from multi-user builds.
CREATE TABLE IF NOT EXISTS users(
 id TEXT PRIMARY KEY, display_name TEXT NOT NULL, role TEXT NOT NULL
 CHECK(role IN ('admin','member')), limits_json TEXT NOT NULL DEFAULT '{}',
 created_at REAL NOT NULL, disabled_at REAL);
CREATE TABLE IF NOT EXISTS bot_incidents(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, section_id TEXT, room_id TEXT, session_id TEXT,
 kind TEXT NOT NULL CHECK(kind IN ('connector_error','turn_failed')), connector TEXT,
 text TEXT NOT NULL DEFAULT '', created_at REAL NOT NULL, resolved_at REAL);
CREATE TABLE IF NOT EXISTS memory_proposals(
 id TEXT PRIMARY KEY, bot TEXT NOT NULL, owner_id TEXT NOT NULL, job_id TEXT NOT NULL,
 action TEXT NOT NULL, args_json TEXT NOT NULL DEFAULT '{}', created_at REAL NOT NULL,
 consumed_at REAL, consumed_by TEXT);
-- Heartbeats: each bot's run through its HEARTBEAT.md (heartbeat.rs).
CREATE TABLE IF NOT EXISTS heartbeats(
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, bot TEXT NOT NULL,
 kind TEXT NOT NULL CHECK(kind IN ('scheduled','manual')),
 started_at REAL NOT NULL, finished_at REAL, status TEXT NOT NULL,
 summary TEXT NOT NULL DEFAULT '', message_id TEXT);
-- What a heartbeat posted in its bot's chat. offered_at: first handed to the
-- chat's next turn; context_at: Pi took it into the chat's context (or the
-- second offer). Older daemons scheduled its phone push in push_due_at.
CREATE TABLE IF NOT EXISTS heartbeat_messages(
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, bot TEXT NOT NULL, section_id TEXT NOT NULL,
 heartbeat_id TEXT, text TEXT NOT NULL, created_at REAL NOT NULL, offered_at REAL, context_at REAL,
 push_due_at REAL);
-- Each reply, heartbeat or job message has its own delivery and retry list.
CREATE TABLE IF NOT EXISTS chat_pushes(
 section_id TEXT NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
 message_id TEXT NOT NULL, created_at REAL NOT NULL, due_at REAL NOT NULL,
 pending_devices TEXT, PRIMARY KEY(section_id,message_id));
-- Keep the pending alert tied to the exact room event, just as a chat
-- alert belongs to its section.
CREATE TABLE IF NOT EXISTS room_pushes(
 room_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at REAL NOT NULL,
 due_at REAL NOT NULL, pending_devices TEXT, notification TEXT NOT NULL,
 PRIMARY KEY(room_id,seq),
 FOREIGN KEY(room_id,seq) REFERENCES room_events(room_id,seq) ON DELETE CASCADE);
-- Reactions: one emoji on a message in a bot's chat (reactions.rs). by_bot is
-- the bot that left it, '' for the user. offered counts the times a user's
-- reaction was handed to the chat's next turn; noted_at: Pi took it.
CREATE TABLE IF NOT EXISTS message_reactions(
 section_id TEXT NOT NULL, message_id TEXT NOT NULL, by_bot TEXT NOT NULL DEFAULT '',
 emoji TEXT NOT NULL, owner_id TEXT NOT NULL, created_at REAL NOT NULL,
 offered INTEGER NOT NULL DEFAULT 0, noted_at REAL,
 PRIMARY KEY(section_id, message_id, by_bot));
-- Discord (discord.rs): each bot's own Discord app, the channels that became
-- rooms (posted_seq: the last room event the outbox handled), and which
-- Discord message is which room event (bot: the bot that posted it, NULL for people).
CREATE TABLE IF NOT EXISTS discord_bots(
 bot TEXT PRIMARY KEY, owner_id TEXT NOT NULL, application_id TEXT NOT NULL, user_id TEXT,
 username TEXT, status TEXT NOT NULL DEFAULT 'connecting', error TEXT, connected_at REAL,
 updated_at REAL);
CREATE TABLE IF NOT EXISTS discord_channels(
 channel_id TEXT PRIMARY KEY, guild_id TEXT NOT NULL, room_id TEXT NOT NULL UNIQUE,
 guild_name TEXT, channel_name TEXT, posted_seq INTEGER NOT NULL DEFAULT 0,
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE TABLE IF NOT EXISTS discord_messages(
 message_id TEXT PRIMARY KEY, room_id TEXT NOT NULL, seq INTEGER, bot TEXT,
 FOREIGN KEY(room_id) REFERENCES rooms(id) ON DELETE CASCADE);
CREATE INDEX IF NOT EXISTS idx_discord_messages_room_seq ON discord_messages(room_id,seq);
-- When each channel's last Discord room was deleted (discord.rs `closing`).
CREATE TABLE IF NOT EXISTS discord_closed(channel_id TEXT PRIMARY KEY, closed_at REAL NOT NULL);
-- The bots Discord is turned on for in Plugins, and how each acts there by
-- default (discord.rs MODES). Kept when the bot disconnects.
CREATE TABLE IF NOT EXISTS discord_plugin(
 bot TEXT PRIMARY KEY, owner_id TEXT NOT NULL, mode TEXT NOT NULL DEFAULT 'reads',
 enabled_at REAL NOT NULL);
-- The servers each bot's Discord app is in, from its Gateway connection, and
-- how it acts in each when that differs from its default (mode NULL).
-- joined_at: when the app was last added to it.
CREATE TABLE IF NOT EXISTS discord_guilds(
 bot TEXT NOT NULL, guild_id TEXT NOT NULL, name TEXT, mode TEXT,
 present INTEGER NOT NULL DEFAULT 1, joined_at REAL, PRIMARY KEY(bot,guild_id));
-- WeChat (wechat.rs): the bots it is turned on for in Plugins, and each
-- connected bot's ClawBot. user_id: the person who scanned its code; cursor:
-- where WeChat's updates were read to; context_token: what a reply needs.
CREATE TABLE IF NOT EXISTS wechat_plugin(
 bot TEXT PRIMARY KEY, owner_id TEXT NOT NULL, enabled_at REAL NOT NULL);
CREATE TABLE IF NOT EXISTS wechat_bots(
 bot TEXT PRIMARY KEY, owner_id TEXT NOT NULL, account_id TEXT NOT NULL,
 user_id TEXT NOT NULL, base_url TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'connecting',
 error TEXT, connected_at REAL, updated_at REAL, cursor TEXT NOT NULL DEFAULT '',
 context_token TEXT);
-- What came from WeChat, until its reply is on its way: 'new', then 'sent' to
-- the bot's chat (section_id) as the input input_id, then 'done'.
CREATE TABLE IF NOT EXISTS wechat_messages(
 id INTEGER PRIMARY KEY, bot TEXT NOT NULL, message_id TEXT NOT NULL,
 input_id TEXT NOT NULL, section_id TEXT, status TEXT NOT NULL DEFAULT 'new',
 payload TEXT, created_at REAL NOT NULL, UNIQUE(bot,message_id));
-- What waits to go to WeChat, in order.
CREATE TABLE IF NOT EXISTS wechat_outbox(
 id INTEGER PRIMARY KEY, bot TEXT NOT NULL, client_id TEXT NOT NULL, text TEXT NOT NULL,
 question TEXT, created_at REAL NOT NULL);
-- Persistent Auto-mode approval rules (approval_rules.rs): rules the user
-- saves via Always allow on a card or manages in Settings, Approvals.
CREATE TABLE IF NOT EXISTS approval_rules(
 id TEXT PRIMARY KEY, owner_id TEXT NOT NULL DEFAULT 'local',
 kind TEXT NOT NULL CHECK(kind IN ('allow','ask')), text TEXT NOT NULL,
 source TEXT NOT NULL DEFAULT 'manual' CHECK(source IN ('manual','card')),
 tool TEXT, computer TEXT, created_at REAL NOT NULL);
CREATE INDEX IF NOT EXISTS idx_approval_rules_owner ON approval_rules(owner_id,kind,created_at DESC);
CREATE INDEX IF NOT EXISTS idx_heartbeats_bot_started ON heartbeats(bot,started_at DESC);
CREATE INDEX IF NOT EXISTS idx_heartbeat_messages_section ON heartbeat_messages(section_id,context_at);
CREATE INDEX IF NOT EXISTS idx_sections_bot ON sections(bot);
CREATE INDEX IF NOT EXISTS idx_memory_proposals_bot_pending ON memory_proposals(bot,consumed_at,created_at);
CREATE INDEX IF NOT EXISTS idx_room_events_room_seq ON room_events(room_id,seq);
CREATE INDEX IF NOT EXISTS idx_room_waiting_trigger ON room_events(room_id,json_extract(payload_json,'$.trigger_seq')) WHERE kind='waiting.human';
CREATE INDEX IF NOT EXISTS idx_room_user_input ON room_events(room_id,json_extract(payload_json,'$.input_id')) WHERE kind='message.user' AND json_valid(payload_json);
CREATE INDEX IF NOT EXISTS idx_room_turns_room_trigger ON room_turns(room_id,trigger_seq);
CREATE INDEX IF NOT EXISTS idx_bot_messages_pair ON bot_messages(from_bot,to_bot,created_at);
CREATE INDEX IF NOT EXISTS idx_dreams_bot_started ON dreams(bot,started_at DESC);
CREATE INDEX IF NOT EXISTS idx_devices_owner ON devices(owner_id);
CREATE INDEX IF NOT EXISTS idx_bots_owner ON bots(owner_id);
CREATE INDEX IF NOT EXISTS idx_sections_owner ON sections(owner_id);
CREATE INDEX IF NOT EXISTS idx_rooms_owner ON rooms(owner_id);
CREATE INDEX IF NOT EXISTS idx_bot_incidents_bot_open ON bot_incidents(bot,resolved_at);
-- Bot status checks each open failure's stored ID against room transcripts.
CREATE INDEX IF NOT EXISTS idx_room_sessions_stored ON room_sessions(stored_session_id,bot);
";

const COLUMNS: &[(&str, &str, &str)] = &[
    ("devices", "jkt", "TEXT"),
    ("sections", "title_dirty", "INTEGER NOT NULL DEFAULT 0"),
    ("bots", "dream_enabled", "INTEGER NOT NULL DEFAULT 1"),
    ("bots", "tools_json", "TEXT NOT NULL DEFAULT '[]'"),
    ("bots", "skills_json", "TEXT NOT NULL DEFAULT '[]'"),
    ("bots", "shareable", "INTEGER NOT NULL DEFAULT 0"),
    ("pairing_codes", "user_id", "TEXT NOT NULL DEFAULT 'local'"),
    ("dreams", "owner_id", "TEXT NOT NULL DEFAULT 'local'"),
    ("bots", "notify", "INTEGER NOT NULL DEFAULT 1"),
    ("bots", "approval_mode", "TEXT NOT NULL DEFAULT 'inherit'"),
    ("bots", "workdir", "TEXT"),
    ("sections", "done_at", "REAL"),
    ("dreams", "memory_before", "TEXT"),
    ("dreams", "memory_after", "TEXT"),
    ("sections", "title_by", "TEXT"),
    ("bots", "auto_description", "TEXT"),
    ("bots", "auto_description_key", "TEXT"),
    ("sections", "peer_bot", "TEXT"),
    ("bot_messages", "source_section", "TEXT"),
    ("bots", "is_primary", "INTEGER NOT NULL DEFAULT 0"),
    ("sections", "purpose", "TEXT"),
    ("devices", "push_token", "TEXT"),
    ("devices", "push_platform", "TEXT"),
    ("devices", "sign_in", "TEXT"),
    ("devices", "push_sounds", "TEXT"),
    ("devices", "hostname", "TEXT"),
    ("devices", "os", "TEXT"),
    (
        "chat_pushes",
        "notification",
        "TEXT NOT NULL DEFAULT 'message'",
    ),
    ("bots", "pinned_at", "REAL"),
    ("bot_messages", "waited", "INTEGER NOT NULL DEFAULT 1"),
    ("bot_messages", "failed", "INTEGER NOT NULL DEFAULT 0"),
    ("bot_incidents", "provider", "TEXT"),
    ("bot_incidents", "category", "TEXT"),
    ("bot_incidents", "model", "TEXT"),
    ("sections", "unread_count", "INTEGER NOT NULL DEFAULT 0"),
    // The phone's public key its alerts are sealed for (push_seal.rs), and the
    // words of the message an alert is about, until it is sent.
    ("devices", "push_key", "TEXT"),
    ("chat_pushes", "text", "TEXT"),
];

/// Open the explicitly selected database without running schema migrations.
pub fn open(home: &Path) -> Result<Connection> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::{DirBuilderExt, PermissionsExt};
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(home)?;
        fs::set_permissions(home, fs::Permissions::from_mode(0o700))?;
    }
    let database = home.join("hexbot.db");
    if fs::symlink_metadata(&database).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
        return Err(Error::new(5200, "database must not be a symlink"));
    }
    crate::diagnostics::trace_connections();
    let opening = std::time::Instant::now();
    let connection = Connection::open(database)?;
    crate::diagnostics::opened(opening);
    connection.busy_timeout(Duration::from_secs(10))?;
    connection.pragma_update(None, "journal_mode", "WAL")?;
    connection.pragma_update(None, "foreign_keys", "ON")?;
    Ok(connection)
}

/// Upgrade all known schemas in one database transaction. Never downgrade.
pub fn migrate(home: &Path) -> Result<()> {
    fs::create_dir_all(home)?;
    let lock = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .read(true)
        .write(true)
        .open(home.join("migrate.lock"))?;
    lock.lock()?;
    let mut connection = open(home)?;
    let transaction = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
    let mut previous: Option<i64> = None;
    if table_exists(&transaction, "schema_version")? {
        previous = transaction.query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get(0)
        })?;
        if previous.is_some_and(|version| version > SCHEMA_VERSION) {
            return Err(Error::new(
                5200,
                "database was created by a newer Hexbot version",
            ));
        }
    }
    let discord_plugin = table_exists(&transaction, "discord_plugin")?;
    transaction.execute_batch(TABLES)?;
    transaction.execute_batch(
        "INSERT OR IGNORE INTO chat_pushes(section_id,message_id,created_at,due_at)
         SELECT m.section_id,m.id,m.created_at,m.push_due_at FROM heartbeat_messages m
         JOIN sections s ON s.id=m.section_id WHERE m.push_due_at IS NOT NULL;
         UPDATE heartbeat_messages SET push_due_at=NULL WHERE push_due_at IS NOT NULL;",
    )?;
    // Discord became a plugin: a bot connected before keeps it, once.
    if !discord_plugin {
        transaction.execute(
            "INSERT OR IGNORE INTO discord_plugin(bot,owner_id,mode,enabled_at) SELECT bot,owner_id,'reads',COALESCE(connected_at,updated_at,0) FROM discord_bots",
            [],
        )?;
    }
    for (table, column, definition) in COLUMNS {
        if !column_exists(&transaction, table, column)? {
            // All identifiers and definitions are constants above.
            transaction.execute_batch(&format!(
                "ALTER TABLE {table} ADD COLUMN {column} {definition}"
            ))?;
            // The primary bot starts pinned, once: an unpinned one stays unpinned.
            if (*table, *column) == ("bots", "pinned_at") {
                transaction.execute(
                    "UPDATE bots SET pinned_at=COALESCE(created_at,CAST(strftime('%s','now') AS REAL)) WHERE is_primary=1",
                    [],
                )?;
            }
        }
    }
    transaction.execute_batch(
        "CREATE INDEX IF NOT EXISTS idx_bot_messages_source ON bot_messages(source_section,created_at);
        CREATE UNIQUE INDEX IF NOT EXISTS idx_device_sign_in ON devices(owner_id,jkt,sign_in)
            WHERE revoked_at IS NULL AND jkt <> '';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_bots_primary ON bots(owner_id) WHERE is_primary=1;",
    )?;
    // Threads from before `peer_bot` are known by the messages bots sent into
    // them, whatever they are called now: a renamed one is never a bot's chat.
    transaction.execute("UPDATE sections SET peer_bot=(SELECT from_bot FROM bot_messages b WHERE b.section_id=sections.id ORDER BY created_at LIMIT 1) WHERE peer_bot IS NULL AND EXISTS(SELECT 1 FROM bot_messages b WHERE b.section_id=sections.id)", [])?;
    fold_core_memory(&transaction, home)?;
    transaction
        .execute_batch("DROP TABLE IF EXISTS core_memory; DROP TABLE IF EXISTS memory_entries;")?;
    // The heartbeat replaced check-ins and wake-ups. A Check-ins conversation
    // stays, with what check-ins said in its history.
    transaction.execute_batch(
        "DROP TABLE IF EXISTS checkins; DROP TABLE IF EXISTS checkin_wakeups; DROP TABLE IF EXISTS checkin_messages;
         DELETE FROM settings WHERE key IN ('checkin_enabled','checkin_every_minutes','checkin_hours');",
    )?;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_err(|error| Error::new(5200, error.to_string()))?
        .as_secs_f64();
    transaction.execute(
        "INSERT OR IGNORE INTO users(id,display_name,role,limits_json,created_at) VALUES ('local','Admin','admin','{}',?)",
        [now],
    )?;
    // Earlier builds saved a run Hexbot stopped, such as a bot-to-bot request
    // that ran out of time, as a failure when its abort said "This operation
    // was aborted". Nothing failed; the bot's dot stayed red for good.
    transaction.execute(
        "UPDATE bot_incidents SET resolved_at=? WHERE kind='turn_failed' AND resolved_at IS NULL AND text='This operation was aborted'",
        [now],
    )?;
    #[allow(clippy::unnecessary_map_or)]
    if previous.map_or(true, |version| version < ONE_PERSON_VERSION) {
        name_from_about_you(&transaction, home)?;
        fold_people(&transaction, home, now)?;
    }
    transaction.execute("DELETE FROM schema_version", [])?;
    transaction.execute(
        "INSERT INTO schema_version(version) VALUES (?)",
        [SCHEMA_VERSION],
    )?;
    transaction.commit()?;
    crate::skills::migrate(home)?;
    crate::connectors::migrate(home)?;
    crate::accounts::migrate(home)?;
    Ok(())
}

/// Earlier builds kept the name from Get Started only in About you and called the
/// owner Admin everywhere else.
fn name_from_about_you(connection: &Connection, home: &Path) -> Result<()> {
    let about = fs::read_to_string(home.join("users/local/user.md")).unwrap_or_default();
    let Some(name) = about
        .lines()
        .find_map(|line| line.strip_prefix("Name:"))
        .map(str::trim)
        .filter(|name| !name.is_empty())
    else {
        return Ok(());
    };
    let name: String = name.chars().take(64).collect();
    connection.execute(
        "UPDATE users SET display_name=? WHERE id='local' AND display_name='Admin'",
        [name],
    )?;
    Ok(())
}

/// Earlier builds let an admin invite other people. A daemon is now one person's:
/// what other accounts made becomes the owner's, and their devices stop working.
fn fold_people(connection: &Connection, home: &Path, now: f64) -> Result<()> {
    let others: i64 =
        connection.query_row("SELECT COUNT(*) FROM users WHERE id<>'local'", [], |row| {
            row.get(0)
        })?;
    if others == 0 {
        return Ok(());
    }
    preserve_approval_modes(connection)?;
    // The runtime database commits first; rerunning this fold is harmless.
    let mut runtime = crate::runtime_store::open(home)?;
    let tx = runtime.transaction()?;
    tx.execute_batch(
        "UPDATE native_sessions SET owner='local' WHERE owner<>'local';
         UPDATE native_jobs SET owner='local' WHERE owner<>'local';
         UPDATE native_usage SET owner_id='local' WHERE owner_id<>'local';",
    )?;
    tx.commit()?;
    connection.execute_batch(
        "UPDATE bots SET owner_id='local' WHERE owner_id<>'local';
         UPDATE sections SET owner_id='local' WHERE owner_id<>'local';
         UPDATE rooms SET owner_id='local' WHERE owner_id<>'local';
         UPDATE dreams SET owner_id='local' WHERE owner_id<>'local';
         UPDATE room_members SET added_by='local' WHERE added_by<>'local';",
    )?;
    connection.execute(
        "UPDATE room_members SET left_at=? WHERE member_kind='human' AND member_id<>'local' AND left_at IS NULL",
        [now],
    )?;
    connection.execute(
        "INSERT OR IGNORE INTO room_members(room_id,member_kind,member_id,added_by,added_at,left_at,last_read_seq) SELECT id,'human','local','local',?,NULL,0 FROM rooms",
        [now],
    )?;
    connection.execute(
        "UPDATE room_members SET left_at=NULL WHERE member_kind='human' AND member_id='local'",
        [],
    )?;
    connection.execute(
        "UPDATE devices SET revoked_at=? WHERE owner_id<>'local' AND revoked_at IS NULL",
        [now],
    )?;
    connection.execute(
        "UPDATE pairing_codes SET used_at=? WHERE user_id<>'local' AND used_at IS NULL",
        [now],
    )?;
    connection.execute(
        "UPDATE users SET disabled_at=? WHERE id<>'local' AND disabled_at IS NULL",
        [now],
    )?;
    connection.execute(
        "UPDATE users SET role='admin',disabled_at=NULL,limits_json='{}' WHERE id='local'",
        [],
    )?;
    Ok(())
}

/// Preserve the old owner caps before folding ownership. Room overrides used to
/// be bounded by a shared bot's own mode; pin the room to its strictest old mode
/// if folding would relax any bot. This can tighten its other bots too.
fn preserve_approval_modes(connection: &Connection) -> Result<()> {
    let global: Option<String> = connection
        .query_row(
            "SELECT value FROM settings WHERE key='approval_mode'",
            [],
            |r| r.get(0),
        )
        .optional()?;
    let global = global
        .and_then(|value| serde_json::from_str::<String>(&value).ok())
        .unwrap_or_else(|| "smart".into());
    let rank = |mode: &str| match mode {
        "off" => 0,
        "smart" => 1,
        _ => 2,
    };
    let resolve = |mode: &str| rank(if mode == "inherit" { &global } else { mode });
    let mut rooms = connection.prepare(
        "SELECT r.id,r.owner_id,r.approval_mode,
                COALESCE(u.role='admin' AND u.disabled_at IS NULL,0)
         FROM rooms r LEFT JOIN users u ON u.id=r.owner_id",
    )?;
    let rooms = rooms.query_map([], |r| {
        Ok((
            r.get::<_, String>(0)?,
            r.get::<_, String>(1)?,
            r.get::<_, Option<String>>(2)?,
            r.get::<_, bool>(3)?,
        ))
    })?;
    for room in rooms {
        let (id, owner, mode, admin) = room?;
        let override_mode = mode.as_deref().filter(|mode| *mode != "inherit").map(rank);
        let mut bots = connection.prepare(
            "SELECT b.owner_id,b.approval_mode,
                    COALESCE(u.role='admin' AND u.disabled_at IS NULL,0)
             FROM bots b LEFT JOIN users u ON u.id=b.owner_id
             WHERE b.name IN (SELECT member_id FROM room_members
                              WHERE room_id=? AND member_kind='bot' AND left_at IS NULL)",
        )?;
        let bots = bots.query_map([&id], |r| {
            Ok((
                r.get::<_, String>(0)?,
                r.get::<_, String>(1)?,
                r.get::<_, bool>(2)?,
            ))
        })?;
        let mut strictest = override_mode.unwrap_or(0);
        let mut relaxes = false;
        for bot in bots {
            let (bot_owner, bot_mode, bot_admin) = bot?;
            let before_bot = resolve(&bot_mode);
            let before = match override_mode {
                Some(mode) if owner == bot_owner => mode,
                Some(mode) => mode.max(before_bot),
                None => before_bot,
            };
            let before = if before == 0 && (!admin || !bot_admin) {
                1
            } else {
                before
            };
            let after_bot = if before_bot == 0 && !bot_admin {
                1
            } else {
                before_bot
            };
            let after = override_mode.unwrap_or(after_bot);
            strictest = strictest.max(before);
            relaxes |= after < before;
        }
        // Preserve an explicit member Bypass cap even in an empty room.
        if override_mode == Some(0) && !admin {
            strictest = strictest.max(1);
            relaxes = true;
        }
        if relaxes {
            connection.execute(
                "UPDATE rooms SET approval_mode=? WHERE id=?",
                [["off", "smart", "manual"][strictest], &id],
            )?;
        }
    }
    connection.execute(
        "UPDATE bots SET approval_mode='smart'
         WHERE (approval_mode='off' OR (approval_mode='inherit' AND ?='off'))
         AND NOT EXISTS (SELECT 1 FROM users u WHERE u.id=bots.owner_id
                         AND u.role='admin' AND u.disabled_at IS NULL)",
        [&global],
    )?;
    Ok(())
}

fn table_exists(connection: &Connection, name: &str) -> Result<bool> {
    Ok(connection
        .query_row(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name=?",
            [name],
            |_| Ok(()),
        )
        .optional()?
        .is_some())
}

fn column_exists(connection: &Connection, table: &str, column: &str) -> Result<bool> {
    let mut statement = connection.prepare(&format!("PRAGMA table_info({table})"))?;
    let names = statement.query_map([], |row| row.get::<_, String>(1))?;
    for name in names {
        if name? == column {
            return Ok(true);
        }
    }
    Ok(false)
}

fn fold_core_memory(connection: &Connection, home: &Path) -> Result<()> {
    if !table_exists(connection, "core_memory")? {
        return Ok(());
    }
    let owner = if column_exists(connection, "core_memory", "owner_id")? {
        "owner_id"
    } else {
        "'local'"
    };
    let mut statement = connection.prepare(&format!(
        "SELECT {owner} AS owner_id, section, text FROM core_memory WHERE trim(text) != '' ORDER BY owner_id, section"
    ))?;
    let rows = statement.query_map([], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, String>(2)?,
        ))
    })?;
    let mut owners: BTreeMap<String, Vec<String>> = BTreeMap::new();
    for row in rows {
        let (owner, section, text) = row?;
        if owner.is_empty()
            || owner == "."
            || owner == ".."
            || owner.contains(['/', '\\', '\0'])
            || !matches!(
                Path::new(&owner).components().next(),
                Some(std::path::Component::Normal(_))
            )
        {
            return Err(Error::new(5200, "invalid legacy memory owner"));
        }
        owners.entry(owner).or_default().push(format!(
            "## {}\n{}",
            title_case(&section),
            text.trim()
        ));
    }
    for (owner, chunks) in owners {
        let users = home.join("users");
        let directory = users.join(owner);
        for path in [&users, &directory] {
            if fs::symlink_metadata(path).is_ok_and(|metadata| metadata.file_type().is_symlink()) {
                return Err(Error::new(
                    5200,
                    "legacy memory directory must not be a symlink",
                ));
            }
        }
        let destination = directory.join("user.md");
        // Preserve user-written files, including empty files.
        if fs::symlink_metadata(&destination).is_ok() {
            continue;
        }
        fs::create_dir_all(&directory)?;
        let text: String = chunks.join("\n\n").chars().take(2000).collect();
        let mut temporary = tempfile::NamedTempFile::new_in(&directory)?;
        temporary.write_all(text.as_bytes())?;
        temporary.as_file().sync_all()?;
        if let Err(error) = temporary.persist_noclobber(&destination)
            && error.error.kind() != std::io::ErrorKind::AlreadyExists
        {
            return Err(error.error.into());
        }
        #[cfg(unix)]
        fs::File::open(&directory)?.sync_all()?;
    }
    Ok(())
}

// Legacy headings capitalize words separated by punctuation.
fn title_case(value: &str) -> String {
    let mut previous_cased = false;
    let mut output = String::new();
    for character in value.chars() {
        if previous_cased {
            output.extend(character.to_lowercase());
        } else {
            output.extend(character.to_uppercase());
        }
        previous_cased = character.is_lowercase() || character.is_uppercase();
    }
    output
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn migration_clears_stops_saved_as_failures_and_keeps_real_ones() {
        let home = tempfile::tempdir().unwrap();
        migrate(home.path()).unwrap();
        open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO bot_incidents(id,bot,kind,text,created_at) VALUES
                 ('stopped','owl','turn_failed','This operation was aborted',1),
                 ('failed','owl','turn_failed','fetch failed',2);",
            )
            .unwrap();
        migrate(home.path()).unwrap();
        let open_ids: Vec<String> = open(home.path())
            .unwrap()
            .prepare("SELECT id FROM bot_incidents WHERE resolved_at IS NULL")
            .unwrap()
            .query_map([], |r| r.get(0))
            .unwrap()
            .collect::<std::result::Result<_, _>>()
            .unwrap();
        assert_eq!(open_ids, ["failed"]);
    }
}
