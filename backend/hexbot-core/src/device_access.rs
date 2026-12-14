//! Device services have two independent switches. The source offers a service,
//! and a bot gets the plugin on particular sources. Never resolve an explicit
//! target to a different device, even if that device offers the same service.
use crate::{Error, Result, apple, common, connectors, machines, phone};
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path};

// A one-time approval travels with one dispatch future only. No other
// concurrent tool call for the same bot (or another daemon) can inherit it.
tokio::task_local! {
    pub(crate) static ONCE: (std::path::PathBuf,String,String,String);
}

pub(crate) fn connector(kind: &str, app: &str) -> Result<&'static str> {
    match (kind, app) {
        (machines::PHONE, "health") => Ok(machines::PHONE_HEALTH),
        (machines::PHONE, "location") => Ok("location"),
        (machines::PHONE, "calendar") => Ok(phone::CONNECTOR),
        (machines::PHONE, id) if let Some(health) = phone::health(id) => Ok(health),
        (machines::MAC, id) if let Some(app) = apple::app(id) => Ok(app.connector),
        _ => Err(Error::new(4202, "Unknown device service.")),
    }
}

fn profile(home: &Path, bot: &str) -> Result<Value> {
    common::identifier(bot)?;
    common::read_config_cached(&home.join("profiles").join(bot))
}

pub(crate) fn summary(home: &Path, target: &str) -> Result<Value> {
    let config = common::read_config_cached(home)?;
    let entry = &config["computers"][target];
    Ok(summary_for(entry))
}

fn summary_for(entry: &Value) -> Value {
    let mut access = json!({
        "paused": entry["paused"] == true,
        "full": machines::names(&entry["full"]),
        "blocked": machines::names(&entry["blocked"])
    });
    if let Some(rows) = entry["transfers"]
        .as_array()
        .filter(|rows| !rows.is_empty())
    {
        access["transfers"] = json!(rows);
    }
    access
}

// Only an approval in the sending bot's chat can create a transfer.
// The recipient never gets a tool or the authority to initiate a read.
pub(crate) fn transfer(
    home: &Path,
    target: &str,
    from: &str,
    to: &str,
    service: &str,
) -> Result<Option<String>> {
    let config = common::read_config_cached(home)?;
    let entry = &config["computers"][target];
    if mode(entry, to) == "blocked" {
        return Err(Error::new(4302, "Sharing with this bot is disabled."));
    }
    Ok(entry["transfers"]
        .as_array()
        .into_iter()
        .flatten()
        .find(|v| v["from"] == from && v["to"] == to && v["service"] == service)
        .and_then(|v| v["id"].as_str())
        .map(str::to_owned))
}

pub(crate) fn save_transfer(
    home: &Path,
    owner: &str,
    target: &str,
    from: &str,
    to: &str,
    service: &str,
) -> Result<String> {
    common::bot_owner(home, owner, from)?;
    common::bot_owner(home, owner, to)?;
    check(home, from, service, target)?;
    if let Some(id) = transfer(home, target, from, to, service)? {
        return Ok(id);
    }
    let id = common::id();
    common::update_config(home, |config| {
        let rows = &mut config["computers"][target]["transfers"];
        if rows.is_null() {
            *rows = json!([]);
        }
        rows.as_array_mut().ok_or_else(||Error::new(4202,"Invalid sharing settings."))?.push(
            json!({"id":id,"from":from,"to":to,"service":service,"name":connectors::name(service)}));
        Ok(())
    })?;
    machines::changed(home, owner);
    Ok(id)
}

pub(crate) async fn revoke_transfer(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    let id = common::required(p, "id")?;
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    validate_target(&crate::auth::devices(home, owner)?, target)?;
    common::update_config(home, |config| {
        if let Some(rows) = config["computers"][target]["transfers"].as_array_mut() {
            rows.retain(|row| row["id"] != id);
        }
        Ok(())
    })?;
    machines::changed(home, owner);
    Ok(json!({"ok":true}))
}

fn mode(entry: &Value, bot: &str) -> &'static str {
    if entry["paused"] == true {
        return "blocked";
    }
    for key in ["blocked", "full"] {
        if entry[key]
            .as_array()
            .is_some_and(|bots| bots.iter().any(|b| b == bot))
        {
            return key;
        }
    }
    "custom"
}

pub(crate) fn require_custom(home: &Path, bot: &str, target: &str) -> Result<()> {
    let config = common::read_config_cached(home)?;
    if config["computers"][target]["paused"] == true {
        return Err(Error::new(4302, "Sharing is paused on this device."));
    }
    if mode(&config["computers"][target], bot) != "custom" {
        return Err(Error::new(
            4302,
            "Choose Custom access in Devices to change individual permissions.",
        ));
    }
    Ok(())
}

pub(crate) fn direct_lan(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    let on = p["on"]
        .as_bool()
        .ok_or_else(|| Error::new(4202, "Expected on to be true or false."))?;
    let device =
        machines::device_id(target).ok_or_else(|| Error::new(4202, "Choose a paired device."))?;
    if machines::device_row(home, owner, device)?.is_none() {
        return Err(Error::new(4204, "Device not found."));
    }
    machines::migrate(home)?;
    common::update_config(home, |config| {
        config["computers"][target]["direct_lan"] = json!(on);
        Ok(())
    })?;
    machines::changed(home, owner);
    Ok(json!({"ok":true}))
}

pub(crate) async fn sharing(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    let on = p["on"]
        .as_bool()
        .ok_or_else(|| Error::new(4202, "Expected on to be true or false."))?;
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    validate_target(&crate::auth::devices(home, owner)?, target)?;
    machines::migrate(home)?;
    common::update_config(home, |config| {
        config["computers"][target]["paused"] = json!(!on);
        Ok(())
    })?;
    let bots = common::rows(
        &crate::db::open(home)?,
        "SELECT name FROM bots WHERE owner_id=?",
        &[&owner],
    )?;
    for row in bots {
        let bot = common::required(&row, "name")?;
        if !on {
            if let Some(device) = machines::device_id(target) {
                machines::cancel_access(home, bot, device);
            } else {
                crate::computers::bump_desktop_epoch(home, bot);
            }
        }
        machines::bots_changed(home, owner, bot);
    }
    machines::changed(home, owner);
    Ok(json!({"ok":true}))
}

pub(crate) async fn set_mode(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let bot = common::required(p, "bot")?;
    let target = common::required(p, "computer")?;
    let next = common::required(p, "mode")?;
    if !matches!(next, "full" | "custom" | "blocked") {
        return Err(Error::new(4202, "Unknown access mode."));
    }
    let epoch = crate::computers::bot_delete_epoch(home, bot);
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    common::bot_owner(home, owner, bot)?;
    if crate::computers::bot_delete_epoch(home, bot) != epoch {
        return Err(Error::new(4204, "Bot has changed."));
    }
    let devices = crate::auth::devices(home, owner)?;
    validate_target(&devices, target)?;
    machines::migrate(home)?;
    common::update_config(home, |config| {
        let entry = &mut config["computers"][target];
        for field in ["full", "blocked"] {
            let mut bots = machines::names(&entry[field]);
            bots.retain(|b| b != bot);
            if field == next {
                bots.push(bot.to_owned());
            }
            bots.sort();
            entry[field] = json!(bots);
        }
        Ok(())
    })?;
    if let Some(device) = machines::device_id(target) {
        machines::cancel_access(home, bot, device);
    } else {
        crate::computers::bump_desktop_epoch(home, bot);
    }
    machines::changed(home, owner);
    machines::bots_changed(home, owner, bot);
    Ok(json!({"ok":true}))
}

// Keep derived grants out of the bot's saved toolsets. Otherwise adding one
// source can silently turn a scoped permission into a global one.
pub(crate) fn inherited(home: &Path, bot: &str, service: &str) -> Result<bool> {
    let config = common::read_config_cached(home)?;
    for (target, entry) in config["computers"].as_object().into_iter().flatten() {
        if mode(entry, bot) != "full" {
            continue;
        }
        let shared = if target == machines::HOST {
            apple::host_apps(home)?
                .iter()
                .any(|s| service_of(s) == Some(service))
        } else {
            machines::device_id(target).is_some()
                && entry["services"]
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|v| v == service))
        };
        if shared {
            return Ok(true);
        }
    }
    Ok(false)
}

fn selected(config: &Value, service: &str, target: &str) -> bool {
    // Older grants covered every source. A malformed selection fails closed.
    match config.get("device_sources") {
        None => true,
        Some(scopes) if scopes.is_object() && scopes.get(service).is_none() => true,
        Some(scopes) => scopes[service]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|v| v == target)),
    }
}

pub(crate) fn eligible(
    home: &Path,
    bot: &str,
    service: &str,
    mut sources: Vec<(String, String)>,
) -> Result<Vec<(String, String)>> {
    if sources.is_empty() {
        return Ok(sources);
    }
    let config = profile(home, bot)?;
    let root = common::read_config_cached(home)?;
    let direct = connectors::toolsets(home, bot)?
        .iter()
        .any(|id| id == service);
    sources.retain(|(id, _)| match mode(&root["computers"][id], bot) {
        "blocked" => false,
        "full" => true,
        _ => direct && selected(&config, service, id),
    });
    if let Some(preferred) = root["preferred_devices"][service].as_str() {
        sources.sort_by_key(|(id, _)| id != preferred);
    }
    Ok(sources)
}

/// A preference only breaks ties among sources the bot can already use.
/// Clearing an older selection must not remove a newer one from another app.
pub(crate) async fn prefer(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    let service = common::required(p, "service")?;
    let on = p["on"]
        .as_bool()
        .ok_or_else(|| Error::new(4202, "Expected on to be true or false."))?;
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    let devices = crate::auth::devices(home, owner)?;
    validate_target(&devices, target)?;
    if on
        && !live(home, &devices)?
            .get(service)
            .is_some_and(|ids| ids.iter().any(|id| id == target))
    {
        return Err(Error::new(4302, "This device is not sharing that service."));
    }
    common::update_config(home, |config| {
        if on {
            config["preferred_devices"][service] = json!(target);
        } else if let Some(map) = config["preferred_devices"].as_object_mut()
            && map.get(service).and_then(Value::as_str) == Some(target)
        {
            map.remove(service);
        }
        Ok(())
    })?;
    machines::changed(home, owner);
    Ok(json!({"ok":true}))
}

pub(crate) fn check(home: &Path, bot: &str, service: &str, target: &str) -> Result<()> {
    if ONCE
        .try_with(|(h, b, s, t)| h == home && b == bot && s == service && t == target)
        .unwrap_or(false)
    {
        return require_custom(home, bot, target);
    }
    if eligible(home, bot, service, vec![(target.to_owned(), String::new())])?.is_empty() {
        return Err(Error::new(
            4302,
            format!(
                "This bot doesn't have permission to use {} on that device. Ask the user to grant access in Settings, Devices.",
                connectors::name(service)
            ),
        ));
    }
    Ok(())
}

pub(crate) fn service_of(share: &str) -> Option<&'static str> {
    match share {
        machines::PHONE_HEALTH => Some(machines::PHONE_HEALTH),
        machines::PHONE_LOCATION => Some("location"),
        machines::PHONE_CALENDAR => Some(phone::CONNECTOR),
        id if let Some(health) = phone::health(id) => Some(health),
        other => apple::app(other).map(|app| app.connector),
    }
}

pub(crate) fn forget(home: &Path, owner: &str, target: &str) -> Result<()> {
    if common::read_config_cached(home)?["preferred_devices"].is_object() {
        common::update_config(home, |config| {
            if let Some(map) = config["preferred_devices"].as_object_mut() {
                map.retain(|_, id| id != target);
            }
            Ok(())
        })?;
    }
    let bots = common::rows(
        &crate::db::open(home)?,
        "SELECT name FROM bots WHERE owner_id=?",
        &[&owner],
    )?;
    for row in bots {
        let bot = common::required(&row, "name")?;
        let config = profile(home, bot)?;
        if let Some(scopes) = config["device_sources"].as_object() {
            for (service, ids) in scopes {
                if ids
                    .as_array()
                    .is_some_and(|ids| ids.iter().any(|v| v == target))
                    && (apple::by_connector(service).is_some()
                        || service == machines::PHONE_HEALTH
                        || service == phone::CONNECTOR
                        || phone::health(service).is_some())
                {
                    connectors::set_device_source(home, bot, service, target, false, &[])?;
                    machines::bots_changed(home, owner, bot);
                }
            }
        }
    }
    Ok(())
}

pub(crate) fn live(home: &Path, devices: &[Value]) -> Result<BTreeMap<&'static str, Vec<String>>> {
    let mut out = BTreeMap::<_, Vec<_>>::new();
    for id in apple::host_apps(home)? {
        if let Some(app) = apple::app(&id) {
            out.entry(app.connector)
                .or_default()
                .push(machines::HOST.to_owned());
        }
    }
    for d in devices {
        if d["platform"] == "local" {
            continue;
        }
        let Some(id) = d["id"].as_str() else { continue };
        for share in machines::shared(home, id) {
            let Some(service) = service_of(&share) else {
                continue;
            };
            out.entry(service)
                .or_default()
                .push(machines::device_computer(id));
        }
    }
    Ok(out)
}

// Last offers come only from clients that are still paired. They preserve
// existing grants across disconnections, never authorize a new request.
fn remembered(root: &Value, devices: &[Value], service: &str) -> Vec<String> {
    devices
        .iter()
        .filter(|d| d["platform"] != "local")
        .filter_map(|d| d["id"].as_str().map(machines::device_computer))
        .filter(|target| {
            root["computers"][target]["services"]
                .as_array()
                .is_some_and(|ids| ids.iter().any(|id| id == service))
        })
        .collect()
}

/// Include suspended sources with saved grants. A phone never needs to appear
/// in the list of computers that can execute commands.
pub(crate) fn list(home: &Path, devices: &[Value], bots: &[String]) -> Result<Vec<Value>> {
    let live = live(home, devices)?;
    let root = common::read_config_cached(home)?;
    let _held = connectors::Listed::hold(home)?;
    let mut profiles = Vec::new();
    for bot in bots {
        profiles.push((bot, profile(home, bot)?, connectors::toolsets(home, bot)?));
    }
    let mut out = vec![];
    for service in connectors::catalog()
        .iter()
        .filter(|s| s["group"] == "devices")
    {
        let id = common::required(service, "id")?;
        let available = live.get(id).cloned().unwrap_or_default();
        let mut targets = available.clone();
        let preferred = root["preferred_devices"][id].as_str();
        if let Some(target) = preferred
            && validate_target(devices, target).is_ok()
        {
            targets.push(target.to_owned());
        }
        let mut all = Vec::new();
        for (bot, config, tools) in &profiles {
            if !tools.iter().any(|t| t == id) {
                continue;
            }
            if let Some(ids) = config["device_sources"][id].as_array() {
                targets.extend(
                    ids.iter()
                        .filter_map(Value::as_str)
                        .filter(|target| {
                            *target == machines::HOST
                                || machines::device_id(target)
                                    .is_some_and(|d| devices.iter().any(|row| row["id"] == d))
                        })
                        .map(str::to_owned),
                );
            } else if selected(config, id, "") {
                all.push(bot);
            }
        }
        for target in remembered(&root, devices, id) {
            if !all.is_empty()
                || root["computers"][&target]["full"]
                    .as_array()
                    .is_some_and(|v| !v.is_empty())
            {
                targets.push(target);
            }
        }
        targets.sort();
        targets.dedup();
        let offer_preference = targets.len() > 1 || preferred.is_some();
        for target in targets {
            let entry = &root["computers"][&target];
            let effective: Vec<_> = profiles
                .iter()
                .filter(|(bot, config, tools)| match mode(entry, bot) {
                    "blocked" => false,
                    "full" => true,
                    _ => tools.iter().any(|t| t == id) && selected(config, id, &target),
                })
                .map(|(bot, ..)| bot)
                .collect();
            let mut source = json!({
                "computer": target, "service": id, "name": service["name"],
                "available": entry["paused"] != true && available.contains(&target),
                "bots": effective, "all_devices": all, "access": summary_for(entry)
            });
            if entry["paused"] == true {
                source["assigned"] = json!(
                    profiles
                        .iter()
                        .filter(|(_, config, tools)| tools.iter().any(|t| t == id)
                            && selected(config, id, &target))
                        .map(|(bot, ..)| bot)
                        .collect::<Vec<_>>()
                );
            }
            if offer_preference {
                source["preferred"] = json!(preferred == Some(target.as_str()));
            }
            out.push(source);
        }
    }
    Ok(out)
}

pub(crate) async fn grant(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let bot = common::required(p, "bot")?;
    let target = common::required(p, "computer")?;
    let id = common::required(p, "service")?;
    let on = p["on"]
        .as_bool()
        .ok_or_else(|| Error::new(4202, "Expected on to be true or false."))?;
    if apple::by_connector(id).is_none()
        && id != machines::PHONE_HEALTH
        && id != phone::CONNECTOR
        && phone::health(id).is_none()
    {
        return Err(Error::new(4202, "Unknown device service."));
    }
    let epoch = crate::computers::bot_delete_epoch(home, bot);
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    common::bot_owner(home, owner, bot)?;
    if crate::computers::bot_delete_epoch(home, bot) != epoch {
        return Err(Error::new(4204, "Bot has changed."));
    }
    let devices = crate::auth::devices(home, owner)?;
    validate_target(&devices, target)?;
    if on {
        require_custom(home, bot, target)?;
    }
    let mut sources = live(home, &devices)?.remove(id).unwrap_or_default();
    if on && !sources.iter().any(|s| s == target) {
        return Err(Error::new(
            4302,
            "Turn on sharing for this service on that device first.",
        ));
    }
    // Narrow a legacy all-devices grant to the other known sources.
    // The live check above still applies when adding access.
    sources.extend(remembered(&common::read_config_cached(home)?, &devices, id));
    connectors::set_device_source(home, bot, id, target, on, &sources)?;
    if !on && let Some(device) = machines::device_id(target) {
        machines::cancel_service(home, bot, id, Some(device));
    }
    machines::changed(home, owner);
    machines::bots_changed(home, owner, bot);
    Ok(json!({"ok":true}))
}

fn validate_target(devices: &[Value], target: &str) -> Result<()> {
    if target != machines::HOST
        && !machines::device_id(target).is_some_and(|d| {
            devices
                .iter()
                .any(|row| row["platform"] != "local" && row["id"] == d)
        })
    {
        return Err(Error::new(4204, "This device is no longer paired."));
    }
    Ok(())
}
