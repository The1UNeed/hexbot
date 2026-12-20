//! Discover shared services without disclosing their contents or other bots'
//! permissions. An ungranted read must go through the owner's chat card.
use super::*;
use crate::{apple, auth, connectors, device_access as access, machines, phone};

pub(super) const NAME: &str = "hexbot_devices";

pub(super) fn descriptor() -> Value {
    json!({
        "name":NAME,"label":"Devices",
        "description":"Find devices and their shared services with list. For a needed read such as a nearby search, use read with an exact device and service from list, an operation it offers, and a short reason. The user can approve missing access in chat. Never work around a denial. When the user has not specified a device, favor an available, allowed preferred source. Use where for location only when relevant. Calendar list takes from and to in ISO format. Apple Health samples take start and end ISO timestamps up to 31 days apart, defaulting to the last day. Empty results do not imply zero activity. Use the dedicated tools for changes. If a selected device is offline, offer to wait and set wait only if the user asks you to.",
        "parameters":{"type":"object","properties":{
            "action":{"type":"string","enum":["list","read","list_folder","read_file","write_file"]},
            "folder":{"type":"string","description":"A shared folder ID from list. Use list_folder with an optional relative path. read_file and write_file take a relative path, write_file replaces UTF-8 text with content. For single_file shares omit path. To request a specific unshared file on host, use read_file without folder, with its absolute path and a reason. Never guess paths."},
            "path":{"type":"string"},"content":{"type":"string"},
            "device":{"type":"string"},"service":{"type":"string"},
            "operation":{"type":"string"},"reason":{"type":"string"},
            "input":{"type":"object","description":"Arguments such as query, id, start, end, offset or max."},
            "wait":{"type":"boolean"}
        },"required":["action"]}
    })
}

pub(super) fn device_name(home: &Path, owner: &str, target: &str) -> Result<String> {
    if target == machines::HOST {
        return Ok(machines::host_name());
    }
    if let Some(device) = machines::device_id(target)
        && let Some(name) = machines::device_row(home, owner, device)?
    {
        return Ok(name);
    }
    Err(Error::new(4204, "This device is no longer paired."))
}

fn operations(s: &Live, id: &str) -> &'static [&'static str] {
    match id {
        "location" => &["where"],
        machines::PHONE_HEALTH if s.own_chat => &["today"],
        id if phone::health(id).is_some() => &["samples"],
        "apple_calendar" | phone::CONNECTOR => &["calendars", "list"],
        "apple_reminders" => &["lists", "list"],
        "apple_notes" | "apple_contacts" | "apple_mail" => &["search", "read"],
        "apple_messages" => &["chats", "search", "read"],
        _ => &[],
    }
}

// Resolve relative Health ranges once. The window shown to the owner must
// still be the one sent to the phone if approval takes a while.
fn read_input(op: &str, input: &Value) -> Result<Value> {
    if !input.is_null() && !input.is_object() {
        return Err(Error::new(4202, "Expected a set of read arguments."));
    }
    if op != "samples" {
        return Ok(if input.is_null() {
            json!({})
        } else {
            input.clone()
        });
    }
    use chrono::{DateTime, Duration, SecondsFormat, Utc};
    let instant = |key: &str, default: DateTime<Utc>| {
        if input[key].is_null() {
            return Ok(default);
        }
        required(input, key)?
            .parse::<DateTime<Utc>>()
            .map_err(|_| Error::new(4202, "Use ISO timestamps with a time zone."))
    };
    let end = instant("end", Utc::now())?;
    let start = instant(
        "start",
        end.checked_sub_signed(Duration::days(1))
            .ok_or_else(|| Error::new(4202, "Choose a valid end date."))?,
    )?;
    if start.timestamp_millis() >= end.timestamp_millis() || end - start > Duration::days(31) {
        return Err(Error::new(4202, "Choose a time range of up to 31 days."));
    }
    Ok(
        json!({"start": start.to_rfc3339_opts(SecondsFormat::Millis, true),
              "end": end.to_rfc3339_opts(SecondsFormat::Millis, true)}),
    )
}

fn calendar_scope(home: &Path, target: &str, service: &str, data: &mut Value) -> Result<String> {
    // Freeze the default week before the card is shown, even
    // if the owner answers after midnight on the other device.
    if service == phone::CONNECTOR && data["from"].is_null() {
        let zone = machines::calendar_zone(home, target).ok_or_else(|| {
            Error::new(
                4202,
                "Specify a start date. This phone hasn't shared its time zone.",
            )
        })?;
        // Phone Calendar starts today at local midnight and
        // defaults to seven elapsed days, including across DST.
        let midnight = chrono::Utc::now()
            .with_timezone(&zone)
            .date_naive()
            .and_time(chrono::NaiveTime::MIN)
            .and_local_timezone(zone)
            .earliest()
            .ok_or_else(|| Error::new(4202, "Specify a Calendar start time for this date."))?;
        data["from"] = json!(midnight.to_rfc3339());
    }
    let bound = |key: &str| {
        if data[key].is_null() {
            Ok(None)
        } else {
            required(data, key).map(Some)
        }
    };
    let (from, to) = crate::calendar::Span::new(bound("from")?, bound("to")?)?.device_bounds();
    data["from"] = json!(from);
    data["to"] = json!(to);
    Ok(format!("List events from {from} to {to}."))
}

fn denied() -> Error {
    Error::new(
        4302,
        "Access denied. Do not try another device or bot for this information. Continue unrelated work.",
    )
}

fn category(service: &str) -> &str {
    match service {
        "apple_calendar" | phone::CONNECTOR => "calendar",
        other => other,
    }
}

/// A denial covers the service across devices and tools for this turn.
pub(super) fn check_service(s: &Live, service: &str) -> Result<()> {
    let state = s.state.lock().unwrap();
    if state.denied_services.iter().any(|id| {
        id == category(service)
            // The phone always reads these three metrics together for today's summary.
            || (service == machines::PHONE_HEALTH
                && matches!(id.as_str(), "health_steps" | "health_active_energy" | "health_heart_rate"))
    }) {
        return Err(denied());
    }
    Ok(())
}

impl Runtime {
    /// Return a single approved read, or continue through the normal desktop
    /// checks when the owner gave the bot ongoing access.
    pub(super) async fn request_screen(
        &self,
        s: &Live,
        computer: &str,
        args: &Value,
        still_stop: crate::computers::Check,
    ) -> Result<Option<Value>> {
        // A concurrent request waits for the owner's first decision.
        let _approval = s.screen_approval.lock().await;
        still_stop()?;
        check_service(s, machines::COMPUTER_USE)?;
        if s.state
            .lock()
            .unwrap()
            .approved_screens
            .iter()
            .any(|id| id == computer)
        {
            return Ok(None);
        }
        let epoch = crate::computers::bot_delete_epoch(&self.home, &s.bot);
        let name = machines::shared_screen(&self.home, &s.owner, &s.bot, computer)?;
        let device = machines::device_id(computer).unwrap_or_default();
        let bot = self.bot_label(&s.bot);
        let (action, tool, _) = crate::computers::translate(args)?;
        if tool == "computer_target" {
            return Err(Error::new(
                4302,
                "Request screen access with windows first, then select a target.",
            ));
        }
        let read = match action {
            "screenshot" => "take a screenshot",
            "windows" if args["capture_after"] != true => "list open windows",
            _ => {
                return Err(Error::new(
                    4302,
                    "Start with a screenshot of this computer to ask the user for screen access.",
                ));
            }
        };
        let card = json!({
            "tool": machines::COMPUTER_USE, "computer": computer,
            "title": "Screen access",
            "reason": format!("Allow {bot} to {read} on {name} ({device:.8})? Allow once shares only this result. Always allow lets this bot see and control that screen until you revoke access in Devices. App approvals still apply except in Bypass. Terminal access stays unchanged."),
            "choices": ["once", "always", "deny"]
        });
        let answer = self.ask_native(s, card, true).await?;
        still_stop()?;
        match answer.as_deref() {
            Some("once") => machines::read_screen_once(
                &self.home, &s.owner, &s.bot, computer, action, still_stop,
            )
            .await
            .map(Some),
            Some("always") => {
                {
                    let _gate = crate::computers::dispatch_gate(&self.home)
                        .lock_owned()
                        .await;
                    machines::grant_shared_screen(
                        &self.home, &s.owner, &s.bot, computer, epoch, still_stop,
                    )?;
                }
                s.state
                    .lock()
                    .unwrap()
                    .approved_screens
                    .push(computer.to_owned());
                machines::changed(&self.home, &s.owner);
                machines::bots_changed(&self.home, &s.owner, &s.bot);
                Ok(None)
            }
            _ => {
                s.state
                    .lock()
                    .unwrap()
                    .denied_services
                    .push(machines::COMPUTER_USE.into());
                Err(denied())
            }
        }
    }

    /// The parent asks in its private chat. Only the sender may initiate a read.
    pub(super) async fn share_device_read(
        &self,
        s: &Live,
        to: &str,
        input: &Value,
    ) -> Result<Value> {
        if to == s.bot
            || !shows_visuals(&self.home, &s.stored)?
            || !s.tools.iter().any(|t| t["name"] == NAME)
        {
            return Err(denied());
        }
        let epoch = crate::computers::bot_delete_epoch(&self.home, to);
        let target = required(input, "device")?;
        let service = required(input, "service")?;
        let check = || {
            common::bot_owner(&self.home, &s.owner, to)?;
            let permissions = access::summary(&self.home, target)?;
            let state = s.state.lock().unwrap();
            if state
                .denied_transfers
                .iter()
                .any(|(bot, device, id)| bot == to && device == target && id == service)
                || machines::names(&permissions["blocked"])
                    .iter()
                    .any(|bot| bot == to)
                || permissions["paused"] == true
                || crate::computers::bot_delete_epoch(&self.home, to) != epoch
                || state.dialogs_cancelled()
            {
                return Err(denied());
            }
            Ok(())
        };
        check()?;
        let result = self.read_service(s, input, Some((to, epoch))).await?;
        check()?;
        Ok(result)
    }

    fn device_directory(&self, s: &Live) -> Result<Value> {
        let devices = auth::devices(&self.home, &s.owner)?;
        let services = access::list(&self.home, &devices, std::slice::from_ref(&s.bot))?;
        let mut result = Vec::new();
        let ids = std::iter::once(machines::HOST.to_owned()).chain(
            devices
                .iter()
                .filter(|d| d["platform"] != "local")
                .filter_map(|d| d["id"].as_str().map(machines::device_computer)),
        );
        for id in ids {
            let name = device_name(&self.home, &s.owner, &id)?;
            let online = id == machines::HOST
                || devices.iter().any(|d| {
                    d["id"].as_str() == machines::device_id(&id)
                        && d["connections"].as_array().is_some_and(|v| !v.is_empty())
                });
            let mut shares = vec![];
            for item in services.iter().filter(|v| v["computer"] == id) {
                let service = required(item, "service")?;
                let ops = operations(s, service);
                if ops.is_empty()
                    || item["access"]["blocked"]
                        .as_array()
                        .is_some_and(|bots| bots.iter().any(|b| b == &s.bot))
                {
                    continue;
                }
                let allowed = item["bots"]
                    .as_array()
                    .is_some_and(|bots| bots.iter().any(|b| b == &s.bot));
                shares.push(json!({
                    "id": service, "name": item["name"], "operations": ops,
                    "available": item["available"], "allowed": allowed,
                    "preferred": item["preferred"] == true
                }));
            }
            let mut entry = json!({"id":id,"name":name,"online":online,"services":shares});
            if s.own_chat
                && let Some(device) = machines::device_id(&id)
                && machines::offers_screen(&self.home, device)
            {
                let allowed = machines::has(&self.home, &s.bot, &id, machines::DESKTOP)?;
                if allowed || machines::shared_screen(&self.home, &s.owner, &s.bot, &id).is_ok() {
                    entry["screen"] = json!({
                        "allowed": allowed,
                        "computer_use": machines::computer_use_on(&self.home, &s.bot)?,
                    });
                }
            }
            result.push(entry);
        }
        #[cfg(unix)]
        let folders = super::folders::visible(&self.home, &s.bot)?;
        #[cfg(not(unix))]
        let folders = json!([]);
        Ok(json!({"devices":result,"folders":folders}))
    }

    async fn wait_for_service(
        &self,
        s: &Live,
        target: &str,
        service: &str,
        wait: bool,
    ) -> Result<()> {
        let start = tokio::time::Instant::now();
        let mut deadlines = [10, 20, 30, 40, 50].into_iter();
        let mut next = deadlines.next();
        loop {
            let changed = machines::device_changes().notified();
            tokio::pin!(changed);
            changed.as_mut().enable();
            if s.state.lock().unwrap().dialogs_cancelled() {
                return Err(denied());
            }
            let permissions = access::summary(&self.home, target)?;
            if permissions["paused"] == true
                || machines::names(&permissions["blocked"]).contains(&s.bot)
            {
                return Err(denied());
            }
            let devices = auth::devices(&self.home, &s.owner)?;
            device_name(&self.home, &s.owner, target)?;
            if access::live(&self.home, &devices)?
                .get(service)
                .is_some_and(|ids| ids.iter().any(|id| id == target))
            {
                return Ok(());
            }
            if !wait || target == machines::HOST || next.is_none() {
                return Err(Error::new(
                    4210,
                    "This device is offline or has stopped sharing the service. Nothing was sent. Ask the user before retrying.",
                ));
            }
            let until = start + Duration::from_secs(next.unwrap());
            // Only wait for availability. Never retry a submitted operation.
            if tokio::time::timeout_at(until, changed).await.is_err() {
                next = deadlines.next();
            }
        }
    }

    pub(super) async fn device_tool(&self, s: &Live, args: &Value) -> Result<Value> {
        if !s.tools.iter().any(|t| t["name"] == NAME) {
            return Err(Error::new(4210, "Devices are disabled in this chat."));
        }
        match required(args, "action")? {
            "list" => return self.device_directory(s),
            #[cfg(unix)]
            op @ ("list_folder" | "read_file" | "write_file") => {
                let settings = self.session_settings(s)?;
                if (settings["heartbeat"].is_string() || settings["restricted"].is_array())
                    && (op == "write_file" || !args["folder"].is_string())
                {
                    return Err(denied());
                }
                return self.folder_tool(s, op, args).await;
            }
            "read" => {}
            _ => return Err(Error::new(4202, "Expected list or read.")),
        }
        self.read_service(s, args, None).await
    }

    async fn read_service(
        &self,
        s: &Live,
        args: &Value,
        recipient: Option<(&str, u64)>,
    ) -> Result<Value> {
        let service = required(args, "service")?;
        let target = required(args, "device")?;
        let op = required(args, "operation")?;
        if !operations(s, service).contains(&op) {
            return Err(Error::new(
                4202,
                "Use a read operation from the device list.",
            ));
        }
        let name = device_name(&self.home, &s.owner, target)?;
        check_service(s, service)?;
        self.wait_for_service(s, target, service, args["wait"] == true)
            .await?;
        let mut data = read_input(op, &args["input"])?;
        let mut once = false;
        let needs_grant = access::check(&self.home, &s.bot, service, target).is_err();
        let mut standing = match recipient {
            Some((to, _)) if !needs_grant => {
                access::transfer(&self.home, target, &s.bot, to, service)?
            }
            _ => None,
        };
        if needs_grant || (recipient.is_some() && standing.is_none()) {
            if !shows_visuals(&self.home, &s.stored)? {
                return Err(denied());
            }
            if needs_grant {
                access::require_custom(&self.home, &s.bot, target)?;
            }
            let reason = required(args, "reason")?.trim();
            if reason.is_empty() || reason.len() > 500 {
                return Err(Error::new(4202, "Give a short reason for this request."));
            }
            let scope = match op {
                "samples" => format!(
                    "Read samples from {} to {}.",
                    required(&data, "start")?,
                    required(&data, "end")?
                ),
                "where" => "Read the current location.".to_owned(),
                "today" => "Read today's steps, active energy and average heart rate.".to_owned(),
                "calendars" => "List calendars.".to_owned(),
                _ => {
                    let calendar = category(service) == "calendar" && op == "list";
                    let mut detail = if calendar {
                        calendar_scope(&self.home, target, service, &mut data)?
                    } else {
                        format!("Requested operation · {op}")
                    };
                    for (key, value) in data.as_object().into_iter().flatten() {
                        if calendar && matches!(key.as_str(), "from" | "to") {
                            continue;
                        }
                        detail.push_str(&format!("\n{} · {value}", json!(key)));
                    }
                    if detail.len() > 2000 {
                        return Err(Error::new(4202, "Use a shorter read request."));
                    }
                    detail
                }
            };
            let service_name = connectors::name(service);
            let (title, notice, choices) = if let Some((bot, _)) = recipient {
                (
                    format!("Let {} share {service_name} from {name} with {bot}?", s.bot),
                    if needs_grant {
                        "Allow once shares only this result in their private chat. Enable the service for the sending bot in Devices before allowing future transfers."
                    } else {
                        "Allow once shares only this result in their private chat. Always allow also lets this sender share future reads of this service from this device with this bot. Revoke in Devices, Bot access."
                    },
                    if needs_grant {
                        json!(["once", "deny"])
                    } else {
                        json!(["once", "always", "deny"])
                    },
                )
            } else {
                (
                    format!("Allow {} to use {service_name} on {name}?", s.bot),
                    "Allow once covers this read. Always allow gives this bot the service on this device until revoked.",
                    json!(["once", "always", "deny"]),
                )
            };
            let card = json!({
                "tool": NAME, "toolCall": {"title":title},
                "reason":format!("{scope}\n{reason}\n{notice}"), "choices":choices
            });
            let answer = self.ask_native(s, card, true).await?;
            match answer.as_deref() {
                Some("once") => once = needs_grant,
                Some("always") if !needs_grant && recipient.is_some() => {
                    let (to, epoch) = recipient.unwrap();
                    let _gate = crate::computers::dispatch_gate(&self.home)
                        .lock_owned()
                        .await;
                    if crate::computers::bot_delete_epoch(&self.home, to) != epoch
                        || s.state.lock().unwrap().dialogs_cancelled()
                    {
                        return Err(denied());
                    }
                    standing = Some(access::save_transfer(
                        &self.home, &s.owner, target, &s.bot, to, service,
                    )?);
                }
                Some("always") if recipient.is_none() => {
                    access::grant(
                        &self.home,
                        &s.owner,
                        &json!({"bot":s.bot,"service":service,"computer":target,"on":true}),
                    )
                    .await?;
                    self.events
                        .emit(&s.owner, None, "hexbot.connectors.changed", json!({}));
                }
                _ => {
                    let mut state = s.state.lock().unwrap();
                    if let Some((to, _)) = recipient {
                        state.denied_transfers.push((
                            to.to_owned(),
                            target.to_owned(),
                            service.to_owned(),
                        ));
                    } else {
                        state.denied_services.push(category(service).to_owned());
                    }
                    return Err(denied());
                }
            }
        }
        check_service(s, service)?;
        if s.state.lock().unwrap().dialogs_cancelled() {
            return Err(denied());
        }
        let phone_app = if let Some(id) = phone::health(service) {
            Some(id)
        } else if service == machines::PHONE_HEALTH {
            Some("health")
        } else if service == phone::CONNECTOR {
            Some("calendar")
        } else if service == "location"
            && phone::phones(&self.home, &s.owner, "location")?
                .iter()
                .any(|(id, _)| id == target)
        {
            Some("location")
        } else {
            None
        };
        let read = async {
            if let Some(app) = phone_app {
                phone::call(&self.home, &s.owner, &s.bot, target, app, op, data).await
            } else {
                let app = apple::by_connector(service)
                    .ok_or_else(|| Error::new(4202, "Unknown service."))?;
                apple::call(&self.home, &s.owner, &s.bot, target, app, op, data).await
            }
        };
        let result = if once {
            access::ONCE
                .scope(
                    (
                        self.home.clone(),
                        s.bot.clone(),
                        service.to_owned(),
                        target.to_owned(),
                    ),
                    read,
                )
                .await?
        } else {
            read.await?
        };
        if let (Some((to, _)), Some(id)) = (recipient, standing) {
            let _gate = crate::computers::dispatch_gate(&self.home)
                .lock_owned()
                .await;
            access::check(&self.home, &s.bot, service, target)?;
            if access::transfer(&self.home, target, &s.bot, to, service)? != Some(id) {
                return Err(denied());
            }
        }
        check_service(s, service)?;
        Ok(json!({"device":target,"device_name":name,"service":service,"result":result}))
    }
}
