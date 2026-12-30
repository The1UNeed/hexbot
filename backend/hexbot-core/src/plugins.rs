//! Plugins: one view over connectors, MCP servers and skills, and the bots
//! each is given to. Setup stays with each kind (`hexbot.connectors.setup`,
//! the skill's own prerequisites); this module lists what is ready and
//! assigns it to bots in one call. Computer Use is one of its connectors:
//! the screens of a bot's environments, which Settings, Devices chooses
//! (`machines.rs`).
//!
//! A package installs an MCP server with the skills that explain it, or
//! several skills, as one plugin. It lives in `plugins/<name>/` as
//! `plugin.json` and a `skills/` folder; its server is a daemon-level entry
//! in `mcp_servers` marked `plugin: <name>`, given to bots like any other.
pub(crate) mod collections;

use crate::{
    Error, Result,
    common::{self, *},
    connectors, db, skills,
};
use serde_json::{Value, json};
use std::{
    collections::BTreeSet,
    fs,
    path::{Path, PathBuf},
};

/// The caller's bots, by name.
pub(crate) fn own_bots(home: &Path, caller: &str) -> Result<Vec<String>> {
    owned_bots(&db::open(home)?, caller)
}

fn only(bots: &Value, own: &[String]) -> Value {
    json!(
        bots.as_array()
            .into_iter()
            .flatten()
            .filter(|b| own.iter().any(|o| *b == o.as_str()))
            .collect::<Vec<_>>()
    )
}

fn connector_rows(home: &Path, own: &[String], bot: Option<&str>) -> Result<Vec<Value>> {
    let mut rows = connectors::list(home, bot)?["connectors"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let config = read_config(home)?;
    // The skills each connector comes with, as a package lists its own.
    let library = skills::resolve(home, None)?;
    let catalog = connectors::catalog();
    // A package's server is listed, given and removed with its package.
    rows.retain(|row| {
        row["mcp"]["name"]
            .as_str()
            .is_none_or(|name| !config["mcp_servers"][name]["plugin"].is_string())
    });
    for row in &mut rows {
        row["kind"] = json!("connector");
        if let Some(spec) = catalog.iter().find(|s| s["id"] == row["id"]) {
            row["skills"] = json!(
                skills::of_connector(spec)
                    .iter()
                    .filter_map(|name| library.iter().find(|s| &s.name == name))
                    // One switched off for every bot is turned back on here.
                    .map(|s| json!({"name": s.name, "description": s.description, "disabled_globally": s.disabled_globally}))
                    .collect::<Vec<_>>()
            );
        }
        if let Some(name) = row["mcp"]["name"].as_str() {
            let entry = &config["mcp_servers"][name];
            row["server"] = server_details(entry);
        }
        // A switched-off server is still given to the bots on its stored list;
        // one still waiting for a value is given to nobody yet.
        let id = row["id"].as_str().unwrap_or("").to_owned();
        let bots = match id.strip_prefix("mcp:") {
            Some(server)
                if connectors::missing_values(&config["mcp_servers"][server]).is_empty()
                    && !crate::mcp_oauth::needed(home, server, &config["mcp_servers"][server]) =>
            {
                json!(connectors::mcp_bots(home, server)?)
            }
            Some(server) => {
                row["waiting_bots"] = only(&json!(connectors::mcp_bots(home, server)?), own);
                json!([])
            }
            None => row["enabled_bots"].clone(),
        };
        row["bots"] = only(&bots, own);
        for key in ["ready_bots", "waiting_bots"] {
            if row[key].is_array() {
                row[key] = only(&row[key], own);
            }
        }
    }
    // Discord and WeChat are set up in each bot's own settings; Plugins turns
    // them on.
    for mut chat in [
        crate::discord::plugin_row(home, own)?,
        crate::wechat::plugin_row(home, own)?,
    ] {
        chat["enabled_for_bot"] = json!(bot.map(|b| {
            chat["bots"]
                .as_array()
                .is_some_and(|bots| bots.iter().any(|n| n == b))
        }));
        rows.push(chat);
    }
    Ok(rows)
}

/// What turns a chat app on and off for bots, when `id` is one.
type SetEnabled = fn(&Path, &str, &[(&str, bool)]) -> Result<()>;
fn chat_app(kind: &str, id: &str) -> Option<SetEnabled> {
    match (kind, id) {
        ("connector", "discord") => Some(crate::discord::set_enabled_for),
        ("connector", "wechat") => Some(crate::wechat::set_enabled_for),
        _ => None,
    }
}

/// Each of the caller's bots with its skills. Discovery is shared, so a
/// roster of hundreds reads the skill folders once.
fn skills_per_bot(home: &Path, own: &[String]) -> Result<Vec<(String, Vec<skills::Skill>)>> {
    Ok(own
        .iter()
        .cloned()
        .zip(skills::resolve_for_bots(
            home,
            own.iter().map(String::as_str),
        )?)
        .collect())
}

fn skill_rows(home: &Path, own: &[String], bot: Option<&str>) -> Result<Vec<Value>> {
    skill_rows_of(home, bot, &skills_per_bot(home, own)?)
}

fn skill_rows_of(
    home: &Path,
    bot: Option<&str>,
    per_bot: &[(String, Vec<skills::Skill>)],
) -> Result<Vec<Value>> {
    // With a bot, each row is that bot's own view: its grant, its private
    // skills and the keys in its `.env`.
    let listed = match bot.and_then(|b| per_bot.iter().find(|(name, _)| name == b)) {
        Some((_, list)) => list.clone(),
        None => skills::resolve(home, None)?,
    };
    let mut rows = vec![];
    // A package's skills are listed with it, and a connector's with that
    // connector, as is the skill a skill-backed connector such as Notion is:
    // each comes and goes with what brought it.
    let of_connectors = connectors::catalog()
        .iter()
        .flat_map(skills::of_connector)
        .collect::<BTreeSet<_>>();
    for skill in listed.into_iter().filter(|s| {
        s.plugin.is_none() && s.connectors.is_empty() && !of_connectors.contains(&s.name)
    }) {
        // A grant counts once the skill has what it needs for that bot.
        let given = per_bot
            .iter()
            .filter(|(_, list)| {
                list.iter()
                    .any(|s| s.name == skill.name && s.enabled_for_bot && s.ready)
            })
            .map(|(b, _)| b.as_str())
            .collect::<Vec<_>>();
        // Set up for a bot when it has what it needs there, as through a
        // key in that bot's own `.env`.
        let ready_bots = per_bot
            .iter()
            .filter(|(_, list)| list.iter().any(|s| s.name == skill.name && s.ready))
            .map(|(b, _)| b.as_str())
            .collect::<Vec<_>>();
        let mut row = json!(skill);
        row["kind"] = json!("skill");
        row["id"] = json!(skill.name);
        row["bots"] = json!(given);
        row["ready_bots"] = json!(ready_bots);
        // On for a bot but waiting for what it needs: kept, and given once set up.
        row["waiting_bots"] = json!(
            per_bot
                .iter()
                .filter(|(_, list)| {
                    list.iter()
                        .any(|s| s.name == skill.name && s.enabled_for_bot && !s.ready)
                })
                .map(|(b, _)| b.as_str())
                .collect::<Vec<_>>()
        );
        row.as_object_mut().unwrap().remove("path");
        rows.push(row);
    }
    Ok(rows)
}

pub(crate) fn list(home: &Path, caller: &str, bot: Option<&str>) -> Result<Value> {
    let own = own_bots(home, caller)?;
    // Every row asks about every bot; the roster is read once for all of them.
    let _listed = connectors::Listed::hold(home)?;
    // Read once for the skills and the packages: with hundreds of bots it
    // is most of the work.
    let per_bot = skills_per_bot(home, &own)?;
    Ok(json!({
        "vault_provider": crate::vault::provider(home, caller)?,
        "connectors": connector_rows(home, &own, bot)?,
        "skills": skill_rows_of(home, bot, &per_bot)?,
        // Clients from before Settings, Manuals, still read this list.
        "capabilities": [],
        "collections": collections::listed(home)?,
        "packages": package_rows_of(home, &own, bot, &per_bot)?,
    }))
}

pub(crate) fn find(home: &Path, caller: &str, kind: &str, id: &str) -> Result<Value> {
    find_for(home, caller, kind, id, None)
}

/// A row as `list` gives it, with `enabled_for_bot` when a bot is named.
pub(crate) fn find_for(
    home: &Path,
    caller: &str,
    kind: &str,
    id: &str,
    bot: Option<&str>,
) -> Result<Value> {
    let own = own_bots(home, caller)?;
    let rows = match kind {
        "connector" => connector_rows(home, &own, bot)?,
        "skill" => skill_rows(home, &own, bot)?,
        "package" => package_rows(home, &own, bot)?,
        _ => return Err(Error::new(4202, format!("unknown plugin kind: {kind}"))),
    };
    rows.into_iter()
        .find(|row| row["id"] == id)
        .ok_or_else(|| Error::new(4213, format!("unknown {kind}: {id}")))
}

/// Give a plugin to exactly the caller's bots in `bots`. A plugin that is
/// not set up can be taken away from bots but not given to them.
pub(crate) fn set_bots(home: &Path, caller: &str, p: &Value) -> Result<Value> {
    let kind = required(p, "kind")?;
    let id = required(p, "id")?;
    if kind == "package" {
        let current = find(home, caller, kind, id)?;
        // What is stored, not what is shown: keeping a bot a package was
        // given before setup is not giving it.
        let given = stored_package_bots(home, &own_bots(home, caller)?, id)?;
        let chosen = connectors::chosen_bots(home, caller, &[], &p["bots"])?;
        if chosen
            .iter()
            .any(|b| !given.contains(b) && !ready_for_bot(&current, b))
        {
            return Err(connectors::not_set_up(id));
        }
        // A bot that keeps the package keeps the parts it has.
        let own = own_bots(home, caller)?;
        let changed = own
            .iter()
            .filter(|b| given.contains(b) != chosen.contains(b))
            .cloned()
            .collect::<Vec<_>>();
        assign_package(home, &changed, id, &chosen)?;
        // Choosing every bot means every bot, including later ones.
        let scope = (!own.iter().all(|b| chosen.contains(b))).then_some(chosen);
        set_scope(home, id, scope.as_deref())?;
        return Ok(json!({"plugin": find(home, caller, kind, id)?}));
    }
    let current = find(home, caller, kind, id)?;
    let own = own_bots(home, caller)?;
    // Every bot is asked about in turn; the roster is read once for all of them.
    let _listed = connectors::Listed::hold(home)?;
    if let Some(set_enabled_for) = chat_app(kind, id) {
        let chosen = connectors::chosen_bots(home, caller, &[], &p["bots"])?;
        let was = |bot: &str| {
            current["bots"]
                .as_array()
                .is_some_and(|b| b.iter().any(|n| n == bot))
        };
        // A connected bot refuses to lose it, and then no bot changes.
        let changes = own
            .iter()
            .map(|bot| (bot.as_str(), chosen.contains(bot)))
            .filter(|(bot, on)| *on != was(bot))
            .collect::<Vec<_>>();
        set_enabled_for(home, caller, &changes)?;
        return Ok(json!({"plugin": find(home, caller, kind, id)?}));
    }
    // A switched-off server is still given to the bots on its stored list.
    let current_bots = match id.strip_prefix("mcp:").filter(|_| kind == "connector") {
        Some(server) => connectors::mcp_bots(home, server)?
            .into_iter()
            .filter(|b| own.contains(b))
            .collect(),
        // What is stored, not what is shown: a grant left on before setup
        // can still be taken away.
        None => {
            let mut stored = vec![];
            for bot in &own {
                let on = match kind {
                    "skill" => skills::resolve(home, Some(bot))?
                        .iter()
                        .any(|s| s.name == id && s.enabled_for_bot),
                    _ => connectors::enabled(home, bot, id)?,
                };
                if on {
                    stored.push(bot.clone());
                }
            }
            stored
        }
    };
    let chosen = connectors::chosen_bots(home, caller, &current_bots, &p["bots"])?;
    let wanted = |bot: &str| chosen.iter().any(|b| b == bot);
    // A skill or connector can be ready for one bot through a key in that
    // bot's `.env`.
    let ready_for = |bot: &str| -> Result<bool> {
        match kind {
            "skill" => Ok(skills::resolve(home, Some(bot))?
                .iter()
                .any(|s| s.name == id && s.ready)),
            "connector" if !id.starts_with("mcp:") => connectors::ready_for(home, bot, id),
            _ => Ok(current["ready"] == true),
        }
    };
    let mut blocked = false;
    for bot in own
        .iter()
        .filter(|b| wanted(b) && !current_bots.contains(b))
    {
        blocked |= !ready_for(bot)?;
    }
    let not_set_up = || connectors::not_set_up(current["name"].as_str().unwrap_or(id));
    if blocked {
        return Err(not_set_up());
    }
    match kind {
        "connector" if id.starts_with("mcp:") => {
            let server = &id["mcp:".len()..];
            connectors::change_mcp_bots(home, server, |bots| {
                // Checked again on the list as it is under the lock, so a
                // concurrent change can't turn keeping a bot into giving it.
                if current["ready"] != true && own.iter().any(|b| wanted(b) && !bots.contains(b)) {
                    return Err(not_set_up());
                }
                bots.retain(|b| !own.contains(b));
                bots.extend(chosen.iter().filter(|b| own.contains(b)).cloned());
                Ok(())
            })?;
        }
        "connector" => {
            for bot in &own {
                if wanted(bot) != current_bots.contains(bot) {
                    connectors::set_enabled(home, bot, id, wanted(bot))?;
                }
            }
        }
        // `find` above refused any other kind.
        _ => {
            let _guard = skills::LOCK
                .write()
                .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
            for bot in &own {
                if wanted(bot) != current_bots.contains(bot) {
                    skills::find_unlocked(home, Some(bot), id)?;
                    skills::set_enabled(home, Some(bot), id, wanted(bot))?;
                }
            }
        }
    }
    Ok(json!({"plugin": find(home, caller, kind, id)?}))
}

pub fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    if !method.starts_with("hexbot.plugins.") {
        return None;
    }
    Some((|| {
        common::user(home, caller)?;
        let bot = p["bot"].as_str().filter(|s| !s.is_empty());
        if let Some(bot) = bot {
            bot_owner(home, caller, bot)?;
        }
        match method {
            "hexbot.plugins.list" => list(home, caller, bot),
            "hexbot.plugins.set_bots" => set_bots(home, caller, p),
            "hexbot.plugins.install" => {
                let package = parse(p)?;
                let bots = match p.get("bots") {
                    None | Some(Value::Null) => None,
                    Some(value) => Some(connectors::chosen_bots(home, caller, &[], value)?),
                };
                install(home, caller, &package, None, bots.as_deref())?;
                Ok(json!({"plugin": find(home, caller, "package", &package.name)?}))
            }
            "hexbot.plugins.configure" => {
                let kind = required(p, "kind")?;
                let id = required(p, "id")?;
                configure(home, &server_of(kind, id)?, p)?;
                Ok(json!({"plugin": find(home, caller, kind, id)?}))
            }
            "hexbot.plugins.remove" => {
                if required(p, "kind")? != "package" {
                    return Err(Error::new(
                        4202,
                        "Only packages are removed here. Remove a server or a skill where it was added.",
                    ));
                }
                remove(home, required(p, "id")?)?;
                Ok(json!({"removed": true}))
            }
            _ => Err(Error::new(-32601, "method not found")),
        }
    })())
}

// ---------------------------------------------------------------------------
// Packages
// ---------------------------------------------------------------------------

const MAX_SKILLS: usize = 20;
const MAX_DESCRIPTION: usize = 300;

pub(crate) fn packages_root(home: &Path) -> PathBuf {
    home.join("plugins")
}

/// Installed packages, sorted. A folder without `plugin.json` is not one;
/// dot folders are installs still being staged.
pub(crate) fn package_names(home: &Path) -> Result<Vec<String>> {
    let mut out = vec![];
    let Ok(entries) = fs::read_dir(packages_root(home)) else {
        return Ok(out);
    };
    for entry in entries {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        if entry.file_type()?.is_dir()
            && skills::valid_skill_name(&name).is_ok()
            && entry.path().join("plugin.json").is_file()
        {
            out.push(name);
        }
    }
    out.sort();
    Ok(out)
}

fn manifest(home: &Path, name: &str) -> Result<Value> {
    skills::valid_skill_name(name)?;
    let path = packages_root(home).join(name).join("plugin.json");
    skills::safe_path(home, &path)?;
    if !path.is_file() {
        return Err(Error::new(4213, format!("unknown package: {name}")));
    }
    serde_json::from_str(&common::read_regular_text(&path, 64 * 1024)?)
        .map_err(|e| Error::new(5200, format!("plugin {name} is damaged: {e}")))
}

fn write_manifest(home: &Path, name: &str, manifest: &Value) -> Result<()> {
    common::atomic_write(
        &packages_root(home).join(name).join("plugin.json"),
        serde_json::to_string_pretty(manifest)
            .expect("json")
            .as_bytes(),
    )
}

/// A package to install, checked before anyone is asked about it.
#[derive(Debug)]
pub(crate) struct Package {
    pub name: String,
    pub description: String,
    pub server: Option<Value>,
    pub skills: Vec<(String, String)>,
    /// The collection it came from, whatever name the user gave it.
    collection: Option<String>,
    /// Verified collection files, including scripts, references and license.
    files: Option<tempfile::TempDir>,
}

impl Package {
    /// What the package does, as the approval card says it.
    pub fn summary(&self) -> String {
        let mut parts = vec![];
        if let Some(server) = &self.server {
            parts.push(match server["url"].as_str() {
                Some(url) => format!("connects to the MCP server at {url}"),
                None => format!(
                    "runs the MCP server `{}` on this computer",
                    std::iter::once(server["command"].as_str().unwrap_or(""))
                        .chain(
                            server["args"]
                                .as_array()
                                .into_iter()
                                .flatten()
                                .filter_map(Value::as_str)
                        )
                        .collect::<Vec<_>>()
                        .join(" ")
                ),
            });
            // Everything the server is given shows on the card, empty or not.
            let values = [&server["env"], &server["headers"]]
                .into_iter()
                .flat_map(|v| v.as_object().into_iter().flatten())
                .map(|(key, value)| match value.as_str().unwrap_or("") {
                    "" => format!("{key} (empty, for you to fill in)"),
                    value => format!("{key}={value}"),
                })
                .collect::<Vec<_>>();
            if !values.is_empty() {
                parts.push(format!("passes {}", values.join(", ")));
            }
        }
        if !self.skills.is_empty() {
            let names = self
                .skills
                .iter()
                .map(|(n, _)| n.as_str())
                .collect::<Vec<_>>();
            parts.push(format!(
                "adds the skill{} {}",
                if names.len() == 1 { "" } else { "s" },
                names.join(", ")
            ));
        }
        parts.join(" and ")
    }
}

/// Parse `{name, description?, mcp?: {command, args, env} | {url, headers},
/// skills?: [{name, content}]}`.
pub(crate) fn parse(p: &Value) -> Result<Package> {
    let name = required(p, "name")?.trim();
    skills::valid_skill_name(name).map_err(|_| {
        Error::new(
            4202,
            "plugin name must use lowercase letters, digits, hyphens or underscores, up to 64 characters",
        )
    })?;
    let description = p["description"].as_str().unwrap_or("").trim();
    if description.chars().count() > MAX_DESCRIPTION {
        return Err(Error::new(4202, "plugin description is too long"));
    }
    let server = match &p["mcp"] {
        Value::Null => None,
        Value::Object(_) => {
            let mut params = p["mcp"].clone();
            params["name"] = json!(name);
            let (_, mut entry) = connectors::validate_mcp(&params)?;
            if !description.is_empty() {
                entry["description"] = json!(description);
            }
            entry["plugin"] = json!(name);
            Some(entry)
        }
        _ => return Err(Error::new(4202, "mcp must be an object")),
    };
    let mut list = vec![];
    if !p["skills"].is_null() {
        let items = p["skills"]
            .as_array()
            .ok_or_else(|| Error::new(4202, "skills must be a list"))?;
        if items.len() > MAX_SKILLS {
            return Err(Error::new(4202, "a plugin holds up to 20 skills"));
        }
        for item in items {
            let skill = required(item, "name")?.trim().to_owned();
            skills::valid_skill_name(&skill)?;
            let content = required(item, "content")?;
            skills::valid_skill_content(content)?;
            if list.iter().any(|(n, _)| n == &skill) {
                return Err(Error::new(4202, format!("skill {skill} is listed twice")));
            }
            list.push((skill, content.to_owned()));
        }
    }
    if server.is_none() && list.is_empty() {
        return Err(Error::new(
            4200,
            "a plugin needs an MCP server, a skill, or both",
        ));
    }
    Ok(Package {
        name: name.to_owned(),
        description: description.to_owned(),
        server,
        skills: list,
        collection: None,
        files: None,
    })
}

/// Install a package for `bots`, or for every bot of the caller's when
/// `bots` is left out. An install for some bots keeps that list even if it
/// names every bot today, so bots created later don't get it.
pub(crate) fn install(
    home: &Path,
    caller: &str,
    package: &Package,
    installed_by: Option<&str>,
    bots: Option<&[String]>,
) -> Result<()> {
    {
        let _guard = skills::LOCK
            .write()
            .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
        let dir = packages_root(home).join(&package.name);
        if dir.exists() {
            return Err(Error::new(
                4208,
                format!("A plugin named {} is already installed.", package.name),
            ));
        }
        // A bot's own server counts too: giving the package's server to
        // bots drops every profile copy of that name.
        let server_taken = || -> Result<bool> {
            for path in connectors::targets(home)? {
                if read_config(&path)?["mcp_servers"]
                    .get(&package.name)
                    .is_some()
                {
                    return Ok(true);
                }
            }
            Ok(false)
        };
        if package.server.is_some() && server_taken()? {
            return Err(Error::new(
                4208,
                format!("An MCP server named {} already exists.", package.name),
            ));
        }
        let bundled = skills::bundled_names()?;
        if let Some((skill, _)) = package.skills.iter().find(|(n, _)| bundled.contains(n)) {
            return Err(skills::built_in(skill));
        }
        // A bot's private skill keeps its name too: giving the package to
        // that bot or taking it away would otherwise switch the private skill.
        let mut taken = skills::resolve_unlocked(home, None)?
            .into_iter()
            .map(|s| s.name)
            .collect::<BTreeSet<_>>();
        taken.extend(skills::private_names_unlocked(home)?);
        if let Some((skill, _)) = package.skills.iter().find(|(n, _)| taken.contains(n)) {
            return Err(Error::new(
                4208,
                format!("A skill named {skill} already exists."),
            ));
        }
        fs::create_dir_all(packages_root(home))?;
        skills::safe_path(home, &packages_root(home))?;
        let stage = tempfile::tempdir_in(packages_root(home))?;
        let work = stage.path().join("work");
        if let Some(files) = &package.files {
            skills::copy_tree(files.path(), &work)?;
            // Imported instructions are off before they become visible, even
            // to a bot reading its skills during installation.
            let parts: Vec<_> = package.skills.iter().map(|(s, _)| s.clone()).collect();
            for bot in connectors::names(home)? {
                skills::set_many(home, Some(&bot), &parts, false)?;
            }
        } else {
            fs::create_dir_all(work.join("skills"))?;
            for (skill, content) in &package.skills {
                fs::create_dir(work.join("skills").join(skill))?;
                fs::write(work.join("skills").join(skill).join("SKILL.md"), content)?;
            }
        }
        let manifest = json!({
            "name": package.name,
            "description": package.description,
            "server": package.server.is_some(),
            "collection": package.collection,
            "installed_by": installed_by,
            "installed_at": now(),
            "bots": bots,
        });
        fs::write(
            work.join("plugin.json"),
            serde_json::to_string_pretty(&manifest).expect("json"),
        )?;
        fs::rename(&work, &dir)?;
        if let Some(entry) = &package.server {
            let mut entry = entry.clone();
            entry["bots"] = json!([]);
            if let Err(error) = common::update_config(home, |config| {
                if !config["mcp_servers"].is_object() {
                    config["mcp_servers"] = json!({});
                }
                config["mcp_servers"][&package.name] = entry;
                Ok(())
            }) {
                undo_install(home, package);
                return Err(error);
            }
        }
    }
    if package.files.is_some() {
        return Ok(());
    }
    // Read now that the package is in place: a bot made meanwhile counts too.
    let assigned = own_bots(home, caller)
        .and_then(|own| assign_package(home, &own, &package.name, bots.unwrap_or(&own)));
    if let Err(error) = assigned {
        undo_install(home, package);
        return Err(error);
    }
    Ok(())
}

/// Best effort: take back whatever a failed install already wrote.
fn undo_install(home: &Path, package: &Package) {
    if package.server.is_some() {
        let _ = forget_server(home, &package.name);
    }
    let _ = fs::remove_dir_all(packages_root(home).join(&package.name));
}

fn forget_server(home: &Path, name: &str) -> Result<()> {
    common::update_config(home, |config| {
        if let Some(servers) = config["mcp_servers"].as_object_mut() {
            servers.remove(name);
        }
        Ok(())
    })?;
    db::open(home)?.execute(
        "DELETE FROM settings WHERE key=?",
        [format!("connector_test:mcp:{name}")],
    )?;
    crate::mcp_oauth::forget(home, name);
    Ok(())
}

fn package_skills(home: &Path, name: &str) -> Result<Vec<String>> {
    Ok(skills::resolve(home, None)?
        .into_iter()
        .filter(|s| s.plugin.as_deref() == Some(name))
        .map(|s| s.name)
        .collect())
}

/// Whether a package's server is there to give: its manifest has one and
/// the config still holds it. One removed by hand, or by a removal cut
/// short, leaves the package's skills to switch on their own.
fn has_server(home: &Path, name: &str) -> Result<bool> {
    Ok(manifest(home, name)?["server"] == true
        && read_config(home)?["mcp_servers"][name].is_object())
}

/// Give every part of a package to those of `targets` in `chosen`, and take
/// it from the others in `targets`.
fn assign_package(home: &Path, targets: &[String], name: &str, chosen: &[String]) -> Result<()> {
    if has_server(home, name)? {
        connectors::change_mcp_bots(home, name, |bots| {
            bots.retain(|b| !targets.contains(b));
            bots.extend(chosen.iter().filter(|b| targets.contains(b)).cloned());
            Ok(())
        })?;
    }
    let parts = package_skills(home, name)?;
    let _guard = skills::LOCK
        .write()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
    for bot in targets {
        skills::set_many(home, Some(bot), &parts, chosen.contains(bot))?;
    }
    Ok(())
}

/// Apply just the approved changes. Unlike set_bots, this never replaces
/// unrelated grants or opts future bots into a package.
pub(crate) fn set_for_bots(
    home: &Path,
    caller: &str,
    kind: &str,
    id: &str,
    targets: &[String],
    on: bool,
) -> Result<()> {
    check_targets(home, caller, targets)?;
    let current = find(home, caller, kind, id)?;
    if let Some(set_enabled_for) = chat_app(kind, id) {
        let changes = targets.iter().map(|b| (b.as_str(), on)).collect::<Vec<_>>();
        return set_enabled_for(home, caller, &changes);
    }
    // Recheck the whole selection after the user has answered and before writing.
    if on && targets.iter().any(|bot| !ready_for_bot(&current, bot)) {
        return Err(connectors::not_set_up(
            current["name"].as_str().unwrap_or(id),
        ));
    }
    let server = match (kind, id.strip_prefix("mcp:")) {
        ("connector", Some(server)) => Some(server),
        ("package", _) if has_server(home, id)? => Some(id),
        _ => None,
    };
    if let Some(server) = server {
        connectors::change_mcp_bots(home, server, |bots| {
            bots.retain(|b| !targets.contains(b));
            if on {
                bots.extend_from_slice(targets);
            }
            Ok(())
        })?;
    }
    match kind {
        "package" => {
            let parts = package_skills(home, id)?;
            let _guard = skills::LOCK
                .write()
                .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
            for bot in targets {
                skills::set_many(home, Some(bot), &parts, on)?;
            }
            let mut manifest = manifest(home, id)?;
            if let Some(scope) = manifest["bots"].as_array_mut() {
                scope.retain(|b| !targets.iter().any(|t| b == t));
                if on {
                    scope.extend(targets.iter().map(|b| json!(b)));
                }
                write_manifest(home, id, &manifest)?;
            }
        }
        "connector" if server.is_some() => {}
        "connector" => {
            for bot in targets {
                connectors::set_enabled(home, bot, id, on)?;
            }
        }
        _ => {
            let _guard = skills::LOCK
                .write()
                .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
            for bot in targets {
                skills::set_enabled(home, Some(bot), id, on)?;
            }
        }
    }
    Ok(())
}

/// A key in a bot's own .env can make a plugin ready for just that bot.
pub(crate) fn ready_for_bot(row: &Value, bot: &str) -> bool {
    if row["ready_bots"].is_array() && row["kind"] != "package" {
        return includes(row, "ready_bots", bot);
    }
    row["ready"] != false || includes(row, "ready_bots", bot)
}

pub(crate) fn includes(row: &Value, field: &str, bot: &str) -> bool {
    row[field]
        .as_array()
        .is_some_and(|bots| bots.iter().any(|b| b == bot))
}

pub(crate) fn check_targets(home: &Path, caller: &str, targets: &[String]) -> Result<()> {
    common::user(home, caller)?;
    check_bot_targets(&db::open(home)?, caller, targets)
}

#[cfg(test)]
pub(crate) fn set_for_bot(
    home: &Path,
    caller: &str,
    kind: &str,
    id: &str,
    bot: &str,
    on: bool,
) -> Result<()> {
    set_for_bots(home, caller, kind, id, &[bot.to_owned()], on)
}

fn set_scope(home: &Path, name: &str, bots: Option<&[String]>) -> Result<()> {
    let mut manifest = manifest(home, name)?;
    manifest["bots"] = json!(bots);
    write_manifest(home, name, &manifest)
}

/// A new bot starts with every package installed for every bot, and
/// without those installed for some: skills are on for new bots and
/// servers off, so each is set to match.
pub(crate) fn scope_new_bot(home: &Path, bot: &str) -> Result<()> {
    // The bot is registered by now. Either the install sees it in the roster
    // or this snapshot waits for the installer to publish its package.
    let packages = {
        let _guard = skills::read_lock()?;
        package_names(home)?
    };
    for name in packages {
        let Ok(manifest) = manifest(home, &name) else {
            continue;
        };
        let on = !manifest["bots"].is_array()
            || manifest["bots"]
                .as_array()
                .is_some_and(|bots| bots.iter().any(|b| b == bot));
        if has_server(home, &name)? {
            connectors::change_mcp_bots(home, &name, |bots| {
                bots.retain(|b| b != bot);
                if on {
                    bots.push(bot.to_owned());
                }
                Ok(())
            })?;
        }
        if !on {
            skills::set_many(home, Some(bot), &package_skills(home, &name)?, false)?;
        }
    }
    Ok(())
}

/// The packages of `bot`, a copy of `source` that has its skill switches.
/// It joins those given to `source`; without `accounts` only those that are
/// skills and no server, which reach no account, and the skills of the others
/// go off. `connectors::copy_access` settled their servers.
pub(crate) fn copy_access(home: &Path, source: &str, bot: &str, accounts: bool) -> Result<()> {
    let mut left = vec![];
    {
        let _guard = skills::LOCK
            .write()
            .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
        for name in package_names(home)? {
            let Ok(mut manifest) = manifest(home, &name) else {
                continue;
            };
            let allowed = !has_server(home, &name)?
                || accounts && {
                    let bots = connectors::mcp_bots(home, &name)?;
                    bots.iter().any(|b| b == bot) || !bots.iter().any(|b| b == source)
                };
            if !allowed {
                left.push(name);
            } else if let Some(scope) = manifest["bots"].as_array_mut()
                && scope.iter().any(|b| b == source)
                && !scope.iter().any(|b| b == bot)
            {
                scope.push(json!(bot));
                write_manifest(home, &name, &manifest)?;
            }
        }
    }
    // Reading a package's skills takes the lock again.
    for name in left {
        skills::set_many(home, Some(bot), &package_skills(home, &name)?, false)?;
    }
    Ok(())
}

/// Take a deleted bot out of every package's list, so a new bot with its
/// name doesn't get what it was given.
pub(crate) fn forget_bot(home: &Path, bot: &str) -> Result<()> {
    for name in package_names(home)? {
        let Ok(mut manifest) = manifest(home, &name) else {
            continue;
        };
        if let Some(scope) = manifest["bots"].as_array_mut()
            && scope.iter().any(|b| b == bot)
        {
            scope.retain(|b| b != bot);
            write_manifest(home, &name, &manifest)?;
        }
    }
    Ok(())
}

/// Remove a package: its server and its skills, for every bot.
pub(crate) fn remove(home: &Path, name: &str) -> Result<()> {
    let manifest = manifest(home, name)?;
    let _guard = skills::LOCK
        .write()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
    if manifest["server"] == true {
        forget_server(home, name)?;
    }
    fs::remove_dir_all(packages_root(home).join(name))?;
    Ok(())
}

/// The daemon-level server a plugin row runs: `mcp:<name>`, or a package with one.
pub(crate) fn server_of(kind: &str, id: &str) -> Result<String> {
    match (kind, id.strip_prefix("mcp:")) {
        ("connector", Some(name)) => Ok(name.to_owned()),
        ("package", _) => Ok(id.to_owned()),
        _ => Err(Error::new(4202, "only MCP servers have settings here")),
    }
}

/// Change an MCP server's command, address, environment or headers. Values
/// set to null are removed; names left out keep theirs. The server keeps its
/// bots, description and package.
pub(crate) fn configure(home: &Path, name: &str, p: &Value) -> Result<()> {
    configure_for(home, name, p, None)
}

/// Enable and install cards can only fill empty keys for the approved bots.
/// Check the stored grants and values together with the write. Settings may
/// have changed either while the card was open.
pub(crate) fn configure_for(
    home: &Path,
    name: &str,
    p: &Value,
    approved: Option<&[String]>,
) -> Result<()> {
    // Read, merge and write under the config lock, so saves made at the same
    // time, and bots given in between, all keep their part.
    common::update_config(home, |config| {
        let entry = config["mcp_servers"][name].clone();
        if !entry.is_object() {
            return Err(Error::new(4213, format!("unknown MCP server: {name}")));
        }
        if let Some(bots) = approved {
            let stale = ["env", "headers"].iter().any(|place| {
                p[*place]
                    .as_object()
                    .is_some_and(|values| values.keys().any(|key| entry[*place][key] != ""))
            });
            if stale
                || connectors::mcp_bots(home, name)?
                    .iter()
                    .any(|b| !bots.contains(b))
            {
                return Err(Error::new(
                    4209,
                    "Server settings or access changed. Review them in Settings, Plugins before saving the key.",
                ));
            }
        }
        let command = p["command"].as_str().filter(|s| !s.trim().is_empty());
        let url = p["url"]
            .as_str()
            .filter(|s| !s.trim().is_empty())
            .or_else(|| command.is_none().then(|| entry["url"].as_str()).flatten());
        let mut params = json!({"name": name});
        if let Some(url) = url {
            params["url"] = json!(url);
            params["transport"] = entry["transport"].clone();
            params["headers"] = merged(&entry["headers"], &p["headers"], "headers")?;
        } else {
            params["command"] = command
                .map(Value::from)
                .unwrap_or_else(|| entry["command"].clone());
            params["args"] = if p["args"].is_null() {
                entry["args"].clone()
            } else {
                p["args"].clone()
            };
            params["env"] = merged(&entry["env"], &p["env"], "env")?;
        }
        let (_, mut next) = connectors::validate_mcp(&params)?;
        for key in ["description", "plugin", "timeout", "bots", "disabled"] {
            if let Some(value) = entry.get(key) {
                next[key] = value.clone();
            }
        }
        config["mcp_servers"][name] = next;
        Ok(())
    })?;
    db::open(home)?.execute(
        "DELETE FROM settings WHERE key=?",
        [format!("connector_test:mcp:{name}")],
    )?;
    Ok(())
}

fn merged(current: &Value, change: &Value, what: &str) -> Result<Value> {
    let mut map = current.as_object().cloned().unwrap_or_default();
    if !change.is_null() {
        let change = change
            .as_object()
            .ok_or_else(|| Error::new(4202, format!("{what} must be an object")))?;
        for (key, value) in change {
            match value {
                Value::Null => {
                    map.remove(key);
                }
                Value::String(_) => {
                    map.insert(key.clone(), value.clone());
                }
                _ => return Err(Error::new(4202, format!("{what} values must be strings"))),
            }
        }
    }
    Ok(if map.is_empty() {
        Value::Null
    } else {
        Value::Object(map)
    })
}

/// Names of an MCP server's environment or headers, with a masked tail of
/// each value. Values never leave the daemon.
fn masked(values: &Value) -> Vec<Value> {
    values
        .as_object()
        .into_iter()
        .flatten()
        .map(|(key, value)| {
            let text = value.as_str().unwrap_or("");
            let count = text.chars().count();
            json!({
                "key": key,
                "set": !text.is_empty(),
                "hint": (count >= 8).then(|| format!("…{}", text.chars().skip(count - 4).collect::<String>())),
            })
        })
        .collect()
}

fn server_details(entry: &Value) -> Value {
    let mut details = json!({
        "transport": if entry["url"].is_string() { "http" } else { "stdio" },
        "env": masked(&entry["env"]),
        "headers": masked(&entry["headers"]),
    });
    if let Some(url) = entry["url"].as_str() {
        details["url"] = json!(url);
    } else {
        details["command"] = entry["command"].clone();
        details["args"] = entry["args"]
            .as_array()
            .cloned()
            .map_or(json!([]), Value::Array);
    }
    details
}

fn package_rows(home: &Path, own: &[String], bot: Option<&str>) -> Result<Vec<Value>> {
    package_rows_of(home, own, bot, &skills_per_bot(home, own)?)
}

fn package_rows_of(
    home: &Path,
    own: &[String],
    bot: Option<&str>,
    per_bot: &[(String, Vec<skills::Skill>)],
) -> Result<Vec<Value>> {
    let names = package_names(home)?;
    // Without a package there is nothing to list, and no connector to read.
    if names.is_empty() {
        return Ok(vec![]);
    }
    let config = read_config(home)?;
    let connectors = connectors::list(home, None)?["connectors"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut rows = vec![];
    let library = skills::resolve(home, None)?;
    for name in names {
        let Ok(manifest) = manifest(home, &name) else {
            continue;
        };
        let parts = library
            .iter()
            .filter(|s| s.plugin.as_deref() == Some(name.as_str()))
            .cloned()
            .collect::<Vec<_>>();
        let entry = &config["mcp_servers"][name.as_str()];
        let server = (manifest["server"] == true)
            .then(|| connectors.iter().find(|c| c["id"] == format!("mcp:{name}")))
            .flatten();
        let server_bots = if server.is_some() {
            connectors::mcp_bots(home, &name)?
        } else {
            vec![]
        };
        // A package of skills alone is set up once one of its skills is.
        let unready_skills =
            server.is_none() && !parts.is_empty() && !parts.iter().any(|s| s.ready);
        let ready = server.is_none_or(|c| c["ready"] == true) && !unready_skills;
        let waiting = server.is_some()
            && (!connectors::missing_values(entry).is_empty()
                || crate::mcp_oauth::needed(home, &name, entry));
        // A bot's own `.env` can set up a package of skills for that bot alone.
        let ready_bots = per_bot
            .iter()
            .filter(|(_, list)| {
                list.iter()
                    .any(|s| s.ready && parts.iter().any(|p| p.name == s.name))
            })
            .map(|(b, _)| b.clone())
            .collect::<Vec<_>>();
        // Until its server has its values, or one of its skills what it
        // needs, it is given to nobody, or only to the bots set up for it.
        let grants = package_grants(own, &server_bots, per_bot, &parts);
        let given = grants
            .iter()
            .filter(|b| !waiting && (!unready_skills || ready_bots.contains(b)))
            .cloned()
            .collect::<Vec<_>>();
        // On for a bot but waiting for setup: kept, and given once set up.
        let waiting_bots = grants
            .into_iter()
            .filter(|b| !given.contains(b))
            .collect::<Vec<_>>();
        let (state, state_text) = match server {
            Some(c) => (c["state"].clone(), c["state_text"].clone()),
            None if unready_skills => (
                json!("not_set_up"),
                json!(format!("Needs {}", needs(&parts[0].missing))),
            ),
            None => (
                json!("ready"),
                json!(format!(
                    "{} skill{}",
                    parts.len(),
                    if parts.len() == 1 { "" } else { "s" }
                )),
            ),
        };
        let mut row = json!({
            "kind": "package",
            "id": name,
            "name": name,
            "description": manifest["description"],
            "ready": ready,
            "state": state,
            "state_text": state_text,
            "bots": given,
            "collection": manifest["collection"],
            "installed_by": manifest["installed_by"],
            "skills": parts.iter().map(|s| json!({"name": s.name, "description": s.description})).collect::<Vec<_>>(),
            "connector": server,
            "server": server.map(|_| server_details(entry)),
        });
        if server.is_none() {
            row["ready_bots"] = json!(ready_bots);
        }
        // A partly enabled package still needs consent for its remaining parts.
        let partial = per_bot
            .iter()
            .filter(|(bot, list)| {
                given.contains(bot)
                    && ((server.is_some() && !server_bots.contains(bot))
                        || parts
                            .iter()
                            .any(|p| !list.iter().any(|s| s.name == p.name && s.enabled_for_bot)))
            })
            .map(|(bot, _)| bot)
            .collect::<Vec<_>>();
        if !partial.is_empty() {
            row["partial_bots"] = json!(partial);
        }
        row["waiting_bots"] = json!(waiting_bots);
        if let Some(bot) = bot {
            row["enabled_for_bot"] = json!(given.iter().any(|b| b == bot));
        }
        rows.push(row);
    }
    Ok(rows)
}

/// What a skill still needs, as its setup line names it.
fn needs(missing: &[skills::Requirement]) -> String {
    missing
        .iter()
        .map(|need| match need {
            skills::Requirement::Env(name) | skills::Requirement::Command(name) => name.clone(),
            skills::Requirement::Platform(list) | skills::Requirement::Connector(list) => {
                list.join(" or ")
            }
        })
        .collect::<Vec<_>>()
        .join(", ")
}

/// The bots a package is stored as given to, set up or not: on for a bot
/// while any part is, so a part left on can always be taken away; giving it
/// switches every part on.
fn package_grants(
    own: &[String],
    server_bots: &[String],
    per_bot: &[(String, Vec<skills::Skill>)],
    parts: &[skills::Skill],
) -> Vec<String> {
    own.iter()
        .filter(|b| {
            server_bots.contains(b)
                || per_bot.iter().any(|(owner, list)| {
                    owner == *b
                        && list
                            .iter()
                            .any(|s| parts.iter().any(|p| p.name == s.name) && s.enabled_for_bot)
                })
        })
        .cloned()
        .collect()
}

/// [`package_grants`] for one package.
fn stored_package_bots(home: &Path, own: &[String], name: &str) -> Result<Vec<String>> {
    let server_bots = if has_server(home, name)? {
        connectors::mcp_bots(home, name)?
    } else {
        vec![]
    };
    let parts = skills::resolve(home, None)?
        .into_iter()
        .filter(|s| s.plugin.as_deref() == Some(name))
        .collect::<Vec<_>>();
    let per_bot = skills_per_bot(home, own)?;
    Ok(package_grants(own, &server_bots, &per_bot, &parts))
}

#[cfg(test)]
#[path = "plugins_tests.rs"]
mod tests;
