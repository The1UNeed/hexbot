//! `hexbot_plugins`: a bot sees the plugins and asks for one it lacks.
//! Installing a plugin or turning one on always asks the user, even in
//! Bypass, and a scheduled job or a check-in, which nobody watches, cannot.
//! In its own chat the primary bot can ask once for several bots and remove packages.
//!
//! Each of these asks with a plugin card in the chat, which also takes the
//! keys a plugin still needs: what the user types there goes to the waiting
//! tool only and is saved as Settings, Plugins saves it. The bot never sees it.
use super::*;
use crate::plugins::{self, includes, ready_for_bot};

pub(super) const NAME: &str = "hexbot_plugins";

/// The kinds `hexbot.plugins.list` returns, by the list each sits in.
const SECTIONS: &[(&str, &str)] = &[
    ("connectors", "connector"),
    ("skills", "skill"),
    ("packages", "package"),
];

pub(super) fn descriptor(primary: bool) -> Value {
    let strings = json!({"type":"array","items":{"type":"string"}});
    let mut tool = json!({
        "name": NAME,
        "label": "Plugins",
        "description": "Manage your connectors, MCP servers, skills and packages. list shows availability. install adds a package (MCP server and/or skills). enable or disable changes access. install and enable ask the user on a card that also takes missing keys. Use setup to fix keys directly. Never ask for keys in chat. Read mcp before installing a server, skill-creator before writing skills, skill-installer before installing others' skills.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["list", "install", "enable", "setup", "disable"] },
                "id": { "type": "string", "description": "Plugin id (skill:pdf, package:github, connector:notion) or a unique name. Required for enable, disable, setup and remove. Optional filter for list." },
                "query": { "type": "string", "description": "Filter list by name, id or included skill." },
                "name": { "type": "string", "description": "With install: the package's name, lowercase letters, digits, - or _" },
                "description": { "type": "string", "description": "With install: what the package is for, in one line" },
                "mcp": {
                    "type": "object",
                    "description": "With install: the MCP server. Either command and args for a server run on this computer, with env for its environment, or url for a streamable HTTP server, with headers. Leave secret values empty; the user fills them in on the card.",
                    "properties": {
                        "command": { "type": "string" },
                        "args": strings,
                        "env": { "type": "object", "additionalProperties": { "type": "string" } },
                        "url": { "type": "string" },
                        "headers": { "type": "object", "additionalProperties": { "type": "string" } }
                    }
                },
                "skills": {
                    "type": "array",
                    "description": "With install: skills that come with the package, each a SKILL.md with YAML frontmatter holding a description",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "content": { "type": "string" }
                        },
                        "required": ["name", "content"]
                    }
                }
            },
            "required": ["action"]
        }
    });
    if primary {
        let fields = &mut tool["parameters"]["properties"];
        fields["action"]["enum"]
            .as_array_mut()
            .unwrap()
            .push(json!("remove"));
        fields["bot"] = json!({"type":"string","description":"One bot handle. Defaults to you."});
        fields["bots"] = json!({"type":"array","items":{"type":"string"},"minItems":1,"description":"For install, enable or disable, send all target handles together for one approval. Other bots keep their access."});
        fields["all_bots"] = json!({"type":"boolean","description":"Instead of bot or bots, target every current bot in one request."});
        tool["description"] = json!(format!(
            "{} list includes all bot handles and each plugin's grants. Use bots or all_bots for a group, never one call per bot. remove uninstalls a package for everyone.",
            tool["description"].as_str().unwrap()
        ));
    }
    tool
}

/// `kind:id` as the bot sees it, split back.
fn split(id: &str) -> Result<(&str, &str)> {
    id.split_once(':')
        .filter(|(kind, _)| SECTIONS.iter().any(|(_, k)| k == kind))
        .ok_or_else(|| {
            Error::new(
                4202,
                format!("unknown plugin id: {id}. Use an id from list."),
            )
        })
}

/// The only bot handles the user can approve are those on this card.
/// Older clients show the full list in the single-bot field.
fn card_targets(home: &Path, owner: &str, targets: &[String], form: &mut Value) -> Result<String> {
    let labels = db::open(home)?
        .prepare("SELECT name,COALESCE(NULLIF(display_name,''),name) FROM bots WHERE owner_id=?")?
        .query_map([owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<HashMap<_, _>, _>>()?;
    let mut names = Vec::new();
    let mut bots = Vec::new();
    for name in targets {
        let label = labels
            .get(name)
            .ok_or_else(|| Error::new(4205, format!("bot not found: {name}")))?;
        let label = if labels.values().filter(|other| *other == label).count() > 1 {
            format!("{label} (@{name})")
        } else {
            label.clone()
        };
        bots.push(json!({"name":name, "label":label}));
        names.push(label);
    }
    let whom = names.join(", ");
    form["bot"] = json!(whom);
    form["other"] = json!(true);
    form["bots"] = json!(bots);
    Ok(whom)
}

fn approved(targets: &[String], answer: &Value) -> Vec<String> {
    targets
        .iter()
        .filter(|b| !answer["bots"].is_array() || includes(answer, "bots", b))
        .cloned()
        .collect()
}

fn batch_result(
    mut result: Value,
    targets: &[String],
    selected: &[String],
    unchanged: &[String],
) -> Value {
    result["bots"] = json!(selected);
    result["unchanged"] = json!(unchanged);
    let skipped = targets
        .iter()
        .filter(|bot| !selected.contains(bot))
        .collect::<Vec<_>>();
    if !skipped.is_empty() {
        result["declined"] = json!(skipped);
        result["note"] = json!(format!(
            "{} Leave declined bots unchanged. Do not ask again.",
            result["note"].as_str().unwrap_or("")
        ));
    }
    result
}

impl Runtime {
    /// The plugin tool. A failure after the user agreed on its card says so,
    /// so the card shows again in the chat as one that didn't work.
    pub(super) async fn plugins_tool(&self, s: &Live, args: &Value) -> Result<Value> {
        let agreed = std::sync::atomic::AtomicBool::new(false);
        self.plugins_action(s, args, &agreed).await.map_err(|e| {
            if agreed.load(std::sync::atomic::Ordering::Relaxed) {
                after_agreeing(e)
            } else {
                e
            }
        })
    }

    async fn plugins_action(
        &self,
        s: &Live,
        args: &Value,
        agreed: &std::sync::atomic::AtomicBool,
    ) -> Result<Value> {
        if !s.tools.iter().any(|t| t["name"] == NAME) {
            return Err(Error::new(4210, "This tool is disabled for this section."));
        }
        // The primary bot looks after other bots from its own chat only, like
        // its other tools; in a room or a job it is a bot like any other.
        let primary = crate::catalog::primary_bot(&self.home, &s.owner)?.as_deref()
            == Some(s.bot.as_str())
            && !self.session_settings(s)?["job"].is_string()
            && shows_visuals(&self.home, &s.stored)?;
        let owner = s.owner.as_str();
        let action = required(args, "action")?;
        if !args["all_bots"].is_null() && !args["all_bots"].is_boolean() {
            return Err(Error::new(4202, "all_bots must be a boolean."));
        }
        let batch = args.get("bots").is_some() || args["all_bots"] == true;
        let target = match args.get("bot") {
            None | Some(Value::Null) => s.bot.as_str(),
            Some(_) => required(args, "bot")?,
        };
        if !primary && (batch || target != s.bot) {
            return Err(Error::new(
                4210,
                "Only the primary bot manages plugins for other bots, from its own chat. Tell the user to ask it there, or to use Settings, Plugins.",
            ));
        }
        if batch
            && (!matches!(action, "install" | "enable" | "disable")
                || !args["bot"].is_null()
                || (args["all_bots"] == true && args.get("bots").is_some()))
        {
            return Err(Error::new(
                4202,
                "Use only one of bot, bots or all_bots. Groups are for install, enable and disable.",
            ));
        }
        let targets = if args["all_bots"] == true {
            plugins::own_bots(&self.home, owner)?
        } else if batch {
            common::string_list(args, "bots")?
        } else {
            vec![target.to_owned()]
        };
        if targets.is_empty() {
            return Err(Error::new(4202, "Choose at least one bot."));
        }
        if args["all_bots"] != true && (batch || target != s.bot) {
            plugins::check_targets(&self.home, owner, &targets)?;
        }
        if action == "list" {
            return self.plugin_list(owner, target, primary, args);
        }
        let own = target == s.bot;
        let whom = if batch {
            String::new()
        } else {
            self.bot_label(target)
        };
        let lookup =
            || self.lookup_plugin(owner, (!batch).then_some(target), required(args, "id")?);
        match action {
            "install" => {
                let package = crate::plugins::parse(args)?;
                // The daemon fills `${NAME}` from stored keys when a server
                // starts. A bot's server gets only what the card shows.
                if package
                    .server
                    .as_ref()
                    .is_some_and(|server| server.to_string().contains("${"))
                {
                    return Err(Error::new(
                        4202,
                        "A plugin you install can't refer to stored keys with ${…}. Leave the value empty; the user fills it in Settings, Plugins.",
                    ));
                }
                let full = format!("package:{}", package.name);
                let mut form = json!({
                    "kind": "plugin",
                    "action": "install",
                    "id": full,
                    "name": package.name,
                    "description": package.description,
                    "bot": whom,
                    "other": !own,
                    "detail": package.summary(),
                    "run": package.server.as_ref().map(runs).unwrap_or_default(),
                    "fields": package.server.as_ref().map(|server| server_fields(server, false)).unwrap_or_default(),
                });
                let whom = if batch {
                    card_targets(&self.home, owner, &targets, &mut form)?
                } else {
                    whom
                };
                let answer = self
                    .ask_card(
                        s,
                        agreed,
                        format!(
                            "Install the plugin {} for {whom}: it {}",
                            package.name,
                            package.summary()
                        ),
                        form.clone(),
                    )
                    .await?;
                let selected = approved(&targets, &answer);
                plugins::check_targets(&self.home, owner, &selected)?;
                plugins::install(&self.home, owner, &package, Some(&s.bot), Some(&selected))?;
                if let Some(entry) = &package.server {
                    crate::mcp_oauth::check(&self.home, &package.name, entry).await;
                }
                self.save_keys(owner, &selected, &form, &answer).await?;
                self.plugins_changed(owner);
                let plugin = plugins::find_for(
                    &self.home,
                    owner,
                    "package",
                    &package.name,
                    Some(&selected[0]),
                )?;
                let mut result = json!({
                    "plugin": full,
                    "name": package.name,
                    "on": plugin["enabled_for_bot"],
                    "note": after_change(&plugin, &full, own, &package.skills.iter().map(|(n, _)| n.clone()).collect::<Vec<_>>()),
                });
                if batch {
                    let waiting = selected
                        .iter()
                        .filter(|b| !includes(&plugin, "bots", b))
                        .collect::<Vec<_>>();
                    result["on"] = json!(waiting.is_empty());
                    result["waiting"] = json!(waiting);
                    result["note"] = json!(if waiting.is_empty() {
                        "Installed. Available from each selected bot's next message."
                    } else {
                        "Installed. Bots in waiting still need setup."
                    });
                    result = batch_result(result, &targets, &selected, &[]);
                }
                Ok(result)
            }
            "enable" | "disable" => {
                let (full, plugin) = lookup()?;
                let full = full.as_str();
                let (kind, id) = split(full)?;
                let on = action == "enable";
                let (targets, unchanged): (Vec<_>, Vec<_>) = targets.into_iter().partition(|b| {
                    let given = includes(&plugin, "bots", b);
                    if on {
                        !given || includes(&plugin, "partial_bots", b)
                    } else {
                        given || includes(&plugin, "waiting_bots", b)
                    }
                });
                if targets.is_empty() {
                    let result = json!({"plugin":full, "on":on, "note":if on {"Already on."} else {"Already off."}});
                    return Ok(if batch {
                        batch_result(result, &[], &[], &unchanged)
                    } else {
                        result
                    });
                }
                if on {
                    needs_sign_in(&plugin)?;
                }
                let name = plugin["name"].as_str().unwrap_or(id);
                let mut form = self.plugin_form(&plugin, &whom, full, action)?;
                // The card can collect a missing key once. If setup requires
                // Settings, offer only the bots that can actually use it.
                let can_configure = form["fields"].as_array().is_some_and(|v| !v.is_empty());
                if on && can_configure && server(kind, id).is_some() {
                    // A server has one shared key. A grant outside the card
                    // cannot be approved here, even by an older client.
                    if plugin["waiting_bots"].as_array().is_some_and(|waiting| {
                        waiting.iter().any(|b| !targets.iter().any(|t| b == t))
                    }) {
                        return Err(Error::new(
                            4209,
                            "This key would also turn on the server for other bots. Review its access in Settings, Plugins first.",
                        ));
                    }
                    form["waiting_bots"] = plugin["waiting_bots"].clone();
                }
                let (targets, needs_setup): (Vec<_>, Vec<_>) = targets
                    .into_iter()
                    .partition(|b| !on || can_configure || ready_for_bot(&plugin, b));
                if targets.is_empty() {
                    return Err(Error::new(
                        4209,
                        format!(
                            "Finish setting up {name} in Settings, Plugins for {}.",
                            needs_setup.join(", ")
                        ),
                    ));
                }
                form["other"] = json!(!own);
                let whom = if batch {
                    card_targets(&self.home, owner, &targets, &mut form)?
                } else {
                    whom
                };
                let verb = if on { "Turn on" } else { "Turn off" };
                let title = format!("{verb} the plugin {name} for {whom}");
                let selected = if on || batch {
                    let answer = self.ask_card(s, agreed, title, form.clone()).await?;
                    let selected = approved(&targets, &answer);
                    if on {
                        self.save_keys(owner, &selected, &form, &answer).await?;
                    }
                    selected
                } else {
                    if !own {
                        self.ask_plugin(s, title, args).await?;
                    }
                    targets.clone()
                };
                {
                    let _gate = crate::computers::dispatch_gate(&self.home)
                        .lock_owned()
                        .await;
                    plugins::set_for_bots(&self.home, owner, kind, id, &selected, on).map_err(
                        |e| match e.code {
                            4209 => Error::new(4209, format!("{} Call setup with id {full}, so the user can finish it on a card.", e.message)),
                            _ => e,
                        },
                    )?;
                }
                self.plugins_changed(owner);
                if batch {
                    let mut result = json!({
                        "plugin": full, "name": name, "on": on,
                        "note": "Applies from each selected bot's next message."
                    });
                    if !needs_setup.is_empty() {
                        result["needs_setup"] = json!(needs_setup);
                        result["note"] = json!(
                            "Changed access only for the selected bots. Bots in needs_setup need Settings, Plugins first."
                        );
                    }
                    return Ok(batch_result(result, &targets, &selected, &unchanged));
                }
                let plugin = plugins::find_for(&self.home, owner, kind, id, Some(target))?;
                let skills = plugin["skills"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|s| s["name"].as_str().map(str::to_owned))
                    .chain((kind == "skill").then(|| id.to_owned()))
                    .collect::<Vec<_>>();
                Ok(json!({
                    "plugin": full, "name": name, "on": on,
                    "note": if on { after_change(&plugin, full, own, &skills) } else { "Off from the next message.".into() },
                }))
            }
            "setup" => {
                let (full, plugin) = lookup()?;
                let full = full.as_str();
                let (kind, id) = split(full)?;
                let settings = self.session_settings(s)?;
                needs_sign_in(&plugin)?;
                let mut form = self.plugin_form(&plugin, &whom, full, "setup")?;
                form["other"] = json!(!own);
                let name = form["name"].as_str().unwrap_or(id).to_owned();
                if form["fields"].as_array().is_none_or(Vec::is_empty) {
                    return Err(Error::new(
                        4202,
                        format!(
                            "{name} has nothing to fill in. If it still fails, ask the user to check it in Settings, Plugins."
                        ),
                    ));
                }
                if settings["canAsk"] == false || settings["job"].is_string() {
                    return Err(Error::new(
                        4302,
                        format!(
                            "Nobody can answer a card here. Tell the user to finish {name} in Settings, Plugins."
                        ),
                    ));
                }
                let answer = self
                    .ask_card(s, agreed, format!("Set up {name}"), form.clone())
                    .await?;
                let test = self.save_keys(owner, &targets, &form, &answer).await?;
                self.plugins_changed(owner);
                let plugin = crate::plugins::find_for(&self.home, owner, kind, id, Some(target))?;
                let note = match test.as_ref().filter(|t| t["ok"] != true) {
                    Some(test) => format!(
                        "Saved, but the test failed: {}. Tell the user, and call setup again if they want to fix it.",
                        test["message"].as_str().unwrap_or("no reply")
                    ),
                    None if plugin["enabled_for_bot"] != true => {
                        format!("Set up. It is off for {whom}: call enable to turn it on.")
                    }
                    None if server(kind, id).is_some() => {
                        "Set up. Its tools reach you from your next message.".into()
                    }
                    None => "Set up. Try it now.".into(),
                };
                Ok(
                    json!({"plugin": full, "name": name, "ready": test.is_none_or(|t| t["ok"] == true), "note": note}),
                )
            }
            "remove" => {
                if !primary {
                    return Err(Error::new(
                        4210,
                        "Only the primary bot removes plugins, from its own chat. Use disable to turn one off for you.",
                    ));
                }
                let (full, plugin) = lookup()?;
                let (kind, id) = split(&full)?;
                if kind != "package" {
                    return Err(Error::new(
                        4202,
                        "Only packages are removed here. Ask the user to remove other plugins in Settings, Plugins.",
                    ));
                }
                self.ask_plugin(
                    s,
                    format!(
                        "Remove the plugin {} for every bot",
                        plugin["name"].as_str().unwrap_or(id)
                    ),
                    args,
                )
                .await?;
                crate::plugins::remove(&self.home, id)?;
                crate::connectors::drop_sessions(&self.home, id).await;
                self.plugins_changed(owner);
                Ok(json!({"removed": full}))
            }
            other => Err(Error::new(
                4202,
                format!("unknown action for {NAME}: {other}"),
            )),
        }
    }

    /// A short name works when it identifies exactly one installed plugin.
    fn lookup_plugin(&self, owner: &str, bot: Option<&str>, id: &str) -> Result<(String, Value)> {
        if let Ok((kind, key)) = split(id) {
            let row = plugins::find_for(&self.home, owner, kind, key, bot)?;
            if row["source"] != "bot" {
                return Ok((id.to_owned(), row));
            }
            return Err(Error::new(4213, "Use skill_manage for private skills."));
        }
        let listed = plugins::list(&self.home, owner, bot)?;
        let mut matches = Vec::new();
        for (section, kind) in SECTIONS {
            for row in listed[*section].as_array().into_iter().flatten() {
                let key = row["id"].as_str().unwrap_or("");
                if row["source"] != "bot"
                    && (key.eq_ignore_ascii_case(id)
                        || row["name"]
                            .as_str()
                            .is_some_and(|name| name.eq_ignore_ascii_case(id)))
                {
                    matches.push((format!("{kind}:{key}"), row));
                }
            }
        }
        match matches.as_slice() {
            [(full, row)] => Ok((full.clone(), (*row).clone())),
            [] => Err(Error::new(
                4213,
                format!("Unknown plugin {id}. Use list with query to find its id."),
            )),
            _ => {
                let ids = matches
                    .into_iter()
                    .map(|(id, _)| id)
                    .collect::<Vec<_>>()
                    .join(", ");
                Err(Error::new(4202, format!("Choose a plugin id: {ids}")))
            }
        }
    }

    /// Every plugin as a bot reads it: no keys, values, addresses or other
    /// bots' state unless it looks after them.
    pub(super) fn plugin_list(
        &self,
        owner: &str,
        bot: &str,
        every_bot: bool,
        args: &Value,
    ) -> Result<Value> {
        let query = args["query"].as_str().unwrap_or("").trim().to_lowercase();
        let listed = if let Some(id) = args["id"].as_str() {
            let (full, row) = self.lookup_plugin(owner, Some(bot), id)?;
            let (kind, _) = split(&full)?;
            let section = SECTIONS.iter().find(|(_, k)| *k == kind).unwrap().0;
            json!({(section): [row]})
        } else {
            plugins::list(&self.home, owner, Some(bot))?
        };
        let config = common::read_config(&self.home)?;
        let mut plugins = vec![];
        for (section, kind) in SECTIONS {
            // A bot's own private skills are its to manage with skill_manage.
            for p in listed[*section]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|p| p["source"] != "bot")
            {
                let id = p["id"].as_str().unwrap_or("");
                // Only what was written as a description: a server without
                // one would show its address or command line, which can hold a token.
                let description = match id.strip_prefix("mcp:") {
                    Some(server) => config["mcp_servers"][server]["description"].clone(),
                    None => p["description"].clone(),
                };
                let ready = ready_for_bot(p, bot);
                let mut row = json!({
                    "id": format!("{kind}:{id}"),
                    "name": p["name"],
                    "description": description.as_str().unwrap_or(""),
                    "on": includes(p, "bots", bot),
                    "ready": ready,
                });
                if let Some(text) = p["state_text"]
                    .as_str()
                    .or(p["setup"].as_str())
                    .filter(|_| !ready || p["ready"] != false)
                {
                    row["state"] = json!(text);
                }
                if let Some(skills) = p["skills"].as_array() {
                    row["skills"] =
                        json!(skills.iter().map(|s| s["name"].clone()).collect::<Vec<_>>());
                }
                if !query.is_empty()
                    && !["id", "name", "skills"]
                        .iter()
                        .any(|key| row[*key].to_string().to_lowercase().contains(&query))
                {
                    continue;
                }
                if every_bot {
                    row["bots"] = p["bots"].clone();
                    for key in ["partial_bots", "waiting_bots"] {
                        if p[key].as_array().is_some_and(|v| !v.is_empty()) {
                            row[key] = p[key].clone();
                        }
                    }
                }
                plugins.push(row);
            }
        }
        let mut out = json!({"plugins": plugins});
        if every_bot {
            out["bots"] = json!(plugins::own_bots(&self.home, owner)?);
        }
        Ok(out)
    }

    /// The card for a plugin that exists: what it is, and with setup, or
    /// when it is not ready, the keys the user can enter on it.
    fn plugin_form(&self, plugin: &Value, whom: &str, full: &str, action: &str) -> Result<Value> {
        let (kind, id) = split(full)?;
        let setup = action == "setup";
        let config = common::read_config(&self.home)?;
        let mut form = json!({
            "kind": "plugin",
            "action": action,
            "id": full,
            "name": plugin["name"].as_str().unwrap_or(id),
            "description": plugin["description"].as_str().unwrap_or(""),
            // Tells a package with an MCP server from one of skills alone.
            "icon": if kind == "package" && plugin["server"].is_object() {
                json!("glyph:server")
            } else {
                plugin["icon"].clone()
            },
            "bot": whom,
            "fields": [],
        });
        if action == "disable" {
            if let Some(name) = server(kind, id) {
                form["description"] = config["mcp_servers"][name]["description"].clone();
            }
            return Ok(form);
        }
        if let Some(name) = server(kind, id) {
            let entry = &config["mcp_servers"][name];
            // As list shows it: a server's own description only, never its address.
            form["description"] = json!(entry["description"].as_str().unwrap_or(""));
            form["fields"] = json!(server_fields(entry, setup));
        } else if kind == "connector" && (setup || plugin["ready"] == false) {
            let fields = plugin["fields"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|f| f["advanced"] != true)
                .map(|f| {
                    json!({
                        "key": f["key"],
                        "label": f["label"],
                        "help": f["help"],
                        "url": f["url"],
                        "secret": f["secret"],
                        "provider": f["provider"],
                        "set": f["set"],
                        "hint": f["hint"],
                        "optional": f["optional"] == true,
                    })
                })
                .collect::<Vec<_>>();
            if let Some(providers) = plugin["providers"].as_array() {
                form["providers"] = json!(
                    providers
                        .iter()
                        .map(|p| json!({"id": p["id"], "label": p["label"], "description": p["description"], "sign_in": p["sign_in"], "configured": p["configured"]}))
                        .collect::<Vec<_>>()
                );
                form["provider"] = match &plugin["provider"] {
                    Value::Null => providers.first().map_or(Value::Null, |p| p["id"].clone()),
                    chosen => chosen.clone(),
                };
            }
            form["fields"] = json!(fields);
        }
        Ok(form)
    }

    /// Shows a plugin card and waits for the user: the keys they entered
    /// and the provider they chose, as `answer` checked them.
    async fn ask_card(
        &self,
        s: &Live,
        agreed: &std::sync::atomic::AtomicBool,
        title: String,
        form: Value,
    ) -> Result<Value> {
        let request = json!({
            "tool": NAME,
            "toolCall": {"title": title},
            "reason": "Adding or changing a plugin always asks. Keys you enter here are saved for your bots; the bot never sees them.",
            "form": form,
        });
        // The apps show the closed card again from these first words (settled-cards.ts in apps/web).
        let Some(answer) = self.ask_native(s, request, true).await? else {
            return Err(Error::new(
                4302,
                "The user said no. Leave access unchanged and do not ask again.",
            ));
        };
        agreed.store(true, std::sync::atomic::Ordering::Relaxed);
        serde_json::from_str(&answer).map_err(|_| Error::new(5201, "The card sent no answer."))
    }

    /// Saves what the user entered on a card where Settings, Plugins saves
    /// it. With setup, tests the plugin and returns the test.
    async fn save_keys(
        &self,
        owner: &str,
        bots: &[String],
        form: &Value,
        answer: &Value,
    ) -> Result<Option<Value>> {
        let bot = &bots[0];
        let (kind, id) = split(form["id"].as_str().unwrap_or(""))?;
        let setup = form["action"] == "setup";
        let values = answer["values"].as_object().cloned().unwrap_or_default();
        let fields = form["fields"].as_array().cloned().unwrap_or_default();
        // A provider chosen on the card counts as a change even with no new key.
        let chosen = answer["provider"] != form["provider"];
        if fields.is_empty() || (values.is_empty() && !setup && !chosen) {
            return Ok(None);
        }
        plugins::check_targets(&self.home, owner, bots)?;
        let Some(name) = server(kind, id) else {
            if !setup {
                crate::connectors::save_card_values(&self.home, id, bots, answer)?;
                return Ok(None);
            }
            let result = crate::connectors::call(
                &self.home,
                owner,
                "hexbot.connectors.setup",
                &json!({
                    "id": id,
                    "values": values,
                    "provider": answer["provider"],
                    "bot": bot,
                    "enable_for_bot": false,
                }),
            )
            .await
            .expect("a connectors method")?;
            return Ok(Some(result["test"].clone()));
        };
        if !values.is_empty() {
            let mut change = json!({});
            for field in &fields {
                let key = field["key"].as_str().unwrap_or("");
                if let Some(value) = values.get(key) {
                    change[field["place"].as_str().unwrap_or("env")][key] = value.clone();
                }
            }
            {
                let _gate = crate::computers::dispatch_gate(&self.home)
                    .lock_owned()
                    .await;
                plugins::configure_for(&self.home, name, &change, (!setup).then_some(bots))?;
            }
            crate::connectors::drop_sessions(&self.home, name).await;
        }
        if !setup {
            return Ok(None);
        }
        let test = crate::connectors::call(
            &self.home,
            owner,
            "hexbot.connectors.test",
            &json!({"id": format!("mcp:{name}"), "bot": bot}),
        )
        .await
        .expect("a connectors method")?;
        Ok(Some(test))
    }

    async fn ask_plugin(&self, s: &Live, title: String, args: &Value) -> Result<()> {
        let request = json!({"tool":NAME,"toolCall":{"title":title},"input":args,"reason":"Adding or changing a plugin always asks."});
        if !self.ask_approval(s, request, true).await? {
            return Err(Error::new(
                4302,
                "The user said no. Leave access unchanged and do not ask again.",
            ));
        }
        Ok(())
    }

    /// Settings, the bot lists and skill lists all show plugins.
    fn plugins_changed(&self, owner: &str) {
        for event in [
            "hexbot.connectors.changed",
            "hexbot.skills.changed",
            "hexbot.bots.changed",
        ] {
            self.events.emit(owner, None, event, json!({}));
        }
    }
}

/// The MCP server behind a plugin id, if it has one.
fn server<'a>(kind: &str, id: &'a str) -> Option<&'a str> {
    match kind {
        "connector" => id.strip_prefix("mcp:"),
        "package" => Some(id),
        _ => None,
    }
}

/// What an installed server runs, as the card shows it: its command line or
/// address, then every value it is given that isn't left for the user.
fn runs(server: &Value) -> Vec<String> {
    let first = match server["url"].as_str() {
        Some(url) => url.to_owned(),
        None => std::iter::once(&server["command"])
            .chain(server["args"].as_array().into_iter().flatten())
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(" "),
    };
    std::iter::once(first)
        .chain(
            [&server["env"], &server["headers"]]
                .into_iter()
                .flat_map(|v| v.as_object().into_iter().flatten())
                .filter_map(|(key, value)| {
                    value
                        .as_str()
                        .filter(|v| !v.is_empty())
                        .map(|v| format!("{key}={v}"))
                }),
        )
        .collect()
}

/// An MCP server's environment and headers as card fields: those still
/// empty, or with `every` and none empty, all of them.
fn server_fields(entry: &Value, every: bool) -> Vec<Value> {
    let fields = [("env", &entry["env"]), ("headers", &entry["headers"])]
        .into_iter()
        .flat_map(|(place, values)| {
            values
                .as_object()
                .into_iter()
                .flatten()
                .map(move |(key, value)| {
                    json!({
                        "key": key,
                        "label": key,
                        "place": place,
                        "secret": true,
                        "set": value.as_str().is_some_and(|v| !v.is_empty()),
                    })
                })
        })
        .collect::<Vec<_>>();
    let empty = fields
        .iter()
        .filter(|f| f["set"] == false)
        .cloned()
        .collect::<Vec<_>>();
    if empty.is_empty() && every {
        fields
    } else {
        empty
    }
}

/// What a plugin card answers, read from `approval.respond`: only the
/// card's own fields, for the chosen provider. With setup, a field that has
/// no saved value must be filled in. The values go to the waiting tool only.
pub(super) fn answer(form: &Value, p: &Value) -> Result<Value> {
    let providers = form["providers"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| p["id"].as_str())
        .collect::<Vec<_>>();
    let provider = p["provider"]
        .as_str()
        .filter(|p| !p.is_empty())
        .or(form["provider"].as_str());
    if !providers.is_empty() && !provider.is_some_and(|p| providers.contains(&p)) {
        return Err(Error::new(4202, "Choose a provider."));
    }
    let setup = form["action"] == "setup";
    let mut values = serde_json::Map::new();
    for field in form["fields"].as_array().into_iter().flatten() {
        if field["provider"].is_string() && field["provider"].as_str() != provider {
            continue;
        }
        let key = field["key"].as_str().unwrap_or("");
        let value = p["values"][key].as_str().unwrap_or("").trim();
        if value.len() > 4096 {
            return Err(Error::new(4202, "That value is too long."));
        }
        if !value.is_empty() {
            values.insert(key.to_owned(), json!(value));
        } else if setup && field["set"] != true && field["optional"] != true {
            return Err(Error::new(
                4202,
                format!("Enter the {}.", field["label"].as_str().unwrap_or(key)),
            ));
        }
    }
    let mut answer = json!({"values": values, "provider": provider});
    if let Some(offered) = form["bots"].as_array() {
        // A client without the picker shows every name and approves the whole list.
        let all = json!(offered.iter().map(|b| &b["name"]).collect::<Vec<_>>());
        let selected = p.get("bots").unwrap_or(&all);
        if selected.as_array().is_none_or(|bots| {
            bots.is_empty()
                || bots
                    .iter()
                    .any(|name| !offered.iter().any(|b| b["name"] == *name))
        }) {
            return Err(Error::new(4202, "Choose one or more bots from this card."));
        }
        if form["waiting_bots"].as_array().is_some_and(|waiting| {
            waiting
                .iter()
                .any(|b| !selected.as_array().unwrap().contains(b))
        }) {
            return Err(Error::new(
                4202,
                "This server shares one key. Select all bots waiting for it or change access in Settings, Plugins.",
            ));
        }
        answer["bots"] = selected.clone();
    } else if p.get("bots").is_some() {
        return Err(Error::new(4202, "This card is for one bot."));
    }
    Ok(answer)
}

/// A Google or Microsoft connector is connected by signing in, which only
/// the user can do, in Settings: no card in a chat takes a sign-in. A bot
/// that asks for one that isn't connected is told so at once, before any
/// card, so it tells the user where to go.
fn needs_sign_in(plugin: &Value) -> Result<()> {
    if server_signed_out(plugin) {
        let name = plugin["name"].as_str().unwrap_or("This server");
        return Err(Error::new(
            4209,
            format!(
                "{name} is used by signing in, which only the user can do: Settings, Plugins, {name}, Sign in. Tell them, and call enable once they have if you don't have it by then."
            ),
        ));
    }
    if !plugin["account"].is_object() || plugin["ready"] != false {
        return Ok(());
    }
    let name = plugin["name"].as_str().unwrap_or("This connector");
    Err(Error::new(
        4209,
        if plugin["account"]["signed_in"] == true {
            format!(
                "{name}'s sign-in stopped working, and only the user can sign in again: Settings, Plugins, {name}, Fix. Tell them."
            )
        } else {
            format!(
                "{name} is connected by signing in, which only the user can do: Settings, Plugins, {name}, Connect. Tell them, and call enable again once it is connected."
            )
        },
    ))
}

/// An MCP server, alone or in a package, that waits for the user's browser sign-in.
fn server_signed_out(plugin: &Value) -> bool {
    [plugin, &plugin["connector"]]
        .iter()
        .any(|row| row["mcp"]["sign_in"]["signed_in"] == false)
}

/// What the bot should know once a plugin is on.
fn after_change(plugin: &Value, id: &str, own: bool, skills: &[String]) -> String {
    // Installed but waiting for a value: no bot has it until the user sets it up.
    // A bot whose own keys set it up already has it.
    let waiting = plugin["state"] == "not_set_up" && plugin["enabled_for_bot"] != true;
    if server_signed_out(plugin) {
        let name = plugin["name"].as_str().unwrap_or("the server");
        return format!(
            "Installed, but it needs a sign-in only the user can do: Settings, Plugins, {name}, Sign in. Tell them. {} from the next message after that.",
            if own {
                "It reaches you"
            } else {
                "It reaches that bot"
            }
        );
    }
    // A package of skills alone has no card: what it needs is set up by hand.
    if waiting && plugin["kind"] == "package" && plugin["server"].is_null() {
        return format!(
            "Installed, not set up yet ({}). Ask the user to finish it in Settings, Plugins; {} from the next message after that.",
            plugin["state_text"].as_str().unwrap_or("needs setup"),
            if own {
                "it reaches you"
            } else {
                "it reaches that bot"
            }
        );
    }
    if waiting {
        return format!(
            "Installed, not set up yet ({}): call setup with id {id} now, so the user can finish it on a card. {} from the next message after that.",
            plugin["state_text"].as_str().unwrap_or("needs setup"),
            if own {
                "It reaches you"
            } else {
                "It reaches that bot"
            }
        );
    }
    let mut note = if own {
        "On for you. New tools reach you from your next message.".to_owned()
    } else {
        "On for that bot from its next message.".to_owned()
    };
    if own && !skills.is_empty() {
        note.push_str(&format!(" Read {} with skill_view now.", skills.join(", ")));
        if skills.len() > 1 {
            note.push_str(" Use names to read up to five at once.");
        }
    }
    if plugin["state"] == "error" {
        note.push_str(&format!(
            " It is not ready yet ({}): call setup with id {id} now, so the user can finish it on a card.",
            plugin["state_text"].as_str().unwrap_or("needs setup"),
        ));
    }
    note
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_server_without_its_sign_in_sends_the_bot_to_the_user() {
        let row = |signed_in: bool| {
            json!({
                "kind": "package",
                "name": "linear",
                "ready": signed_in,
                "state": if signed_in { "ready" } else { "not_set_up" },
                "connector": {"mcp": {"sign_in": {"signed_in": signed_in}}},
            })
        };
        let note = after_change(&row(false), "package:linear", true, &[]);
        assert!(
            note.contains("Settings, Plugins, linear, Sign in"),
            "{note}"
        );
        assert!(!note.contains("call setup"), "{note}");
        assert_eq!(needs_sign_in(&row(false)).unwrap_err().code, 4209);
        assert!(after_change(&row(true), "package:linear", true, &[]).starts_with("On for you."));
        assert!(needs_sign_in(&row(true)).is_ok());
    }
}
