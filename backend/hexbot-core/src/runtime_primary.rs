//! The primary bot's tools. Each one calls the daemon method the app uses, as
//! the section's owner, so validation, change events and clean-up stay the
//! same. Deleting, changing a bot's or room's approval mode or a bot's
//! working folder, and changing settings ask the user every time, even in Bypass.
use super::*;

/// The tools a primary bot gets in its own chat, never in rooms, threads,
/// scheduled jobs or delegates.
pub(super) const TOOL_NAMES: &[&str] = &[
    "hexbot_bots",
    "hexbot_rooms",
    "hexbot_jobs",
    "hexbot_settings",
];

/// What the primary bot's sections add to the prompt, after the Hexbot guidance.
pub(super) const GUIDANCE: &str = r###"

# Primary bot
You also look after the user's Hexbot, from your own chat only:
- hexbot_bots: list, create, change and delete bots. Use list when you need handles or model choices. It shows the providers the user has connected and the default model from Settings. Give a new bot a clear purpose, a soul for it, and only the tools it needs. A bot runs only on a connected provider, never one you assume. A new bot without a model takes the default from Settings when it is on the bot's provider; when it is not, there is none, or the user wants another, ask which provider and model to use before creating. Tell the user what changed when you edit another bot's soul.
- hexbot_rooms: rooms and their members.
- hexbot_jobs: omit bot on list to see scheduled work for every bot in one call.
- hexbot_settings: settings and global skill switches.
- hexbot_plugins: list includes all bot handles and access. For a group, install, enable or disable once with bots (e.g. ["owl","fox"]) or all_bots:true. One card lets the user choose. Never ask again for bots they excluded. Remove uninstalls a package for everyone.
The tools ask for approval before deleting a bot, room or job, changing an approval mode or working folder, or changing settings. Do not ask for the same confirmation in chat. You never see keys: when a plugin needs one, call hexbot_plugins setup to show the user a card."###;

const BOT_FIELDS: &[&str] = &[
    "name",
    "display_name",
    "title",
    "description",
    "persona",
    "provider",
    "model",
    "reasoning_effort",
    "fast",
    "tools",
    "skills",
    "approval_mode",
    "workdir",
    "dream_enabled",
    "notify",
    "soul_char_limit",
    "memory_char_limit",
];
const JOB_FIELDS: &[&str] = &[
    "action",
    "job_id",
    "prompt",
    "schedule",
    "watch",
    "name",
    "repeat",
    "include_disabled",
    "skills",
    "enabled_toolsets",
    "workdir",
    "reasoning_effort",
    "notify",
];
const ROOM_FIELDS: &[&str] = &["id", "name", "members", "main_bot", "approval_mode"];
/// Daemon settings the primary bot may change. Network, service and billing
/// settings stay with the user.
const SETTINGS: &[&str] = &[
    "approval_mode",
    "default_model",
    "default_reasoning_effort",
    "default_fast",
    "fallback_model",
    "review_model",
    "workspace_dir",
    "dream_enabled",
    "dream_time",
    "room_bot_turns_per_human_turn",
    "room_budget_tokens_per_human_turn",
    "bot_daily_token_budget",
    "soul_char_limit",
    "memory_char_limit",
];

pub(super) fn descriptors() -> Vec<Value> {
    let strings = json!({"type":"array","items":{"type":"string"}});
    vec![
        json!({
            "name": "hexbot_bots",
            "label": "Bots",
            "description": "List, read, create, change and delete the user's bots. list with include_persona returns all souls in one call. list also returns providers, the ones the user has connected, and default_model from Settings. get returns a bot's soul. create needs name (lowercase letters, digits, - or _) and display_name; without a model it takes the default model from Settings when that is on its provider, or no provider is given, and is refused otherwise, so ask the user. update changes only the fields given; tools and skills replace the whole list. Deleting a bot, or setting approval_mode or workdir, asks the user first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "delete"] },
                    "name": { "type": "string", "description": "The bot's handle" },
                    "include_persona": { "type": "boolean", "description": "Include souls in list only when needed." },
                    "display_name": { "type": "string" },
                    "title": { "type": "string", "description": "A few words on what the bot is for" },
                    "description": { "type": "string", "description": "One line other bots read: what the bot looks after for the user and so would know. While it is blank, Hexbot writes one" },
                    "persona": { "type": "string", "description": "The bot's soul, complete" },
                    "provider": { "type": "string", "description": "The id of a provider the user has connected, as list shows it" },
                    "model": { "type": "string", "description": "A model id of that provider" },
                    "reasoning_effort": { "type": "string", "description": "An empty string returns to the model's default" },
                    "fast": { "type": "boolean", "description": "Fast mode: the same model answers faster at a higher price. It applies only on models that offer it, such as Claude Opus 5.5, and never to scheduled jobs or heartbeats" },
                    "tools": { "type": "array", "description": "terminal gives the bot its default computer or takes every one; the user chooses its computers exactly in Settings, Devices. Computer Use is a plugin (hexbot_plugins), not a tool here", "items": { "type": "string", "enum": ["terminal", "files", "vision", "voice", "message_bots", "delegate", "scheduling"] } },
                    "skills": strings,
                    "approval_mode": { "type": "string", "enum": ["inherit", "manual", "smart", "off"], "description": "inherit follows Settings; smart is Auto; off is Bypass" },
                    "workdir": { "type": "string", "description": "A folder on this computer; an empty string returns the bot to the Settings workspace" },
                    "dream_enabled": { "type": "boolean" },
                    "notify": { "type": "boolean" },
                    "soul_char_limit": { "type": ["integer", "null"], "minimum": 500, "maximum": 20000, "description": "The most characters its soul may hold; null follows Settings" },
                    "memory_char_limit": { "type": ["integer", "null"], "minimum": 500, "maximum": 20000, "description": "The most characters its memory may hold; null follows Settings" }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "hexbot_rooms",
            "label": "Rooms",
            "description": "List, read, create and change the user's rooms. create needs name and members (bot handles). On update, members replaces all bot members at once. Use add_member or remove_member for one change. Removing the last bot deletes the room. Deleting a room, or setting its approval_mode, asks the user first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "get", "create", "update", "add_member", "remove_member", "archive", "unarchive", "delete"] },
                    "id": { "type": "string", "description": "The room's id" },
                    "name": { "type": "string" },
                    "members": {"type":"array", "items":{"type":"string"}, "minItems":1, "description":"Complete set of bot handles for create or update. Omit to keep current members."},
                    "main_bot": { "type": "string", "description": "The bot that answers when nobody is mentioned; an empty string removes it" },
                    "bot": { "type": "string", "description": "With add_member and remove_member" },
                    "approval_mode": { "type": "string", "enum": ["inherit", "manual", "smart", "off"], "description": "inherit follows each bot and Settings; smart is Auto; off is Bypass" },
                    "include_archived": { "type": "boolean" }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "hexbot_jobs",
            "label": "Scheduled jobs",
            "description": "List scheduled jobs across all bots in one call, or pass bot to filter. Changes require bot. create needs schedule and prompt. For update, pause, resume, remove or run supply job_id. Each job runs as that bot in a fresh session and saves its output locally. When you create one, tell the user what you scheduled, for which bot, and when it first runs. With notify on, the default, each run's result is posted in that bot's chat and notifies the user; set notify to false when the user asks for no notifications, and say nothing about the job unless they ask. Removing a job, or setting its workdir, asks the user first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "bot": { "type": "string", "description": "Bot handle. Omit for list across all bots." },
                    "action": { "type": "string", "enum": ["create", "list", "update", "pause", "resume", "remove", "run"] },
                    "job_id": { "type": "string" },
                    "prompt": { "type": "string" },
                    "schedule": { "type": "string", "description": crate::dreaming::SCHEDULE_FORMS },
                    "watch": crate::dreaming::watch_schema(),
                    "name": { "type": "string" },
                    "repeat": { "type": "integer", "minimum": 0, "description": "How many times it runs; 0 removes the limit" },
                    "include_disabled": { "type": "boolean" },
                    "skills": strings,
                    "enabled_toolsets": strings,
                    "workdir": { "type": "string" },
                    "reasoning_effort": { "type": "string" },
                    "notify": { "type": "boolean", "description": "Post each run's result in the bot's chat and notify the user. Defaults to true when you create a job." }
                },
                "required": ["action"]
            }
        }),
        json!({
            "name": "hexbot_settings",
            "label": "Settings",
            "description": "Read and change Hexbot's settings. get returns them. set changes settings given in patch. skill changes the global switch for an installed skill. connector changes one configured connector for one bot. Prefer hexbot_plugins for access to skills and connectors, with bots for a group. Every change asks the user first.",
            "parameters": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["get", "set", "skill", "connector"] },
                    "patch": {
                        "type": "object",
                        "description": "With set: approval_mode (manual, smart or off), default_model, fallback_model and review_model (provider/model, on a connected provider; review_model is the model that reviews Auto mode's steps, null for each bot's own), default_reasoning_effort and default_fast (boolean, costs more when on) for new bots on the default model, workspace_dir, dream_enabled, dream_time (HH:MM), room_bot_turns_per_human_turn, room_budget_tokens_per_human_turn, bot_daily_token_budget, soul_char_limit and memory_char_limit (500 to 20000 characters, the default for every bot without its own)"
                    },
                    "name": { "type": "string", "description": "With skill: the skill's name" },
                    "id": { "type": "string", "description": "With connector: the connector's id" },
                    "bot": { "type": "string", "description": "With connector: the bot" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["action"]
            }
        }),
    ]
}

fn pick(args: &Value, keys: &[&str]) -> Value {
    let mut out = json!({});
    for key in keys {
        if let Some(value) = args.get(*key) {
            out[*key] = value.clone();
        }
    }
    out
}

/// A bot as the primary bot reads it: no image data or section previews.
fn compact_bot(bot: &Value, soul: bool) -> Value {
    let mut out = pick(
        bot,
        &[
            "name",
            "display_name",
            "title",
            "description",
            "primary",
            "provider",
            "model",
            "reasoning_effort",
            "fast",
            "tools",
            "available_tools",
            "skills",
            "approval_mode",
            "workdir",
            "dream_enabled",
            "notify",
            "soul_char_limit",
            "memory_char_limit",
            "soul_cap",
            "memory_cap",
            "status",
        ],
    );
    if soul {
        out["persona"] = bot["persona"].clone();
    }
    out
}

impl Runtime {
    /// `hexbot_notify` in a heartbeat; `hexbot_heartbeat` there and in the
    /// bot's own chat. Each is frozen only into those.
    pub(super) async fn heartbeat_tool(
        &self,
        s: &Live,
        owner: &str,
        name: &str,
        args: &Value,
    ) -> Result<Value> {
        let settings = self.session_settings(s)?;
        let run = settings["heartbeat"].as_str();
        let own =
            run.is_none() && !settings["job"].is_string() && shows_visuals(&self.home, &s.stored)?;
        let allowed = match name {
            "hexbot_heartbeat" => run.is_some() || own,
            _ => run.is_some(),
        };
        if !allowed || !s.tools.iter().any(|t| t["name"] == name) {
            return Err(Error::new(4210, "This tool is disabled for this section."));
        }
        match (name, run) {
            ("hexbot_notify", Some(run)) => heartbeat::notify(
                &self.home,
                &self.events,
                owner,
                &s.bot,
                run,
                required(args, "message")?,
            ),
            _ => match args["action"].as_str().unwrap_or("read") {
                "read" => Ok(json!({
                    "text": heartbeat::read(&self.home, &s.bot)?,
                    "cap": heartbeat::FILE_CAP,
                    "every_minutes": heartbeat::EVERY_MINUTES
                })),
                "write" => {
                    let text = args["text"]
                        .as_str()
                        .ok_or_else(|| Error::new(4200, "missing parameter: text"))?;
                    // A heartbeat writes it straight after reading the web, and
                    // the next one reads it as its instructions.
                    check_memory_edit(&heartbeat::read(&self.home, &s.bot)?, text)?;
                    heartbeat::write(&self.home, &self.events, owner, &s.bot, text)?;
                    Ok(json!({
                        "saved": true,
                        "text": text,
                        "note": "The next heartbeat works through the new checklist."
                    }))
                }
                other => Err(Error::new(
                    4202,
                    format!("unknown action for hexbot_heartbeat: {other}"),
                )),
            },
        }
    }

    /// Called once the App exists, and again when it moves to another address.
    pub fn set_dispatcher(&self, app: Weak<crate::server::App>) {
        *self.dispatcher.lock().unwrap() = Some(app);
    }

    /// Runs a daemon method through the App, the same way a client would.
    fn dispatch<'a>(
        &self,
        owner: &'a str,
        method: &'a str,
        params: Value,
    ) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<Value>> + Send + 'a>> {
        let app = self
            .dispatcher
            .lock()
            .unwrap()
            .as_ref()
            .and_then(Weak::upgrade);
        Box::pin(async move {
            let app = app.ok_or_else(|| Error::new(5201, "daemon is stopping"))?;
            app.call(owner, method, &params).await
        })
    }

    /// A watched plugin tool is called from then on, outside this chat or room,
    /// so the mode of the job's bot counts too; the gate asks for the chat's.
    pub(super) async fn confirm_watch(
        &self,
        s: &Live,
        name: &str,
        bot: &str,
        args: &Value,
    ) -> Result<()> {
        if let Some(server) = args["watch"]["server"].as_str()
            && bot_approval(&self.home, bot)? == "manual"
            && approval_mode_at(&self.home, &s.owner, &s.stored)? != "manual"
        {
            let tool = args["watch"]["tool"].as_str().unwrap_or("");
            let title = format!("Call {server}/{tool} every minute for {bot}'s scheduled job");
            self.confirm(s, name, title, args).await?;
        }
        Ok(())
    }

    pub(super) async fn confirm(
        &self,
        s: &Live,
        tool: &str,
        title: String,
        args: &Value,
    ) -> Result<()> {
        let request = json!({"tool":tool,"toolCall":{"title":title},"input":args,"reason":"The primary bot always asks before this."});
        if !self.ask_approval(s, request, true).await? {
            return Err(Error::new(4302, "The user denied this action."));
        }
        Ok(())
    }

    /// The providers the user has connected, as Settings, Providers lists them.
    async fn connected_providers(&self, owner: &str) -> Result<Vec<Value>> {
        let result = self
            .dispatch(owner, "hexbot.providers.list", json!({}))
            .await?;
        Ok(result["providers"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|p| p["configured"] == true)
            .map(|p| json!({"id":p["id"],"label":p["label"]}))
            .collect())
    }

    /// A bot runs only on a provider the user has connected; the primary bot
    /// never assumes one. A new bot without a model takes the default from
    /// Settings when that is on its provider; otherwise the bot has to ask.
    async fn choose_model(&self, owner: &str, action: &str, patch: &mut Value) -> Result<()> {
        for key in ["provider", "model"] {
            if patch[key].as_str().is_some_and(|v| v.trim().is_empty()) {
                patch.as_object_mut().unwrap().remove(key);
            }
        }
        let providers = self.connected_providers(owner).await?;
        if let Some(provider) = patch["provider"].as_str().map(str::to_owned) {
            patch["provider"] = json!(check_connected(&providers, &provider)?);
        }
        if action != "create" {
            return Ok(());
        }
        let provider = patch["provider"].as_str().map(str::to_owned);
        if patch.get("model").is_some() {
            if provider.is_none() {
                return Err(Error::new(
                    4202,
                    format!(
                        "model needs its provider, the id of a connected one. {}",
                        provider_choices(&providers)
                    ),
                ));
            }
            return Ok(());
        }
        // No model named: the default from Settings, when it is on the chosen
        // provider or none was chosen. A provider alone would leave the bot
        // to Pi's own default.
        let settings = self
            .dispatch(owner, "hexbot.settings.get", json!({}))
            .await?;
        let default = settings["default_model"]
            .as_str()
            .and_then(|s| s.split_once('/'));
        match (provider, default) {
            (None, Some((provider, model))) => {
                patch["provider"] = json!(check_connected(&providers, provider)?);
                patch["model"] = json!(model);
            }
            (Some(id), Some((provider, model)))
                if crate::providers::canonical_provider(provider) == id =>
            {
                patch["model"] = json!(model);
            }
            (None, None) => {
                return Err(Error::new(
                    4202,
                    format!(
                        "No model chosen, and Settings has no default model. Ask the user which provider and model the bot should use. {}",
                        provider_choices(&providers)
                    ),
                ));
            }
            (Some(id), _) => {
                return Err(Error::new(
                    4202,
                    format!(
                        "No model chosen for {id}. Ask the user which model on {id} the bot should use."
                    ),
                ));
            }
        }
        Ok(())
    }

    pub(super) async fn primary_tool(&self, s: &Live, name: &str, args: &Value) -> Result<Value> {
        // The tools are frozen into the primary bot's own chat only; a
        // job or a delegate never gets them, but refuse here too.
        let settings = self.session_settings(s)?;
        if !s.tools.iter().any(|t| t["name"] == name)
            || settings["job"].is_string()
            || !shows_visuals(&self.home, &s.stored)?
        {
            return Err(Error::new(4210, "This tool is disabled for this section."));
        }
        let owner = s.owner.as_str();
        let action = required(args, "action")?;
        match (name, action) {
            ("hexbot_bots", "list") => {
                let result = self.dispatch(owner, "hexbot.bots.list", json!({})).await?;
                let bots = result["bots"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|b| compact_bot(b, args["include_persona"] == true))
                    .collect::<Vec<_>>();
                let providers = self.connected_providers(owner).await?;
                let settings = self
                    .dispatch(owner, "hexbot.settings.get", json!({}))
                    .await?;
                Ok(json!({
                    "bots":bots,
                    "providers":providers,
                    "default_model":settings["default_model"]
                }))
            }
            ("hexbot_bots", "get") => {
                let result = self
                    .dispatch(
                        owner,
                        "hexbot.bots.get",
                        json!({"name":required(args,"name")?}),
                    )
                    .await?;
                Ok(json!({"bot":compact_bot(&result["bot"], true)}))
            }
            ("hexbot_bots", "create" | "update") => {
                let mut patch = pick(args, BOT_FIELDS);
                required(&patch, "name")?;
                // Schemas stay plain strings for every provider; empty clears the override.
                for key in ["workdir", "reasoning_effort"] {
                    if patch[key].as_str().is_some_and(|v| v.trim().is_empty()) {
                        patch[key] = Value::Null;
                    }
                }
                if action == "create"
                    || patch.get("provider").is_some()
                    || patch.get("model").is_some()
                {
                    self.choose_model(owner, action, &mut patch).await?;
                }
                if ["approval_mode", "workdir"]
                    .iter()
                    .any(|k| patch.get(*k).is_some())
                {
                    let target = patch["name"].as_str().unwrap_or("");
                    let mut changes = vec![];
                    if let Some(mode) = patch["approval_mode"].as_str() {
                        changes.push(format!("approval mode to {}", approval_label(mode)));
                    }
                    if patch.get("workdir").is_some() {
                        changes.push(format!(
                            "working folder to {}",
                            patch["workdir"]
                                .as_str()
                                .unwrap_or("the Settings workspace")
                        ));
                    }
                    let verb = if action == "create" {
                        "Create"
                    } else {
                        "Change"
                    };
                    self.confirm(
                        s,
                        name,
                        format!("{verb} {target}: set {}", changes.join(" and ")),
                        args,
                    )
                    .await?;
                }
                let method = if action == "create" {
                    "hexbot.bots.create"
                } else {
                    "hexbot.bots.update"
                };
                let result = self.dispatch(owner, method, patch).await?;
                Ok(json!({"bot":compact_bot(&result["bot"], false)}))
            }
            ("hexbot_bots", "delete") => {
                let target = required(args, "name")?;
                crate::catalog::check_deletable(&self.home, owner, target)?;
                self.confirm(
                    s,
                    name,
                    format!("Delete the bot {target} and its chat"),
                    args,
                )
                .await?;
                self.dispatch(owner, "hexbot.bots.delete", json!({"name":target}))
                    .await
            }
            ("hexbot_rooms", "list") => {
                self.dispatch(
                    owner,
                    "hexbot.rooms.list",
                    json!({"include_archived":args["include_archived"] == true}),
                )
                .await
            }
            ("hexbot_rooms", "get" | "archive" | "unarchive") => {
                let method = format!("hexbot.rooms.{action}");
                self.dispatch(owner, &method, json!({"id":required(args,"id")?}))
                    .await
            }
            ("hexbot_rooms", "create" | "update") => {
                let mut patch = pick(args, ROOM_FIELDS);
                if patch["main_bot"]
                    .as_str()
                    .is_some_and(|b| b.trim().is_empty())
                {
                    patch["main_bot"] = Value::Null;
                }
                if action == "create" {
                    patch.as_object_mut().unwrap().remove("id");
                } else {
                    required(&patch, "id")?;
                }
                // A room's mode governs every bot's sandbox in it, so it asks like a bot's.
                if let Some(mode) = patch["approval_mode"].as_str() {
                    let title = patch["name"]
                        .as_str()
                        .or(patch["id"].as_str())
                        .unwrap_or("the room");
                    let verb = if action == "create" {
                        "Create"
                    } else {
                        "Change"
                    };
                    self.confirm(
                        s,
                        name,
                        format!(
                            "{verb} {title}: set approval mode to {}",
                            approval_label(mode)
                        ),
                        args,
                    )
                    .await?;
                }
                let method = format!("hexbot.rooms.{action}");
                self.dispatch(owner, &method, patch).await
            }
            ("hexbot_rooms", "add_member") => {
                let room = required(args, "id")?;
                let bot = required(args, "bot")?;
                self.dispatch(
                    owner,
                    "hexbot.rooms.add_member",
                    json!({"id":room,"bot":bot}),
                )
                .await
            }
            ("hexbot_rooms", "remove_member") => {
                let room = required(args, "id")?;
                let bot = required(args, "bot")?;
                // The daemon refuses to empty the room in the same statement
                // that removes the bot, so only a removal that deletes it asks.
                let kept = self
                    .dispatch(
                        owner,
                        "hexbot.rooms.remove_member",
                        json!({"id":room,"bot":bot,"keep_room":true}),
                    )
                    .await;
                match kept {
                    Err(error) if error.code == crate::rooms::LAST_BOT => {
                        let current = crate::rooms::get(&self.home, owner, room)?;
                        let title = current["name"].as_str().unwrap_or(room);
                        self.confirm(
                            s,
                            name,
                            format!("Remove {bot}, the last bot, and delete the room {title}"),
                            args,
                        )
                        .await?;
                        self.dispatch(
                            owner,
                            "hexbot.rooms.remove_member",
                            json!({"id":room,"bot":bot}),
                        )
                        .await
                    }
                    other => other,
                }
            }
            ("hexbot_rooms", "delete") => {
                let room = required(args, "id")?;
                let current = crate::rooms::get(&self.home, owner, room)?;
                let title = current["name"].as_str().unwrap_or(room);
                self.confirm(
                    s,
                    name,
                    format!("Delete the room {title} and its history"),
                    args,
                )
                .await?;
                self.dispatch(owner, "hexbot.rooms.delete", json!({"id":room}))
                    .await
            }
            ("hexbot_jobs", "list") => {
                self.dispatch(
                    owner,
                    "hexbot.jobs.list",
                    pick(args, &["bot", "include_disabled"]),
                )
                .await
            }
            ("hexbot_jobs", _) => {
                let bot = required(args, "bot")?;
                common::bot_owner(&self.home, owner, bot)?;
                if action == "remove" {
                    let job = required(args, "job_id")?;
                    self.confirm(s, name, format!("Remove {bot}'s scheduled job {job}"), args)
                        .await?;
                }
                if !["create", "update", "pause", "resume", "remove", "run"].contains(&action) {
                    return Err(Error::new(
                        4202,
                        format!("unknown action for {name}: {action}"),
                    ));
                }
                // Scripts and monitors stay with the bot's own cronjob_manage.
                // The jobs method tells paired clients the jobs changed.
                let mut job = pick(args, JOB_FIELDS);
                job.as_object_mut().unwrap().remove("action");
                // An unattended job's folder is where its tools work, so it asks like a bot's.
                // Clearing it moves the job too, so any folder asks.
                if matches!(action, "create" | "update")
                    && let Some(folder) = job_folder(&job)
                {
                    self.confirm(
                        s,
                        name,
                        format!("Run {bot}'s scheduled job in {folder}"),
                        args,
                    )
                    .await?;
                }
                self.confirm_watch(s, name, bot, args).await?;
                if job["repeat"] == 0 {
                    job["repeat"] = Value::Null;
                }
                // A job a bot schedules reports back unless the user asked for quiet.
                if action == "create" && job["notify"].is_null() {
                    job["notify"] = json!(true);
                }
                job["bot"] = json!(bot);
                let method = format!("hexbot.jobs.{action}");
                let mut done = self.dispatch(owner, &method, job).await?;
                // It may come from an account only that bot was given.
                if bot != s.bot && done["watching_now"].is_string() {
                    done["watching_now"] = json!(format!("Only {bot} can see it."));
                }
                Ok(done)
            }
            ("hexbot_settings", "get") => {
                self.dispatch(owner, "hexbot.settings.get", json!({})).await
            }
            ("hexbot_settings", "set") => {
                let patch = args["patch"]
                    .as_object()
                    .filter(|p| !p.is_empty())
                    .ok_or_else(|| Error::new(4200, "missing parameter: patch"))?;
                if let Some(key) = patch.keys().find(|k| !SETTINGS.contains(&k.as_str())) {
                    return Err(Error::new(
                        4201,
                        format!("{key} can only be changed by the user in Settings"),
                    ));
                }
                // A model choice lands with its provider's id, whatever name the bot used.
                let mut patch = patch.clone();
                let mut providers = None;
                for key in ["default_model", "fallback_model", "review_model"] {
                    if let Some(choice) = patch.get(key).and_then(Value::as_str).map(str::to_owned)
                    {
                        let (provider, model) = choice.split_once('/').unwrap_or((&choice, ""));
                        if providers.is_none() {
                            providers = Some(self.connected_providers(owner).await?);
                        }
                        let id = check_connected(providers.as_deref().unwrap(), provider)?;
                        if !model.is_empty() {
                            patch.insert(key.into(), json!(format!("{id}/{model}")));
                        }
                    }
                }
                let summary = settings_summary(&patch);
                self.confirm(s, name, format!("Change settings: {summary}"), args)
                    .await?;
                self.dispatch(owner, "hexbot.settings.set", json!({"patch":patch}))
                    .await
            }
            ("hexbot_settings", "skill") => {
                let skill = required(args, "name")?;
                let enabled = args["enabled"]
                    .as_bool()
                    .ok_or_else(|| Error::new(4200, "missing parameter: enabled"))?;
                let verb = if enabled { "Turn on" } else { "Turn off" };
                self.confirm(
                    s,
                    name,
                    format!("{verb} the skill {skill} in Settings"),
                    args,
                )
                .await?;
                self.dispatch(
                    owner,
                    "hexbot.skills.set_global",
                    json!({"name":skill,"enabled":enabled}),
                )
                .await
            }
            ("hexbot_settings", "connector") => {
                let id = required(args, "id")?;
                let bot = required(args, "bot")?;
                let enabled = args["enabled"]
                    .as_bool()
                    .ok_or_else(|| Error::new(4200, "missing parameter: enabled"))?;
                let verb = if enabled { "Turn on" } else { "Turn off" };
                self.confirm(
                    s,
                    name,
                    format!("{verb} the {id} connector for {bot}"),
                    args,
                )
                .await?;
                self.dispatch(
                    owner,
                    "hexbot.connectors.set_for_bot",
                    json!({"id":id,"bot":bot,"enabled":enabled}),
                )
                .await
            }
            _ => Err(Error::new(
                4202,
                format!("unknown action for {name}: {action}"),
            )),
        }
    }
}

/// The connected providers as the primary bot tells the user about them.
fn provider_choices(providers: &[Value]) -> String {
    if providers.is_empty() {
        return "No provider is connected yet; the user adds one in Settings, Providers.".into();
    }
    let names = providers
        .iter()
        .map(|p| {
            format!(
                "{} ({})",
                p["label"].as_str().unwrap_or(""),
                p["id"].as_str().unwrap_or("")
            )
        })
        .collect::<Vec<_>>()
        .join(", ");
    format!("Connected providers: {names}.")
}

/// The connected provider's id for a name the bot used, such as claude or
/// codex. Refuses one the user has not connected, naming the ones they have.
fn check_connected(providers: &[Value], provider: &str) -> Result<String> {
    let id = crate::providers::canonical_provider(provider);
    if let Some(row) = providers.iter().find(|p| p["id"] == id) {
        return Ok(row["id"].as_str().unwrap_or(&id).to_owned());
    }
    Err(Error::new(
        4202,
        format!(
            "{provider} isn't connected, so a bot can't run on it. Ask the user which to use. {}",
            provider_choices(providers)
        ),
    ))
}

/// The folder a job create or update moves the job to, if it names one;
/// an empty or null `workdir` is the Settings workspace.
pub(super) fn job_folder(args: &Value) -> Option<String> {
    let value = args.get("workdir")?;
    Some(
        value
            .as_str()
            .map(str::trim)
            .filter(|w| !w.is_empty())
            .unwrap_or("the Settings workspace")
            .to_owned(),
    )
}

/// What the approval card says a settings change does, in the words Settings uses.
fn settings_summary(patch: &serde_json::Map<String, Value>) -> String {
    patch
        .iter()
        .map(|(k, v)| {
            let value = match v {
                Value::String(mode) if k == "approval_mode" => approval_label(mode).to_owned(),
                Value::String(v) => v.clone(),
                Value::Bool(on) => if *on { "on" } else { "off" }.to_owned(),
                Value::Null if k == "review_model" => "each bot's own model".to_owned(),
                Value::Null => "none".to_owned(),
                v => v.to_string(),
            };
            format!("{} to {value}", setting_label(k))
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// A name from `SETTINGS` as the user reads it.
fn setting_label(key: &str) -> &str {
    match key {
        "approval_mode" => "approval mode",
        "default_model" => "default model",
        "default_reasoning_effort" => "reasoning for new bots",
        "default_fast" => "fast mode for new bots",
        "fallback_model" => "fallback model",
        "review_model" => "review model",
        "workspace_dir" => "workspace folder",
        "dream_enabled" => "dreaming",
        "dream_time" => "dream time",
        "room_bot_turns_per_human_turn" => "bot turns per message in rooms",
        "room_budget_tokens_per_human_turn" => "token budget per message in rooms",
        "bot_daily_token_budget" => "daily token budget for each bot",
        "soul_char_limit" => "soul limit in characters",
        "memory_char_limit" => "memory limit in characters",
        other => other,
    }
}

fn approval_label(mode: &str) -> &str {
    match mode {
        "smart" => "Auto",
        "manual" => "Manual",
        "off" => "Bypass",
        "inherit" => "the Settings default",
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn computer_use_is_a_plugin_not_a_bot_tool_the_primary_bot_sets() {
        let bots = descriptors()
            .into_iter()
            .find(|d| d["name"] == "hexbot_bots")
            .unwrap();
        let tools = &bots["parameters"]["properties"]["tools"]["items"]["enum"];
        assert!(tools.as_array().unwrap().contains(&json!("terminal")));
        // The daemon ignores computer_use in a tool list, so the schema never
        // offers a switch that would do nothing.
        assert!(!tools.as_array().unwrap().contains(&json!("computer_use")));
    }

    #[test]
    fn only_the_user_can_turn_on_usage_data() {
        // Consent to usage data is the user's alone (DESIGN.md, "Security and privacy").
        assert!(!SETTINGS.contains(&"usage_data"));
    }

    #[test]
    fn only_connected_providers_pass_and_the_refusal_names_them() {
        let providers = vec![json!({"id":"openai-codex","label":"OpenAI Codex"})];
        // Any name for a provider lands as its id.
        assert_eq!(
            check_connected(&providers, "codex").unwrap(),
            "openai-codex"
        );
        assert_eq!(
            check_connected(&providers, "Codex").unwrap(),
            "openai-codex"
        );
        assert_eq!(
            check_connected(&providers, "openai-codex").unwrap(),
            "openai-codex"
        );
        let err = check_connected(&providers, "openrouter").unwrap_err();
        assert_eq!(err.code, 4202);
        assert_eq!(
            err.message,
            "openrouter isn't connected, so a bot can't run on it. Ask the user which to use. Connected providers: OpenAI Codex (openai-codex)."
        );
        assert!(
            check_connected(&[], "openrouter")
                .unwrap_err()
                .message
                .ends_with(
                    "No provider is connected yet; the user adds one in Settings, Providers."
                )
        );
    }

    #[test]
    fn settings_changes_read_in_plain_words() {
        let patch = json!({"approval_mode":"off","dream_time":"04:30"});
        assert_eq!(
            settings_summary(patch.as_object().unwrap()),
            "approval mode to Bypass, dream time to 04:30"
        );
        let patch = json!({"dream_enabled":false,"fallback_model":null});
        assert_eq!(
            settings_summary(patch.as_object().unwrap()),
            "dreaming to off, fallback model to none"
        );
        let patch = json!({"review_model":null});
        assert_eq!(
            settings_summary(patch.as_object().unwrap()),
            "review model to each bot's own model"
        );
        for key in SETTINGS {
            assert_ne!(setting_label(key), *key);
        }
    }
}
