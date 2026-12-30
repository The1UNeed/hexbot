//! Deployment settings, profile mirroring, attributed usage, and bot incidents.
use crate::{Error, Result, common, db};
use rusqlite::{Connection, OpenFlags, OptionalExtension, params, params_from_iter};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs,
    path::Path,
    sync::atomic::{AtomicU64, Ordering},
};

static CHANGES: AtomicU64 = AtomicU64::new(0);
/// Moves each time `update` saves, so a poll reads the settings only after a
/// change. Only this process's changes count.
pub fn changes() -> u64 {
    CHANGES.load(Ordering::Acquire)
}

pub const PLATFORM_HINT: &str = "Hexbot renders GitHub-flavored Markdown. Hand over files by absolute path or URL. Scheduled job output doesn't come back to this chat.";

pub fn defaults() -> Value {
    json!({
        "approval_mode": "smart",
        "lan_enabled": false,
        "service_installed": false,
        "workspace_dir": "~/Hexbot",
        "billing_notice_ack": false,
        "room_bot_turns_per_human_turn": 8,
        "room_budget_tokens_per_human_turn": null,
        "bot_daily_token_budget": null,
        "dream_time": "03:00",
        "dream_enabled": true,
        "heartbeat_enabled": true,
        "default_model": null,
        "default_reasoning_effort": null,
        "default_fast": false,
        "fallback_model": null,
        "review_model": null,
        "usage_data": false,
        "soul_char_limit": crate::memory::DEFAULT_SOUL_CAP,
        "memory_char_limit": crate::memory::DEFAULT_BOT_CAP
    })
}

pub fn get(home: &Path) -> Result<Value> {
    let mut result = defaults();
    for row in common::rows(&db::open(home)?, "SELECT key,value FROM settings", &[])? {
        if let Some(key) = row["key"].as_str().filter(|k| result.get(k).is_some())
            && let Ok(value) = serde_json::from_str::<Value>(row["value"].as_str().unwrap_or(""))
        {
            result[key] = value;
        }
    }
    Ok(result)
}

/// A 24-hour clock time, `HH:MM`.
pub fn clock(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 5
        && b[2] == b':'
        && [b[0], b[1], b[3], b[4]].iter().all(u8::is_ascii_digit)
        && &s[..2] <= "23"
        && &s[3..] <= "59"
}

fn validate(patch: &Value) -> Result<()> {
    let patch = patch
        .as_object()
        .ok_or_else(|| Error::new(4201, "patch must be an object"))?;
    for (key, value) in patch {
        // Apps from before the approver model was removed may still send it.
        if key == "auto_approver_model" {
            continue;
        }
        if defaults().get(key).is_none() {
            return Err(Error::new(4201, format!("unknown setting: {key}")));
        }
        let valid = match key.as_str() {
            "approval_mode" => matches!(value.as_str(), Some("manual" | "smart" | "off")),
            "default_reasoning_effort" => {
                value.is_null()
                    || value
                        .as_str()
                        .is_some_and(|s| crate::pi::THINKING_LEVELS.contains(&s))
            }
            "default_fast" => value.is_boolean(),
            "fallback_model" => value.is_null() || value.as_str().is_some_and(|s| s.contains('/')),
            // Half a choice would send reviews to whatever model Pi picks.
            "default_model" | "review_model" => {
                value.is_null()
                    || value
                        .as_str()
                        .and_then(|s| s.split_once('/'))
                        .is_some_and(|(provider, model)| !provider.is_empty() && !model.is_empty())
            }
            "dream_enabled" | "heartbeat_enabled" | "lan_enabled" | "service_installed"
            | "billing_notice_ack" | "usage_data" => value.is_boolean(),
            "workspace_dir" => value
                .as_str()
                .is_some_and(|s| !s.is_empty() && !s.contains('\0')),
            "dream_time" => value.as_str().is_some_and(clock),
            "soul_char_limit" | "memory_char_limit" => crate::memory::valid_limit(value),
            "room_bot_turns_per_human_turn"
            | "room_budget_tokens_per_human_turn"
            | "bot_daily_token_budget" => value.is_null() || value.as_u64().is_some(),
            _ => true,
        };
        if !valid {
            return Err(Error::new(4202, format!("invalid value for {key}")));
        }
    }
    Ok(())
}

fn object(value: &mut Value) -> &mut serde_json::Map<String, Value> {
    if !value.is_object() {
        *value = json!({});
    }
    value.as_object_mut().unwrap()
}

fn managed_config(home: &Path, profile: &Path, settings: &Value) -> Result<Value> {
    let mut data = common::read_config(profile)?;
    object(&mut data);
    let name = profile.file_name().and_then(|s| s.to_str()).unwrap_or("");
    let overrides: Option<(Option<String>, Option<String>)> = db::open(home)?
        .query_row(
            "SELECT approval_mode,workdir FROM bots WHERE name=?",
            [name],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    let (mode, workdir) = overrides.unwrap_or_default();
    let mode = mode.filter(|v| matches!(v.as_str(), "manual" | "smart" | "off"));
    object(&mut data["approvals"]).insert(
        "mode".into(),
        mode.map_or_else(|| settings["approval_mode"].clone(), Value::String),
    );
    let workdir = common::expand_home(common::configured_workdir(&[workdir.as_deref()], settings))?;
    // Inaccessible workspaces remain configured so terminal execution reports the actual failure.
    let _ = fs::create_dir_all(&workdir);
    object(&mut data["terminal"]).insert("cwd".into(), json!(workdir));
    for platform in ["tui", "hexbot_room"] {
        object(&mut data["platform_hints"])
            .insert(platform.into(), json!({"replace":PLATFORM_HINT}));
    }
    object(&mut data["memory"]).insert("user_profile_enabled".into(), json!(false));
    if let Some(choice) = settings["fallback_model"]
        .as_str()
        .filter(|s| !s.is_empty())
        && let Some((provider, model)) = choice.split_once('/')
    {
        data["fallback_providers"] = json!([{"provider":provider,"model":model}]);
    } else {
        object(&mut data).remove("fallback_providers");
    }
    Ok(data)
}

pub fn mirror(home: &Path, profile: &Path) -> Result<()> {
    let writer = common::config_writer()?;
    writer.write(profile, &managed_config(home, profile, &get(home)?)?)
}

pub fn update(home: &Path, caller: &str, patch: &Value) -> Result<Value> {
    update_if_current(home, caller, patch, None)
}

fn update_if_current(
    home: &Path,
    caller: &str,
    patch: &Value,
    expected_default_model: Option<&Value>,
) -> Result<Value> {
    common::user(home, caller)?;
    validate(patch)?;
    if let Some(dir) = patch["workspace_dir"].as_str() {
        common::check_workdir(home, dir)?;
    }
    let writer = common::config_writer()?;
    let mut settings = get(home)?;
    // Never apply a speed or level chosen for a different model on a paired client.
    if expected_default_model.is_some_and(|model| model != &settings["default_model"]) {
        return Err(Error::new(
            4209,
            "The default model changed elsewhere. Reopen this page to edit the new model.",
        ));
    }
    // A different model starts at standard speed and its own reasoning level,
    // unless setup chose both in the same save. This also covers disconnects.
    let mut patch = patch.clone();
    if patch
        .get("default_model")
        .is_some_and(|m| m != &settings["default_model"])
    {
        let fields = patch.as_object_mut().unwrap();
        fields.entry("default_fast").or_insert(json!(false));
        fields
            .entry("default_reasoning_effort")
            .or_insert(Value::Null);
    }
    let before_approval = settings["approval_mode"].clone();
    for (key, value) in patch.as_object().unwrap() {
        if key != "auto_approver_model" {
            settings[key] = value.clone();
        }
    }
    if patch["default_fast"] == true || !patch["default_reasoning_effort"].is_null() {
        let (provider, model) = settings["default_model"]
            .as_str()
            .and_then(|s| s.split_once('/'))
            .ok_or_else(|| Error::new(4202, "Choose a default model first."))?;
        if patch["default_fast"] == true && !crate::providers::supports_fast(home, provider, model)
        {
            return Err(Error::new(4202, "This model does not offer fast mode."));
        }
    }
    let mut profiles = vec![home.to_path_buf()];
    if home.join("profiles").exists() {
        for entry in fs::read_dir(home.join("profiles"))? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                profiles.push(entry.path());
            }
        }
    }
    profiles.sort();
    // Parse every profile before changing a setting or a file.
    let configs = profiles
        .iter()
        .map(|profile| managed_config(home, profile, &settings))
        .collect::<Result<Vec<_>>>()?;
    let mut conn = db::open(home)?;
    let tx = conn.transaction()?;
    // Fence queued/in-flight paired-device frames and Vault fills BEFORE
    // committing the global approval-mode change.
    if patch
        .get("approval_mode")
        .is_some_and(|mode| *mode != before_approval)
    {
        crate::computers::bump_global_approval_epoch(home);
    }
    for (key, value) in patch
        .as_object()
        .unwrap()
        .iter()
        .filter(|(key, _)| *key != "auto_approver_model")
    {
        tx.execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES (?,?)",
            params![key, value.to_string()],
        )?;
    }
    for (profile, config) in profiles.iter().zip(configs.iter()) {
        writer.write(profile, config)?;
    }
    tx.commit()?;
    CHANGES.fetch_add(1, Ordering::Release);
    match patch["usage_data"].as_bool() {
        Some(false) => crate::usage::forget(home),
        // Counted from the moment it is turned on, not at the next hourly check.
        Some(true) => crate::usage::daily(home),
        None => {}
    }
    Ok(settings)
}

/// Drops the default, fallback and review model when they ran on a provider
/// the user just removed, so nothing still points at it; apps then ask for a
/// new one, and Auto reviews go back to each bot's own model.
pub fn forget_provider(home: &Path, caller: &str, provider: &str) -> Result<bool> {
    let slug = crate::providers::canonical_provider(provider);
    let settings = get(home)?;
    let mut patch = serde_json::Map::new();
    for key in ["default_model", "fallback_model", "review_model"] {
        if settings[key]
            .as_str()
            .and_then(|choice| choice.split_once('/'))
            .is_some_and(|(p, _)| crate::providers::canonical_provider(p) == slug)
        {
            patch.insert(key.into(), Value::Null);
        }
    }
    if patch.is_empty() {
        return Ok(false);
    }
    update(home, caller, &Value::Object(patch))?;
    Ok(true)
}

fn routes(home: &Path, user: &str) -> Result<BTreeMap<String, BTreeSet<String>>> {
    let conn = db::open(home)?;
    let mut result: BTreeMap<String, BTreeSet<String>> = BTreeMap::new();
    for row in common::rows(
        &conn,
        "SELECT bot,id AS session FROM sections WHERE owner_id=? UNION SELECT rs.bot,rs.stored_session_id AS session FROM room_sessions rs JOIN room_members rm ON rm.room_id=rs.room_id AND rm.member_kind='bot' AND rm.member_id=rs.bot WHERE rm.added_by=?",
        &[&user, &user],
    )? {
        if let (Some(bot), Some(session)) = (row["bot"].as_str(), row["session"].as_str()) {
            common::identifier(bot)?;
            result.entry(bot.into()).or_default().insert(session.into());
        }
    }
    Ok(result)
}

fn profile_usage(path: &Path, sessions: &BTreeSet<String>, since: f64) -> Result<(i64, i64, f64)> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let mut totals = (0, 0, 0.0);
    // Chunking avoids SQLite's bind-variable limit on long-lived deployments.
    let sessions = sessions.iter().collect::<Vec<_>>();
    for chunk in sessions.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT COALESCE(SUM(input_tokens),0),COALESCE(SUM(output_tokens),0),COALESCE(SUM(estimated_cost_usd),0) FROM session_model_usage WHERE session_id IN ({marks}) AND last_seen>=?"
        );
        let mut args = chunk
            .iter()
            .map(|s| rusqlite::types::Value::Text((*s).to_string()))
            .collect::<Vec<_>>();
        args.push(rusqlite::types::Value::Real(since));
        let row: (i64, i64, f64) = conn.query_row(&sql, params_from_iter(args), |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?))
        })?;
        totals.0 += row.0;
        totals.1 += row.1;
        totals.2 += row.2;
    }
    Ok(totals)
}

pub fn summary(home: &Path, caller: &str, since: f64) -> Result<Value> {
    common::user(home, caller)?;
    let user = caller;
    if !since.is_finite() {
        return Err(Error::new(4202, "since must be a finite timestamp"));
    }
    let mut bots: BTreeMap<String, (i64, i64, f64)> = BTreeMap::new();
    for (bot, sessions) in routes(home, user)? {
        let path = home.join("profiles").join(&bot).join("state.db");
        let values = if path.exists() {
            profile_usage(&path, &sessions, since).unwrap_or_default()
        } else {
            (0, 0, 0.0)
        };
        bots.insert(bot, values);
    }
    if home.join("hexbot-runtime.db").exists() {
        let conn = crate::runtime_store::open(home)?;
        for row in common::rows(
            &conn,
            "SELECT bot,SUM(input_tokens+cache_read_tokens+cache_write_tokens) AS input_tokens,SUM(output_tokens) AS output_tokens,SUM(cost) AS cost FROM native_usage WHERE owner_id=? AND timestamp>=? GROUP BY bot",
            &[&user, &since],
        )? {
            let values = bots
                .entry(row["bot"].as_str().unwrap_or("").to_owned())
                .or_default();
            values.0 += row["input_tokens"].as_i64().unwrap_or(0);
            values.1 += row["output_tokens"].as_i64().unwrap_or(0);
            values.2 += row["cost"].as_f64().unwrap_or(0.0);
        }
    }
    let mut totals = (0, 0, 0.0);
    let mut by_bot = Vec::new();
    for (bot, values) in bots {
        totals.0 += values.0;
        totals.1 += values.1;
        totals.2 += values.2;
        by_bot.push(json!({"bot":bot,"input_tokens":values.0,"output_tokens":values.1,"estimated_cost_usd":values.2}));
    }
    Ok(
        json!({"input_tokens":totals.0,"output_tokens":totals.1,"estimated_cost_usd":totals.2,"by_bot":by_bot}),
    )
}

/// Leaves out the zeroed copies of earlier calls that copying a conversation
/// makes: no tokens, no cost, and the exact time, bot and model of a call
/// recorded before it in another conversation. The original stays, even one
/// that reported no usage, as it has no earlier match.
macro_rules! not_a_copy {
    () => {
        " AND NOT (u.input_tokens=0 AND u.output_tokens=0 AND u.cache_read_tokens=0
 AND u.cache_write_tokens=0 AND u.cost=0 AND EXISTS(SELECT 1 FROM runtime.native_usage o
 WHERE o.owner_id=u.owner_id AND o.timestamp=u.timestamp AND o.bot=u.bot AND o.model=u.model
 AND o.session_id<>u.session_id AND o.id<u.id))"
    };
}

/// Usage per bucket, bot, model and place. A call's bucket starts at the
/// latest edge at or before it. The place comes from the session: a prefix
/// for background work, the catalog for chats, threads and rooms.
const REPORT: &str = concat!(
    "SELECT (SELECT MAX(e.t) FROM temp.usage_edges e WHERE e.t<=u.timestamp) AS t,
 u.bot,u.model,u.provider,
 CASE WHEN u.session_id LIKE 'cron-%' THEN 'job'
  WHEN u.session_id LIKE 'child-%' THEN 'subagent'
  WHEN u.session_id LIKE 'heartbeat-%' OR u.session_id LIKE 'checkin%' THEN 'heartbeat'
  WHEN u.session_id LIKE 'dream-%' THEN 'dream'
  WHEN EXISTS(SELECT 1 FROM room_sessions r WHERE r.stored_session_id=u.session_id) THEN 'room'
  WHEN s.peer_bot IS NOT NULL THEN 'thread'
  WHEN s.purpose='checkins' THEN 'heartbeat'
  WHEN s.id IS NOT NULL THEN 'chat'
  ELSE 'other' END AS place,
 COUNT(*) AS calls,SUM(u.input_tokens) AS input,SUM(u.cache_read_tokens) AS cache_read,
 SUM(u.cache_write_tokens) AS cache_write,SUM(u.output_tokens) AS output,SUM(u.cost) AS cost
 FROM runtime.native_usage u LEFT JOIN sections s ON s.id=u.session_id
 WHERE u.owner_id=?1 AND u.timestamp>=?2 AND u.timestamp<?3",
    not_a_copy!(),
    " GROUP BY t,u.bot,u.model,u.provider,place ORDER BY t"
);

/// The window as long just before the report's, for comparison.
const PREVIOUS: &str = concat!(
    "SELECT COUNT(*),COALESCE(SUM(u.input_tokens+u.cache_read_tokens+u.cache_write_tokens+u.output_tokens),0),
 COALESCE(SUM(u.cost),0) FROM runtime.native_usage u
 WHERE u.owner_id=?1 AND u.timestamp>=?2 AND u.timestamp<?3",
    not_a_copy!()
);

/// Enough daily edges for every day from 2020, where all time starts, to 2041.
const MAX_EDGES: usize = 8000;

fn edges_of(p: &Value) -> Result<Vec<f64>> {
    let bad = || Error::new(4202, "edges must be 2 to 8000 ascending timestamps");
    let edges = p["edges"]
        .as_array()
        .ok_or_else(bad)?
        .iter()
        .map(|v| {
            v.as_f64()
                .filter(|v| v.is_finite() && *v >= 0.0)
                .ok_or_else(bad)
        })
        .collect::<Result<Vec<_>>>()?;
    if !(2..=MAX_EDGES).contains(&edges.len()) || edges.windows(2).any(|w| w[0] >= w[1]) {
        return Err(bad());
    }
    Ok(edges)
}

/// One bot's usage from before the native runtime: tokens and cost.
fn legacy_total(path: &Path, sessions: &BTreeSet<String>) -> Result<(i64, f64)> {
    let conn = Connection::open_with_flags(path, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
    let sessions = sessions.iter().collect::<Vec<_>>();
    let mut total = (0, 0.0);
    for chunk in sessions.chunks(500) {
        let marks = vec!["?"; chunk.len()].join(",");
        let sql = format!(
            "SELECT COALESCE(SUM(input_tokens+output_tokens),0),COALESCE(SUM(estimated_cost_usd),0) FROM session_model_usage WHERE session_id IN ({marks})"
        );
        let (tokens, cost): (i64, f64) =
            conn.query_row(&sql, params_from_iter(chunk.iter()), |r| {
                Ok((r.get(0)?, r.get(1)?))
            })?;
        total.0 += tokens;
        total.1 += cost;
    }
    Ok(total)
}

/// Usage recorded before the native runtime. It kept one running total per
/// session and model, with no time for each call, so it has no place on a
/// day and is reported apart. A profile that can't be read is skipped, as in
/// the summary.
fn earlier_usage(home: &Path, user: &str) -> Result<(i64, f64)> {
    let mut earlier = (0, 0.0);
    for (bot, sessions) in routes(home, user)? {
        let path = home.join("profiles").join(&bot).join("state.db");
        if !path.exists() {
            continue;
        }
        if let Ok((tokens, cost)) = legacy_total(&path, &sessions) {
            earlier.0 += tokens;
            earlier.1 += cost;
        }
    }
    Ok(earlier)
}

/// What Settings, Usage charts. `edges` are the bucket starts the client
/// chose, with the end of the window last, so days follow its own calendar
/// across daylight-saving changes. Also totals the window as long just
/// before the first edge, for comparison, and usage from before calls had
/// times.
pub fn report(home: &Path, caller: &str, p: &Value) -> Result<Value> {
    common::user(home, caller)?;
    let edges = edges_of(p)?;
    let (since, until) = (edges[0], edges[edges.len() - 1]);
    let mut rows = Vec::new();
    let (mut calls, mut tokens, mut cost) = (0_i64, 0_i64, 0.0_f64);
    if home.join("hexbot-runtime.db").exists() {
        let conn = db::open(home)?;
        crate::runtime_store::open(home)?;
        conn.execute(
            "ATTACH DATABASE ? AS runtime",
            [home.join("hexbot-runtime.db").to_string_lossy().as_ref()],
        )?;
        conn.execute_batch("CREATE TEMP TABLE usage_edges(t REAL PRIMARY KEY)")?;
        {
            let tx = conn.unchecked_transaction()?;
            let mut insert = tx.prepare("INSERT INTO temp.usage_edges(t) VALUES(?)")?;
            for edge in &edges[..edges.len() - 1] {
                insert.execute([edge])?;
            }
            drop(insert);
            tx.commit()?;
        }
        rows = common::rows(&conn, REPORT, &[&caller, &since, &until])?;
        (calls, tokens, cost) = conn.query_row(
            PREVIOUS,
            params![caller, since - (until - since), since],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )?;
    }
    let earlier = earlier_usage(home, caller)?;
    Ok(json!({
        "since": since,
        "until": until,
        "rows": rows,
        "previous": {"calls": calls, "tokens": tokens, "cost": cost},
        "earlier": {"tokens": earlier.0, "cost": earlier.1},
    }))
}

fn ipv4_interfaces(interfaces: Vec<if_addrs::Interface>) -> BTreeSet<String> {
    interfaces
        .into_iter()
        .filter(|interface| interface.is_oper_up())
        .filter_map(|interface| match interface.ip() {
            std::net::IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_unspecified() => {
                Some(ip.to_string())
            }
            _ => None,
        })
        .collect()
}

pub fn network(home: &Path) -> Result<Value> {
    let enabled =
        home.join("hexbot.db").is_file() && get(home)?["lan_enabled"].as_bool().unwrap_or(false);
    let state: Value = fs::read(home.join("serve-state.json"))
        .ok()
        .and_then(|s| serde_json::from_slice(&s).ok())
        .unwrap_or(Value::Null);
    let port = std::env::var("HEXBOT_PORT")
        .ok()
        .and_then(|s| s.parse::<u16>().ok())
        .map(u64::from)
        .or_else(|| state["port"].as_u64())
        .unwrap_or(9119);
    let addresses = ipv4_interfaces(if_addrs::get_if_addrs().unwrap_or_default());
    Ok(
        json!({"lan_enabled":enabled,"bind_host":if enabled {"0.0.0.0"} else {"127.0.0.1"},"port":port,"addresses":addresses}),
    )
}

/// Room attribution uses stored IDs; live IDs change with each process.
pub(crate) fn normalize_incident_room(conn: &Connection, incident: &mut Value) -> Result<()> {
    if incident["kind"] != "turn_failed" || !incident["room_id"].is_null() {
        return Ok(());
    }
    let Some(section) = incident["section_id"].as_str() else {
        return Ok(());
    };
    let room: Option<String> = conn
        .query_row(
            "SELECT MIN(s.room_id) FROM room_sessions s
             JOIN rooms r ON r.id=s.room_id JOIN bots b ON b.name=s.bot
             WHERE s.stored_session_id=? AND s.bot=? AND r.owner_id=b.owner_id
             HAVING COUNT(*)=1",
            params![section, incident["bot"].as_str()],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(room) = room {
        incident["room_id"] = json!(room);
    }
    Ok(())
}

/// Run before deleting the room's stored-session mappings, in the deletion transaction.
pub(crate) fn retire_room_incidents(conn: &Connection, room: &str) -> Result<()> {
    let incidents = common::rows(
        conn,
        "SELECT i.* FROM bot_incidents i JOIN bots b ON b.name=i.bot
         JOIN rooms r ON r.owner_id=b.owner_id
         WHERE r.id=?1 AND i.kind='turn_failed' AND i.resolved_at IS NULL
         AND (i.room_id=?1 OR (i.room_id IS NULL AND EXISTS(
             SELECT 1 FROM room_sessions s WHERE s.room_id=?1
             AND s.bot=i.bot AND s.stored_session_id=i.section_id)))",
        &[&room],
    )?;
    let now = common::now();
    for mut incident in incidents {
        normalize_incident_room(conn, &mut incident)?;
        if incident["room_id"] == room {
            conn.execute(
                "UPDATE bot_incidents SET room_id=?,resolved_at=? WHERE id=?",
                params![room, now, incident["id"].as_str()],
            )?;
        }
    }
    Ok(())
}

/// Whether a provider turn error indicates an exhausted usage limit, rate limit,
/// or billing/credit balance that can recover when the plan resets or funds are added.
pub fn is_quota_error(text: &str) -> bool {
    let lower = text.trim().to_lowercase();
    if lower.is_empty() {
        return false;
    }
    // Exclude Hexbot's own limits and prompt/context-size errors.
    for excluded in [
        "configured turn limit",
        "bot exceeded the turn deadline",
        "daily token budget",
        "room token budget",
        "transport limit",
        "byte limit",
        "dream limit",
        "the turn was interrupted",
        "context_length",
        "context length",
        "context window",
        "maximum context",
        "prompt is too long",
        "input is too long",
    ] {
        if lower.contains(excluded) {
            return false;
        }
    }
    for marker in [
        "usage limit",
        "usage_limit",
        "rate limit",
        "rate_limit",
        "too many requests",
        "resource_exhausted",
        "resource exhausted",
        "insufficient_quota",
        "insufficient quota",
        "quota exceeded",
        "quota has been exceeded",
        "exceeded your current quota",
        "exceeded quota",
        "insufficient credits",
        "insufficient credit",
        "out of credits",
        "no credits left",
        "no credits remaining",
        "more credits",
        "credits required",
        "credit balance",
        "credit limit",
        "insufficient balance",
        "insufficient funds",
        "payment required",
        "billing hard limit",
        "billing limit",
        "spend limit",
        "spending limit",
        "monthly limit",
        "weekly limit",
        "5-hour limit",
        "5 hour limit",
        "plan limit",
        "hard limit has been reached",
        "add credits",
        "billing is not active",
    ] {
        if lower.contains(marker) {
            return true;
        }
    }
    has_http_status(&lower, "402") || has_http_status(&lower, "429")
}

/// True when an error message specifically indicates exhausted credits/balance/billing
/// (HTTP 402 / insufficient credits) rather than a transient or free-tier rate limit.
pub(crate) fn is_credit_error(text: &str) -> bool {
    let lower = text.trim().to_ascii_lowercase();
    if lower.is_empty() {
        return false;
    }
    for marker in [
        "insufficient_quota",
        "insufficient quota",
        "insufficient credits",
        "insufficient credit",
        "out of credits",
        "no credits left",
        "no credits remaining",
        "more credits",
        "credits required",
        "credit balance",
        "credit limit",
        "insufficient balance",
        "insufficient funds",
        "payment required",
        "billing hard limit",
        "billing limit",
        "spend limit",
        "spending limit",
        "hard limit has been reached",
        "add credits",
        "billing is not active",
    ] {
        if lower.contains(marker) {
            return true;
        }
    }
    has_http_status(&lower, "402")
}

fn has_http_status(lower: &str, code: &str) -> bool {
    if lower
        .strip_prefix(code)
        .is_some_and(|rest| rest.is_empty() || matches!(rest.as_bytes()[0], b' ' | b':' | b'{'))
    {
        return true;
    }
    [
        format!("http {code}"),
        format!("status {code}"),
        format!("status: {code}"),
        format!("status:{code}"),
        format!("\"status\":{code}"),
        format!("\"status\": {code}"),
        format!("code {code}"),
        format!("code: {code}"),
        format!("code:{code}"),
        format!("\"code\":{code}"),
        format!("\"code\": {code}"),
        format!("error {code}"),
    ]
    .iter()
    .any(|needle| contains_bounded_code(lower, needle))
}

fn contains_bounded_code(haystack: &str, needle: &str) -> bool {
    let mut start = 0;
    while let Some(offset) = haystack[start..].find(needle) {
        let end = start + offset + needle.len();
        let next = haystack.as_bytes().get(end);
        if next.is_none_or(|byte| !byte.is_ascii_digit()) {
            return true;
        }
        start += offset + 1;
    }
    false
}

pub(crate) fn is_open_quota_row(row: &Value) -> bool {
    row["kind"] == "turn_failed"
        && (row["category"] == "quota"
            || (row["category"].is_null() && is_quota_error(row["text"].as_str().unwrap_or(""))))
}

pub(crate) fn incident_provider(home: &Path, row: &Value) -> Option<String> {
    if let Some(provider) = row["provider"].as_str().filter(|s| !s.is_empty()) {
        return Some(crate::providers::canonical_provider(provider));
    }
    let text = row["text"].as_str().unwrap_or("");
    if text.starts_with("Codex error:") {
        return Some("openai-codex".to_owned());
    }
    let bot = row["bot"].as_str().filter(|s| !s.is_empty())?;
    crate::catalog::section_model(home, bot)
        .ok()
        .and_then(|model| {
            model["provider"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(crate::providers::canonical_provider)
        })
}

/// Internal incident write; the runtime publishes the returned row to affected clients.
pub fn record_incident(
    home: &Path,
    bot: &str,
    kind: &str,
    text: &str,
    context: &Value,
) -> Result<Value> {
    common::identifier(bot)?;
    if !matches!(kind, "connector_error" | "turn_failed") {
        return Err(Error::new(4202, "invalid incident kind"));
    }
    let mut conn = db::open(home)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let connector = context["connector"].as_str();
    let section = context["section_id"].as_str();
    let provider = context["provider"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(crate::providers::canonical_provider);
    let model = context["model"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty());
    let mut attribution =
        json!({"bot":bot,"kind":kind,"section_id":section,"room_id":context["room_id"]});
    normalize_incident_room(&tx, &mut attribution)?;
    let mut existing = None;
    for mut candidate in common::rows(
        &tx,
        "SELECT * FROM bot_incidents WHERE bot=? AND kind=? AND resolved_at IS NULL AND COALESCE(connector,'')=COALESCE(?,'') AND COALESCE(section_id,'')=COALESCE(?,'')",
        &[&bot, &kind, &connector, &section],
    )? {
        normalize_incident_room(&tx, &mut candidate)?;
        if candidate["room_id"] == attribution["room_id"] {
            existing = Some(candidate);
            break;
        }
    }
    let text = text.trim().chars().take(500).collect::<String>();
    let now = common::now();
    let id = if let Some(existing) = existing {
        let id = existing["id"].as_str().unwrap().to_string();
        let empty_text = text.is_empty();
        let text = if empty_text {
            existing["text"].as_str().unwrap_or("")
        } else {
            &text
        };
        let session = context["session_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| existing["session_id"].as_str());
        let provider = provider.as_deref().or_else(|| {
            empty_text
                .then(|| existing["provider"].as_str().filter(|s| !s.is_empty()))
                .flatten()
        });
        let model = model.or_else(|| {
            empty_text
                .then(|| existing["model"].as_str().filter(|s| !s.is_empty()))
                .flatten()
        });
        let category = context["category"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| (kind == "turn_failed" && is_quota_error(text)).then_some("quota"));
        tx.execute(
            "UPDATE bot_incidents SET text=?,created_at=?,session_id=?,room_id=?,provider=?,category=?,model=? WHERE id=?",
            params![
                text,
                now,
                session,
                attribution["room_id"].as_str(),
                provider,
                category,
                model,
                id
            ],
        )?;
        id
    } else {
        let id = common::id();
        let category = context["category"]
            .as_str()
            .filter(|s| !s.is_empty())
            .or_else(|| (kind == "turn_failed" && is_quota_error(&text)).then_some("quota"));
        tx.execute(
            "INSERT INTO bot_incidents(id,bot,section_id,room_id,session_id,kind,connector,text,created_at,provider,category,model) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                id,
                bot,
                section,
                attribution["room_id"].as_str(),
                context["session_id"].as_str(),
                kind,
                connector,
                text,
                now,
                provider.as_deref(),
                category,
                model
            ],
        )?;
        id
    };
    let row = common::rows(&tx, "SELECT * FROM bot_incidents WHERE id=?", &[&id])?.remove(0);
    tx.commit()?;
    Ok(row)
}

/// Open visible quota/billing `turn_failed` incidents annotated with their owner
/// and effective canonical provider. Matches `catalog::OPEN_INCIDENT` visibility
/// (excludes archived sections, rooms the bot left, and deleted hidden runs).
pub fn open_quota_incidents(home: &Path) -> Result<Vec<Value>> {
    let conn = db::open(home)?;
    let attached = crate::runtime_store::open(home).and_then(|_| {
        conn.execute(
            "ATTACH DATABASE ? AS runtime",
            [home.join("hexbot-runtime.db").to_string_lossy().as_ref()],
        )?;
        Ok(())
    });
    let sql = if attached.is_ok() {
        "SELECT i.*, b.owner_id FROM bot_incidents i JOIN bots b ON b.name=i.bot
         WHERE i.resolved_at IS NULL AND i.kind='turn_failed'
           AND CASE WHEN i.room_id IS NOT NULL THEN
             EXISTS(SELECT 1 FROM rooms r JOIN room_members m ON m.room_id=r.id
                    WHERE r.id=i.room_id AND r.owner_id=b.owner_id
                      AND m.member_kind='bot' AND m.member_id=i.bot AND m.left_at IS NULL)
           ELSE i.section_id IS NULL
             OR EXISTS(SELECT 1 FROM sections s WHERE s.id=i.section_id
                       AND s.bot=i.bot AND s.owner_id=b.owner_id AND s.archived_at IS NULL)
             OR EXISTS(SELECT 1 FROM room_sessions s JOIN rooms r ON r.id=s.room_id
                       JOIN room_members m ON m.room_id=r.id
                       WHERE s.stored_session_id=i.section_id AND s.bot=i.bot AND r.owner_id=b.owner_id
                         AND m.member_kind='bot' AND m.member_id=i.bot AND m.left_at IS NULL)
             OR (NOT EXISTS(SELECT 1 FROM sections s WHERE s.id=i.section_id)
                 AND NOT EXISTS(SELECT 1 FROM room_sessions s WHERE s.stored_session_id=i.section_id)
                 AND EXISTS(SELECT 1 FROM runtime.native_sessions s WHERE s.stored_id=i.section_id
                            AND s.bot=i.bot AND s.owner=b.owner_id)
                 AND NOT EXISTS(SELECT 1 FROM runtime.native_deleted d WHERE d.session_id=i.section_id))
           END
         ORDER BY i.created_at DESC"
    } else {
        "SELECT i.*, b.owner_id FROM bot_incidents i JOIN bots b ON b.name=i.bot
         WHERE i.resolved_at IS NULL AND i.kind='turn_failed'
           AND CASE WHEN i.room_id IS NOT NULL THEN
             EXISTS(SELECT 1 FROM rooms r JOIN room_members m ON m.room_id=r.id
                    WHERE r.id=i.room_id AND r.owner_id=b.owner_id
                      AND m.member_kind='bot' AND m.member_id=i.bot AND m.left_at IS NULL)
           ELSE i.section_id IS NULL
             OR EXISTS(SELECT 1 FROM sections s WHERE s.id=i.section_id
                       AND s.bot=i.bot AND s.owner_id=b.owner_id AND s.archived_at IS NULL)
             OR EXISTS(SELECT 1 FROM room_sessions s JOIN rooms r ON r.id=s.room_id
                       JOIN room_members m ON m.room_id=r.id
                       WHERE s.stored_session_id=i.section_id AND s.bot=i.bot AND r.owner_id=b.owner_id
                         AND m.member_kind='bot' AND m.member_id=i.bot AND m.left_at IS NULL)
             OR (NOT EXISTS(SELECT 1 FROM sections s WHERE s.id=i.section_id)
                 AND NOT EXISTS(SELECT 1 FROM room_sessions s WHERE s.stored_session_id=i.section_id))
           END
         ORDER BY i.created_at DESC"
    };
    let mut rows = common::rows(&conn, sql, &[])?;
    rows.retain(is_open_quota_row);
    for row in &mut rows {
        row["effective_provider"] = incident_provider(home, row)
            .map(Value::String)
            .unwrap_or(Value::Null);
    }
    Ok(rows)
}

/// Resolves open quota/billing `turn_failed` incidents for `provider` within
/// the matching credential `scope` (`None` = shared daemon credentials, `Some(bot)`
/// = that bot's own profile credentials). When `model` is set, only rows whose
/// shared recovery model (`providers::incident_recovery_model`) matches `model`
/// (plus `always_bot`, if given) are resolved so per-model limits stay isolated
/// and fallback-model probes always match their incidents.
/// When `before` is set, incidents recorded after that timestamp are kept so a
/// newly arrived failure is never cleared by an in-flight recovery check.
pub fn resolve_provider_quota_incidents(
    home: &Path,
    provider: &str,
    before: Option<f64>,
    scope: Option<&str>,
    model: Option<&str>,
    always_bot: Option<&str>,
) -> Result<Vec<Value>> {
    let target = crate::providers::canonical_provider(provider);
    if target.is_empty() {
        return Ok(vec![]);
    }
    let mut conn = db::open(home)?;
    // Cheap read-only check first so normal turns never acquire the SQLite write lock.
    let has_open: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM bot_incidents WHERE resolved_at IS NULL AND kind='turn_failed' AND (category='quota' OR category IS NULL))",
        [],
        |row| row.get(0),
    )?;
    if !has_open {
        return Ok(vec![]);
    }
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rows = common::rows(
        &tx,
        "SELECT i.*, b.owner_id FROM bot_incidents i JOIN bots b ON b.name=i.bot
         WHERE i.resolved_at IS NULL AND i.kind='turn_failed'",
        &[],
    )?;
    let now = common::now();
    let mut resolved = vec![];
    for mut row in rows {
        if !is_open_quota_row(&row) {
            continue;
        }
        if before.is_some_and(|cutoff| row["created_at"].as_f64().is_some_and(|at| at > cutoff)) {
            continue;
        }
        if incident_provider(home, &row).as_deref() != Some(target.as_str()) {
            continue;
        }
        let row_bot = row["bot"].as_str().unwrap_or("");
        let row_scope = crate::providers::bot_credential_scope(home, row_bot, &target);
        if row_scope.as_deref() != scope {
            continue;
        }
        if let Some(expected_model) = model.filter(|m| !m.is_empty())
            && always_bot != Some(row_bot)
        {
            let row_model = crate::providers::incident_recovery_model(home, &row, &target);
            if row_model.as_deref() != Some(expected_model) {
                continue;
            }
        }
        tx.execute(
            "UPDATE bot_incidents SET resolved_at=? WHERE id=?",
            params![now, row["id"].as_str()],
        )?;
        row["resolved_at"] = json!(now);
        resolved.push(row);
    }
    tx.commit()?;
    Ok(resolved)
}

/// Resolves a bot's open quota incidents for `old_provider` after the bot switches
/// to a different `new_provider`. Does nothing when the provider did not change.
pub fn resolve_bot_other_provider_quota_incidents(
    home: &Path,
    bot: &str,
    old_provider: &str,
    new_provider: &str,
) -> Result<Vec<Value>> {
    let old_slug = crate::providers::canonical_provider(old_provider);
    let new_slug = crate::providers::canonical_provider(new_provider);
    if new_slug.is_empty() || old_slug == new_slug {
        return Ok(vec![]);
    }
    let mut conn = db::open(home)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let rows = common::rows(
        &tx,
        "SELECT i.*, b.owner_id FROM bot_incidents i JOIN bots b ON b.name=i.bot
         WHERE i.bot=? AND i.resolved_at IS NULL AND i.kind='turn_failed'",
        &[&bot],
    )?;
    let now = common::now();
    let mut resolved = vec![];
    for mut row in rows {
        if !is_open_quota_row(&row) {
            continue;
        }
        let recorded = row["provider"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(crate::providers::canonical_provider)
            .or_else(|| {
                row["text"]
                    .as_str()
                    .is_some_and(|t| t.starts_with("Codex error:"))
                    .then(|| "openai-codex".to_owned())
            });
        let matches_old = match recorded.as_deref() {
            Some(p) if p == new_slug => false,
            Some(p) => old_slug.is_empty() || p == old_slug,
            None => !old_slug.is_empty(),
        };
        if !matches_old {
            continue;
        }
        tx.execute(
            "UPDATE bot_incidents SET resolved_at=? WHERE id=?",
            params![now, row["id"].as_str()],
        )?;
        row["resolved_at"] = json!(now);
        resolved.push(row);
    }
    tx.commit()?;
    Ok(resolved)
}

/// Broadcasts resolved incidents to each affected owner on `hexbot.bots.changed`.
pub(crate) fn emit_resolved_incidents(events: &crate::events::EventHub, resolved: &[Value]) {
    if resolved.is_empty() {
        return;
    }
    let mut by_owner: BTreeMap<&str, (Vec<&str>, BTreeSet<&str>)> = BTreeMap::new();
    for row in resolved {
        let Some(owner) = row["owner_id"].as_str().filter(|s| !s.is_empty()) else {
            continue;
        };
        let entry = by_owner.entry(owner).or_default();
        if let Some(id) = row["id"].as_str().filter(|s| !s.is_empty()) {
            entry.0.push(id);
        }
        if let Some(section) = row["section_id"].as_str().filter(|s| !s.is_empty()) {
            entry.1.insert(section);
        }
    }
    for (owner, (ids, sections)) in by_owner {
        events.emit(
            owner,
            None,
            "hexbot.bots.changed",
            json!({
                "resolved_incidents": ids,
                "resolved_sections": sections.into_iter().collect::<Vec<_>>(),
            }),
        );
    }
}

/// Resolves a private section's own failed turns: that bot's, checked against
/// its owner, with no room behind them (an explicit room or an owner's room
/// transcript). Room and connector failures keep a cause outside the section.
/// Returns how many it resolved.
pub(crate) fn resolve_private_turn_failures(
    conn: &Connection,
    section: &str,
    bot: &str,
    owner: &str,
) -> Result<usize> {
    Ok(conn.execute(
        "UPDATE bot_incidents SET resolved_at=?1 WHERE section_id=?2 AND bot=?3
         AND kind='turn_failed' AND room_id IS NULL AND resolved_at IS NULL
         AND EXISTS(SELECT 1 FROM bots b WHERE b.name=bot_incidents.bot AND b.owner_id=?4)
         AND NOT EXISTS(SELECT 1 FROM room_sessions s JOIN rooms r ON r.id=s.room_id
             WHERE s.stored_session_id=bot_incidents.section_id
             AND s.bot=bot_incidents.bot AND r.owner_id=?4)",
        params![common::now(), section, bot, owner],
    )?)
}

pub fn resolve_incidents(home: &Path, filters: &Value) -> Result<Vec<Value>> {
    if !["bot", "connector", "section_id", "incident_id"]
        .iter()
        .any(|key| filters[key].as_str().is_some_and(|s| !s.is_empty()))
    {
        return Err(Error::new(4202, "resolve needs a filter"));
    }
    if let Some(kind) = filters["kind"].as_str()
        && !matches!(kind, "connector_error" | "turn_failed")
    {
        return Err(Error::new(4202, "invalid incident kind"));
    }
    let mut sql = "SELECT * FROM bot_incidents WHERE resolved_at IS NULL".to_string();
    let mut args = Vec::new();
    for key in ["bot", "connector", "section_id", "incident_id", "kind"] {
        if let Some(value) = filters[key].as_str().filter(|s| !s.is_empty()) {
            sql.push_str(&format!(
                " AND {}=?",
                if key == "incident_id" { "id" } else { key }
            ));
            args.push(value);
        }
    }
    let mut conn = db::open(home)?;
    // Reserve the write before reading, as record_incident does; a deferred
    // snapshot cannot upgrade after another writer commits.
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let args = args
        .iter()
        .map(|s| s as &dyn rusqlite::ToSql)
        .collect::<Vec<_>>();
    let mut rows = common::rows(&tx, &sql, &args)?;
    let now = common::now();
    for row in &mut rows {
        tx.execute(
            "UPDATE bot_incidents SET resolved_at=? WHERE id=?",
            params![now, row["id"].as_str()],
        )?;
        row["resolved_at"] = json!(now);
    }
    tx.commit()?;
    Ok(rows)
}

pub fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    Some(match method {
        "hexbot.settings.get" => common::user(home, caller).and_then(|_| get(home)),
        "hexbot.settings.set" => {
            update_if_current(home, caller, &p["patch"], p.get("expected_default_model"))
        }
        "hexbot.usage.summary" => {
            let since = p
                .get("since")
                .filter(|v| !v.is_null())
                .map(|v| {
                    v.as_f64()
                        .ok_or_else(|| Error::new(4202, "since must be a number"))
                })
                .transpose();
            since.and_then(|s| summary(home, caller, s.unwrap_or(0.0)))
        }
        "hexbot.usage.report" => report(home, caller, p),
        "hexbot.network.get" => common::user(home, caller).and_then(|_| network(home)),
        "hexbot.network.set" => update(home, caller, &json!({"lan_enabled":p["lan_enabled"]}))
            .and_then(|_| network(home)),
        _ => return None,
    })
}

#[cfg(test)]
mod network_tests {
    use super::*;
    fn interface(ip: &str, up: bool) -> if_addrs::Interface {
        if_addrs::Interface {
            name: "fixture".into(),
            addr: if_addrs::IfAddr::V4(if_addrs::Ifv4Addr {
                ip: ip.parse().unwrap(),
                netmask: "255.255.255.0".parse().unwrap(),
                prefixlen: 24,
                broadcast: None,
            }),
            index: None,
            oper_status: if up {
                if_addrs::IfOperStatus::Up
            } else {
                if_addrs::IfOperStatus::Down
            },
            is_p2p: false,
            #[cfg(windows)]
            adapter_name: "fixture".into(),
        }
    }
    #[test]
    fn includes_lan_and_vpn_interfaces_without_hostname_or_default_route() {
        let addresses = ipv4_interfaces(vec![
            interface("192.168.1.5", true),
            interface("100.64.0.2", true),
            interface("127.0.0.1", true),
            interface("0.0.0.0", true),
            interface("10.1.1.5", false),
            interface("192.168.1.5", true),
        ]);
        assert_eq!(
            addresses,
            BTreeSet::from(["192.168.1.5".into(), "100.64.0.2".into()])
        );
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        let reported = network(home.path()).unwrap();
        for address in ipv4_interfaces(if_addrs::get_if_addrs().unwrap()) {
            assert!(
                reported["addresses"]
                    .as_array()
                    .unwrap()
                    .contains(&json!(address))
            );
        }
    }
}
