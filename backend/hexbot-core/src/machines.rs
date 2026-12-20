//! Computers: every place a bot can act, and which bots may act there.
//!
//! - `vm`, the bots' computer: the one Cua sandbox per daemon
//!   (`computers.rs`), shared by every bot. Easy to reset, so its terminal
//!   runs without the OS sandbox; Auto runs commands there without checks,
//!   and Manual asks.
//! - `host`, this computer: the daemon's own. Its terminal is Pi's bash in
//!   the OS sandbox. Once the user shares its desktop, Hexbot uses the
//!   built-in Mac tools or Cua's direct connection on other platforms.
//! - `device:<id>`, the user's computers: a paired desktop app that allowed
//!   bots on that computer. The app attaches over its own WebSocket
//!   (`hexbot.computers.attach`); the daemon sends it work as events on that
//!   one connection and the app answers with `hexbot.computers.reply`. Only
//!   the app decides whether it takes part, so nothing on the daemon can turn
//!   a laptop into a computer.
//!
//! A computer given to a bot is one of its environments: config.yaml keeps,
//! under `computers`, each computer's bots in its `terminal` list, like a
//! plugin's `bots`, and the bot's bash runs in every one. Updated paired
//! clients keep an independent `screen` list. Other screens use the terminal
//! list. All screens also require the Computer Use connector
//! (`computers.computer_use`). A daemon without that key predates
//! computers: every bot then has the bots' computer's desktop, and the bots
//! with the `terminal` toolset have this computer's terminal, as before;
//! `migrate` writes that down once, giving every bot the bots' computer and
//! Computer Use.
//!
//! A section freezes the bot's computers with its tools (`session_list`), so
//! a computer coming online or going away never changes its prompt; the tools
//! answer that a computer is offline. Every call checks the grant again, so
//! taking one away applies at once.
use crate::{Error, Result, common, db};
use rusqlite::OptionalExtension;
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::{Duration, Instant},
};

#[path = "device_activity.rs"]
pub(crate) mod activity;

pub const VM: &str = "vm";
pub const HOST: &str = "host";
pub const TERMINAL: &str = "terminal";
pub const DESKTOP: &str = "desktop";
/// Work for a Mac app, or a Mac's location, on a user's Mac (`apple.rs`).
pub const FOLDER: &str = "folder";
pub const MAC: &str = "mac";
/// Work for what a phone shares (`phone.rs`). A phone is never a computer:
/// it offers only what it shares, and no bot works on it.
pub const PHONE: &str = "phone";
/// What a phone shares, in an endpoint's `shares`: calendar, location and iPhone health summaries.
pub const PHONE_CALENDAR: &str = "phone_calendar";
pub const PHONE_LOCATION: &str = "phone_location";
pub const PHONE_HEALTH: &str = "phone_health";
/// Paired computers with separate screen and shell grants. Never reuse the
/// obsolete "desktop" key, which can contain grants the user took away.
const SCREEN: &str = "screen";
/// A request that ends what bots started on a user's computer.
const RELEASE: &str = "release";
const DEVICE: &str = "device:";
/// How long a command may run on another computer when the bot sets no timeout.
const TERMINAL_DEFAULT: u64 = 120;
const TERMINAL_MAX: u64 = 1800;
/// The most output a command returns, from its end.
const OUTPUT_CAP: usize = 60_000;
/// The Cua tool groups a desktop action on a real computer may use.
pub(crate) const DESKTOP_PERMISSIONS: &str = "computer:screenshot,computer:click,computer:drag,computer:scroll,computer:type,computer:key,computer:hotkey,computer:window";
/// How long a desktop action on a user's computer may take. Longer than the
/// app's own 60 s limit on a Cua call, so its answer (it ends the call)
/// always comes first and the computer stays held until then.
const DESKTOP_WAIT: Duration = Duration::from_secs(90);

pub fn device_id(computer: &str) -> Option<&str> {
    computer.strip_prefix(DEVICE).filter(|id| !id.is_empty())
}
pub fn device_computer(device: &str) -> String {
    format!("{DEVICE}{device}")
}

// ---------------------------------------------------------------- grants

/// The Computer Use connector's key in `computers`.
pub const COMPUTER_USE: &str = "computer_use";

fn capability(name: &str) -> Result<&'static str> {
    match name {
        TERMINAL => Ok(TERMINAL),
        DESKTOP => Err(Error::new(
            4202,
            "A desktop comes with Computer Use, a plugin: give the bot the computer, then turn Computer Use on for it in Settings, Plugins (hexbot plugins assign connector computer_use BOT).",
        )),
        _ => Err(Error::new(4202, "capability must be terminal")),
    }
}
fn valid_computer(computer: &str) -> Result<()> {
    if computer == VM || computer == HOST || device_id(computer).is_some() {
        Ok(())
    } else {
        Err(Error::new(4202, format!("unknown computer: {computer}")))
    }
}
/// `computers` in config.yaml, when this daemon has written it.
pub(crate) fn configured(home: &Path) -> Result<Option<Value>> {
    Ok(common::read_config_cached(home)?
        .get("computers")
        .filter(|v| v.is_object())
        .cloned())
}
pub(crate) fn names(value: &Value) -> Vec<String> {
    value
        .as_array()
        .map(|v| {
            v.iter()
                .filter_map(Value::as_str)
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default()
}
/// The bots of a daemon from before computers: every bot has the bots'
/// computer and Computer Use (it had Computer use there), and its own
/// `terminal` toolset decides this computer's terminal.
fn legacy(home: &Path, bot: &str, computer: &str, capability: &str) -> Result<bool> {
    Ok(match (computer, capability) {
        (VM, TERMINAL) => false,
        (VM, _) => true,
        (HOST, TERMINAL) => crate::connectors::legacy_toolsets(home, bot)?
            .iter()
            .any(|t| t == TERMINAL),
        _ => false,
    })
}
/// Whether the bots' computer is in use. The user can leave it off in setup.
pub fn vm_on(home: &Path) -> Result<bool> {
    Ok(configured(home)?.is_none_or(|c| c[VM]["off"] != true))
}
/// Whether this computer's desktop is shared with the bots.
pub fn host_desktop_on(home: &Path) -> Result<bool> {
    Ok(configured(home)?.is_some_and(|c| c[HOST]["desktop_on"] == true))
}
pub fn has(home: &Path, bot: &str, computer: &str, capability: &str) -> Result<bool> {
    Ok(Grants::read(home, bot)?.has(computer, capability))
}
/// One bot's grants, read once: `computers` from config.yaml, or what a
/// daemon from before computers gave it.
struct Grants {
    config: Option<Value>,
    bot: String,
    /// Before computers: whether the bot's own toolsets had a terminal.
    legacy_terminal: bool,
}
impl Grants {
    fn read(home: &Path, bot: &str) -> Result<Self> {
        let config = configured(home)?;
        let legacy_terminal = config.is_none() && legacy(home, bot, HOST, TERMINAL)?;
        Ok(Self {
            config,
            bot: bot.to_owned(),
            legacy_terminal,
        })
    }
    fn has(&self, computer: &str, capability: &str) -> bool {
        match &self.config {
            Some(c) => {
                let entry = &c[computer];
                if entry["paused"] == true || names(&entry["blocked"]).contains(&self.bot) {
                    return false;
                }
                let full = computer != VM && names(&entry["full"]).contains(&self.bot);
                let here = !(computer == VM && c[VM]["off"] == true)
                    && (names(&entry[TERMINAL]).contains(&self.bot)
                        || (full && (computer == HOST || entry["shares_terminal"] == true)));
                match capability {
                    TERMINAL => here,
                    // Its screen, through Computer Use, where it is shared.
                    // Local daemon desktops (`vm`, `host`) require checked
                    // Unix stdio MCP dispatch; paired `device:*` desktops use
                    // WebSocket dispatch and remain available on all daemons.
                    _ => {
                        let screen = if computer != VM && entry[SCREEN].is_array() {
                            names(&c[computer][SCREEN]).contains(&self.bot)
                        } else {
                            here
                        };
                        ((full && (computer == HOST || entry["shares_desktop"] == true))
                            || (screen && names(&c[COMPUTER_USE]).contains(&self.bot)))
                            && (device_id(computer).is_some() || cfg!(unix))
                            && (computer != HOST || c[HOST]["desktop_on"] == true)
                    }
                }
            }
            None => match (computer, capability) {
                (VM, TERMINAL) => false,
                (VM, _) => cfg!(unix),
                (HOST, TERMINAL) => self.legacy_terminal,
                _ => false,
            },
        }
    }
    fn computers(&self) -> Vec<String> {
        let mut ids = vec![VM.to_owned(), HOST.to_owned()];
        if let Some(c) = &self.config {
            let mut devices = c
                .as_object()
                .into_iter()
                .flatten()
                .filter(|(id, _)| device_id(id).is_some())
                .map(|(id, _)| id.clone())
                .collect::<Vec<_>>();
            devices.sort();
            ids.extend(devices);
        }
        ids
    }
}
/// Whether `bot` may use some computer's terminal, and some computer's
/// desktop, by the `computers` config alone. The bots' computer counts only
/// while it can run (`vm_runs`): a bot whose only environment is a bots'
/// computer with no Cua here has no bash to offer, as its prompt lists none.
pub fn capabilities_in(computers: &Value, bot: &str, vm_runs: bool) -> (bool, bool) {
    let grants = Grants {
        config: Some(computers.clone()),
        bot: bot.to_owned(),
        legacy_terminal: false,
    };
    grants
        .computers()
        .iter()
        .filter(|id| vm_runs || id.as_str() != VM)
        .fold((false, false), |(t, d), id| {
            (t || grants.has(id, TERMINAL), d || grants.has(id, DESKTOP))
        })
}
/// The computers a bot has, in the order its tools pick a default: the bots'
/// computer first, then this one, then the user's.
pub fn granted(home: &Path, bot: &str) -> Result<Vec<(String, bool, bool)>> {
    let grants = Grants::read(home, bot)?;
    Ok(grants
        .computers()
        .into_iter()
        .filter_map(|id| {
            let terminal = grants.has(&id, TERMINAL);
            let desktop = grants.has(&id, DESKTOP);
            (terminal || desktop).then_some((id, terminal, desktop))
        })
        .collect())
}
/// Whether the bot has `capability` on any computer: its bash or
/// computer_use tool is offered only then.
/// The bots' computer counts only while it can run, as in its prompt.
pub fn any(home: &Path, bot: &str, capability: &str) -> Result<bool> {
    let vm_runs = vm_usable(home)?;
    Ok(granted(home, bot)?
        .iter()
        .filter(|(id, ..)| vm_runs || id != VM)
        .any(|(_, terminal, desktop)| {
            if capability == TERMINAL {
                *terminal
            } else {
                *desktop
            }
        }))
}
fn bot_names(home: &Path) -> Result<Vec<String>> {
    let conn = db::open(home)?;
    let mut stmt = conn.prepare("SELECT name FROM bots ORDER BY name")?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(0))?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows)
}
/// Writes down what a daemon from before computers gave each bot, once.
pub fn migrate(home: &Path) -> Result<()> {
    if configured(home)?.is_some() {
        return Ok(());
    }
    let bots = bot_names(home)?;
    let mut terminal = vec![];
    for bot in &bots {
        if legacy(home, bot, HOST, TERMINAL)? {
            terminal.push(bot.clone());
        }
    }
    // An install from before computers never saw setup's question: new bots
    // keep getting this computer's terminal as they did, while the daemon's
    // toolsets give it. A fresh one (no bots yet) asks in setup.
    let host_home = bots.is_empty()
        && std::fs::read_to_string(home.join("first-computer"))
            .as_deref()
            .ok()
            == Some("host");
    let defaults = if bots.is_empty() {
        json!({"host_terminal":host_home,"vm":!host_home})
    } else {
        json!({
            "host_terminal": crate::connectors::daemon_toolsets(home)?
                .iter()
                .any(|t| t == TERMINAL)
        })
    };
    common::update_config(home, |config| {
        if config.get("computers").is_some_and(Value::is_object) {
            return Ok(());
        }
        // Every bot had Computer use on the bots' computer: it keeps the bots'
        // computer as an environment and Computer Use.
        config["computers"] = json!({
            VM: {TERMINAL: bots},
            HOST: {TERMINAL: terminal},
            COMPUTER_USE: bots,
            "defaults": defaults,
        });
        if host_home {
            config["computers"][VM]["off"] = json!(true);
        }
        Ok(())
    })
}
fn assign(list: &mut Value, bot: &str, on: bool) {
    let mut bots = names(list);
    bots.retain(|b| b != bot);
    if on {
        bots.push(bot.to_owned());
    }
    bots.sort();
    bots.dedup();
    *list = json!(bots);
}
pub fn set(home: &Path, computer: &str, capability: &str, bot: &str, on: bool) -> Result<()> {
    grant(home, computer, capability, bot, on, false)
}
fn grant(
    home: &Path,
    computer: &str,
    capability: &str,
    bot: &str,
    on: bool,
    enable_computer_use: bool,
) -> Result<()> {
    valid_computer(computer)?;
    let capability = if capability == SCREEN && computer != VM {
        SCREEN
    } else {
        self::capability(capability)?
    };
    if !on {
        if computer == VM || computer == HOST {
            crate::computers::bump_desktop_epoch(home, bot);
        } else if let Some(device) = device_id(computer) {
            // A legacy terminal grant covered both kinds of request.
            let kind = if capability == SCREEN {
                Some(DESKTOP)
            } else if configured(home)?.is_some_and(|c| c[computer][SCREEN].is_array()) {
                Some(TERMINAL)
            } else {
                None
            };
            let _crit = crate::computers::dispatch_critical(home);
            lock().cancel_matching(|req| {
                req.home == home
                    && req.device == device
                    && req.bot.as_deref() == Some(bot)
                    && req.service.is_none()
                    && kind.is_none_or(|k| req.kind == k)
            });
        }
    }
    migrate(home)?;
    common::update_config(home, |config| {
        let computers = &mut config["computers"];
        // Enabling Computer Use affects other shared screens too. Only do
        // both in a single write after the user confirmed that extra grant.
        if capability == SCREEN && on {
            if enable_computer_use {
                assign(&mut computers[COMPUTER_USE], bot, true);
            } else if !names(&computers[COMPUTER_USE])
                .iter()
                .any(|name| name == bot)
            {
                return Err(Error::new(
                    4202,
                    "Turn on Computer Use for this bot in Settings, Plugins first.",
                ));
            }
        }
        // Keep existing grants when splitting a legacy shared list.
        if capability == SCREEN && !computers[computer][SCREEN].is_array() {
            computers[computer][SCREEN] = json!(names(&computers[computer][TERMINAL]));
        }
        assign(&mut computers[computer][capability], bot, on);
        Ok(())
    })
}
/// Whether `bot` has the Computer Use connector.
pub fn computer_use_on(home: &Path, bot: &str) -> Result<bool> {
    Ok(match configured(home)? {
        Some(c) => names(&c[COMPUTER_USE]).iter().any(|b| b == bot),
        // Before computers every bot had Computer use.
        None => true,
    })
}
/// The Computer Use connector's switch for one bot.
pub fn set_computer_use(home: &Path, bot: &str, on: bool) -> Result<()> {
    migrate(home)?;
    if !on {
        crate::computers::bump_desktop_epoch(home, bot);
        cancel_pending(home, None, Some(bot), Some(DESKTOP));
    }
    common::update_config(home, |config| {
        assign(&mut config["computers"][COMPUTER_USE], bot, on);
        Ok(())
    })?;
    Ok(())
}
/// The Computer Use connector switched for `bot`, however (the Plugins page,
/// a bot's settings, the primary bot): which screens it reaches changed, so
/// open Computers pages read them again. A bot being made says so itself.
pub fn computer_use_changed(home: &Path, bot: &str) -> Result<()> {
    let owner: Option<String> = db::open(home)?
        .query_row("SELECT owner_id FROM bots WHERE name=?", [bot], |r| {
            r.get(0)
        })
        .ok();
    if let Some(owner) = owner {
        changed(home, &owner);
    }
    Ok(())
}
/// Whether the bots' computer can run: in use, and Cua on this computer.
pub fn vm_usable(home: &Path) -> Result<bool> {
    // Read on every section build and staleness check: the cached config.
    Ok(vm_on(home)? && cua_here(home)?)
}
/// Whether Cua is set up here to run the bots' computer, on or off.
pub fn cua_here(home: &Path) -> Result<bool> {
    let cfg = common::read_config_cached(home)?;
    let env = crate::connectors::profile_credentials(home, home)?;
    Ok(crate::computers::command(&cfg, &env).is_some())
}
// Keep a fresh install's choice while Cua is unavailable. Older setups
// without an explicit choice keep their existing fallback.
fn default_vm(home: &Path, config: &Value) -> Result<bool> {
    Ok(config[VM]["off"] != true && (config["defaults"][VM] == true || cua_here(home)?))
}

/// What a new bot gets on a daemon that keeps computers: the bots' computer
/// when it can run; this computer's terminal as setup chose, or when there
/// is no bots' computer and setup chose nothing; this computer's desktop
/// when setup shared it.
pub fn new_bot(home: &Path, bot: &str) -> Result<()> {
    let Some(config) = configured(home)? else {
        return Ok(());
    };
    let defaults = &config["defaults"];
    let vm = default_vm(home, &config)?;
    if vm {
        set(home, VM, TERMINAL, bot, true)?;
    }
    // Setup's choice wins, a no included; without one, a bot that can't have
    // the bots' computer gets this computer's terminal, as bots always did.
    let host_terminal = defaults["host_terminal"].as_bool().unwrap_or(!vm);
    if host_terminal {
        set(home, HOST, TERMINAL, bot, true)?;
        if config[VM]["off"] == true && defaults["host_terminal"] == true {
            common::identifier(bot)?;
            let settings = crate::settings::get(home)?;
            let root = common::resolve_workdir(home, common::configured_workdir(&[], &settings))?;
            for name in ["Shared", bot] {
                let path = root.join(name);
                if let Err(e) = std::fs::create_dir(&path)
                    && e.kind() != std::io::ErrorKind::AlreadyExists
                {
                    return Err(e.into());
                }
                if !std::fs::symlink_metadata(&path)?.is_dir() {
                    return Err(Error::new(
                        4302,
                        "Choose a workspace without links in the bots' folders.",
                    ));
                }
            }
            db::open(home)?.execute(
                "UPDATE bots SET workdir=? WHERE name=? AND COALESCE(workdir,'')=''",
                rusqlite::params![root.join(bot).to_string_lossy(), bot],
            )?;
        }
    }
    // Computer Use as setup chose; without a choice, wherever a screen is in
    // reach (the bots' computer, or this one's shared desktop).
    let computer_use = defaults[COMPUTER_USE]
        .as_bool()
        .unwrap_or(vm || host_terminal && host_desktop_on(home)?);
    if computer_use {
        set_computer_use(home, bot, true)?;
    }
    Ok(())
}
/// A deleted bot leaves every computer, and its allowed apps go with it.
pub fn forget_bot(home: &Path, bot: &str) -> Result<()> {
    cancel_pending(home, None, Some(bot), None);
    if configured(home)?.is_none() {
        return Ok(());
    }
    common::update_config(home, |config| {
        if let Some(computers) = config["computers"].as_object_mut() {
            for (id, entry) in computers.iter_mut() {
                if let Some(transfers) = entry.get_mut("transfers").and_then(Value::as_array_mut) {
                    transfers.retain(|t| t["from"] != bot && t["to"] != bot);
                }
                if (id == HOST || device_id(id).is_some())
                    && let Some(folders) = entry["folders"].as_object_mut()
                {
                    folders.retain(|_, folder| {
                        let mut bots = names(&folder["bots"]);
                        bots.retain(|b| b != bot);
                        folder["bots"] = json!(bots);
                        !bots.is_empty()
                    });
                }
                if id == "apps" {
                    for apps in entry
                        .as_object_mut()
                        .into_iter()
                        .flat_map(|m| m.values_mut())
                    {
                        if let Some(map) = apps.as_object_mut() {
                            map.remove(bot);
                        }
                    }
                    continue;
                }
                if id == COMPUTER_USE {
                    let mut bots = names(entry);
                    bots.retain(|b| b != bot);
                    *entry = json!(bots);
                    continue;
                }
                for field in [TERMINAL, SCREEN, "full", "blocked"] {
                    if entry[field].is_array() {
                        let mut bots = names(&entry[field]);
                        bots.retain(|b| b != bot);
                        entry[field] = json!(bots);
                    }
                }
            }
        }
        Ok(())
    })?;
    session_apps()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(h, b, _, _), _| !(h == home && b == bot));
    Ok(())
}
/// A fresh VM install can have a saved Terminal switch before Cua is set up.
/// Show it in settings so the owner can revoke it. Runtime tools still use any().
pub(crate) fn selected_vm_terminal(home: &Path, bot: &str) -> Result<bool> {
    let grants = Grants::read(home, bot)?;
    Ok(grants
        .config
        .as_ref()
        .is_some_and(|c| c["defaults"][VM] == true)
        && grants.has(VM, TERMINAL))
}

/// The bot settings' Terminal switch: on gives the bot the default
/// environment when it has none; off takes every one.
/// `give` false only takes away: a new bot's tool list never adds a
/// computer setup said no to.
pub fn sync_tools(home: &Path, bot: &str, terminal: bool, give: bool) -> Result<()> {
    migrate(home)?;
    let have = any(home, bot, TERMINAL)? || selected_vm_terminal(home, bot)?;
    if terminal && !have && give {
        let computer = if default_vm(home, &configured(home)?.unwrap_or_default())? {
            VM
        } else {
            HOST
        };
        set(home, computer, TERMINAL, bot, true)?;
    } else if !terminal && have {
        // Only a switch that really goes off: a computer switched off leaves
        // the list as if off, and an unrelated save must keep its
        // environments. Then every saved one goes, a switched-off computer's
        // included, so turning it back on can't bring back what was taken.
        for computer in saved_grants(home, bot, TERMINAL)? {
            set(home, &computer, TERMINAL, bot, false)?;
        }
    }
    Ok(())
}
/// The computers whose saved `capability` list names `bot`, whether or not
/// the computer is on now.
fn saved_grants(home: &Path, bot: &str, capability: &str) -> Result<Vec<String>> {
    let Some(config) = configured(home)? else {
        return Ok(vec![]);
    };
    Ok(config
        .as_object()
        .into_iter()
        .flatten()
        .filter(|(id, entry)| {
            valid_computer(id).is_ok() && names(&entry[capability]).iter().any(|b| b == bot)
        })
        .map(|(id, _)| id.clone())
        .collect())
}

// ------------------------------------------------- what a section freezes

pub(crate) fn host_name() -> String {
    crate::osutil::hostname().unwrap_or_else(|| "This computer".into())
}
fn host_os() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macOS",
        "windows" => "Windows",
        "linux" => "Linux",
        other => other,
    }
}
/// A device's name as the user named it when pairing.
fn mobile_device(home: &Path, owner: &str, id: &str) -> Result<bool> {
    Ok(db::open(home)?.query_row("SELECT EXISTS(SELECT 1 FROM devices WHERE owner_id=? AND id=? AND lower(platform) IN ('ios','ipados','android','iphone','ipad','phone','tablet'))",[owner,id],|row|row.get(0))?)
}
pub(crate) fn device_row(home: &Path, owner: &str, device: &str) -> Result<Option<String>> {
    use rusqlite::OptionalExtension;
    Ok(db::open(home)?
        .query_row(
            "SELECT name FROM devices WHERE id=? AND owner_id=? AND revoked_at IS NULL AND platform<>'local'",
            [device, owner],
            |r| r.get::<_, Option<String>>(0),
        )
        .optional()?
        .map(|name| match name.as_deref() {
            Some("Hexbot on darwin") => "Hexbot on macOS".to_owned(),
            Some("Hexbot on win32") => "Hexbot on Windows".to_owned(),
            Some("Hexbot on linux") => "Hexbot on Linux".to_owned(),
            _ => name.unwrap_or_else(|| "A computer".into()),
        }))
}
/// The bot's computers as a section freezes them: ids, names, what each
/// offers this bot. Nothing here changes when a computer comes or goes.
pub fn session_list(home: &Path, owner: &str, bot: &str) -> Result<Value> {
    let mut out = vec![];
    for (id, terminal, desktop) in granted(home, bot)? {
        let (name, kind, os, desktop) = if id == VM {
            (
                "The bots' computer".to_owned(),
                "vm",
                "Linux".to_owned(),
                desktop && cfg!(unix),
            )
        } else if id == HOST {
            (
                host_name(),
                "host",
                host_os().to_owned(),
                desktop && cfg!(unix),
            )
        } else {
            let device = device_id(&id).unwrap_or_default();
            let Some(name) = device_row(home, owner, device)? else {
                continue;
            };
            let os = saved_os(home, &id).unwrap_or_else(|| "a desktop".into());
            (name, "device", os, desktop)
        };
        if !terminal && !desktop {
            continue;
        }
        out.push(
            json!({"id":id,"name":name,"kind":kind,"os":os,"terminal":terminal,"desktop":desktop}),
        );
    }
    Ok(json!(out))
}
fn saved_os(home: &Path, computer: &str) -> Option<String> {
    configured(home).ok().flatten()?[computer]["os"]
        .as_str()
        .map(str::to_owned)
}
/// A section's computers kept to what its tools can reach.
pub fn restricted_list(list: &Value, terminal: bool, desktop: bool) -> Value {
    json!(
        list.as_array()
            .into_iter()
            .flatten()
            .filter_map(|c| {
                let t = terminal && c[TERMINAL] == true;
                let d = desktop && c[DESKTOP] == true;
                (t || d).then(|| {
                    let mut c = c.clone();
                    c[TERMINAL] = json!(t);
                    c[DESKTOP] = json!(d);
                    c
                })
            })
            .collect::<Vec<_>>()
    )
}
/// The computers a section can really reach: a terminal only when it has
/// bash, a desktop only when it has computer_use, and the bots' computer only
/// when it can run. What the prompt lists and what `tools_stale` compares.
pub fn reachable_list(list: &Value, terminal: bool, desktop: bool, vm_runs: bool) -> Value {
    let kept = restricted_list(list, terminal, desktop);
    if vm_runs {
        return kept;
    }
    json!(
        kept.as_array()
            .into_iter()
            .flatten()
            .filter(|c| c["id"] != VM)
            .cloned()
            .collect::<Vec<_>>()
    )
}
/// The computers a chat frozen before computers had, from its toolsets:
/// the bots' computer's desktop with Computer use, this computer's terminal
/// with Terminal. Only ids and capabilities, for `grants_of`.
pub fn legacy_list(toolsets: &Value) -> Value {
    let has = |set: &str| {
        toolsets
            .as_array()
            .is_some_and(|sets| sets.iter().any(|s| s == set))
    };
    let mut out = vec![];
    if has("computer_use") {
        out.push(json!({"id":VM,"terminal":false,"desktop":true}));
    }
    if has("terminal") {
        out.push(json!({"id":HOST,"terminal":true,"desktop":false}));
    }
    json!(out)
}
/// What decides whether a chat's computers changed: ids and what each
/// offers, never a name or an OS.
pub fn grants_of(list: &Value) -> Value {
    json!(
        list.as_array()
            .into_iter()
            .flatten()
            .map(|c| json!([c["id"], c[TERMINAL], c[DESKTOP]]))
            .collect::<Vec<_>>()
    )
}
/// The prompt's Computers block, from the frozen list.
pub fn prompt_block(list: &Value) -> String {
    let Some(items) = list.as_array().filter(|v| !v.is_empty()) else {
        return String::new();
    };
    let first = |cap: &str| {
        items
            .iter()
            .find(|c| c[cap] == true)
            .and_then(|c| c["id"].as_str())
    };
    let mut lines = vec![
        "\n\n# Computers\nYou can act on these computers. Name one by its id in `computer` on bash and computer_use."
            .to_owned(),
    ];
    let mut defaults = vec![];
    if let Some(id) = first(TERMINAL) {
        defaults.push(format!("bash runs on {id}"));
    }
    if let Some(id) = first(DESKTOP) {
        defaults.push(format!("computer_use acts on {id}"));
    }
    if !defaults.is_empty() {
        lines[0].push_str(&format!(" Without it, {}.", defaults.join(" and ")));
    }
    for c in items {
        let mut offers = vec![];
        if c[TERMINAL] == true {
            offers.push("terminal");
        }
        if c[DESKTOP] == true {
            offers.push("desktop");
        }
        let note = match c["kind"].as_str() {
            Some("vm") => {
                "A Linux computer you share with the other bots, separate from the user's. Run code, install programs and browse there first. It is easy to reset, so commands run there without the sandbox and without checks in Auto. Your working directory and file tools are on the computer Hexbot runs on, not here: copy what a command needs."
                    .to_owned()
            }
            Some("host") if c["os"] == "Windows" => {
                "The computer Hexbot runs on. Hexbot has no sandbox on Windows yet, so its terminal works only in Bypass; Computer Use on this computer and the bots' computer, and Vault fills, are unavailable when Hexbot runs on Windows."
                    .to_owned()
            }
            Some("host") => {
                "The computer Hexbot runs on. In chats and rooms, ordinary commands can use the internet and write outside the workspace. Request full_access for protected files, Git metadata, installs that need to write to system or user folders, or local sockets such as Docker or a database. On macOS it also lets you stop programs started earlier. Unattended work stays in the workspace without internet access. The user allows each app on its desktop the first time."
                    .to_owned()
            }
            _ => format!(
                "One of the user's own computers. It is online only while Hexbot is open there; a tool says when it is not. {} Your working directory and file tools are on the computer Hexbot runs on, not there. Commands there may be checked or asked about first, and the user allows each app on its desktop the first time.",
                if c["os"].as_str().is_some_and(|os| os.to_lowercase().contains("windows")) {
                    "Commands there run in PowerShell, so use PowerShell syntax."
                } else {
                    "Commands there run in the user's login shell."
                }
            ),
        };
        lines.push(format!(
            "- {}: {} ({}). {}. {}",
            c["id"].as_str().unwrap_or(""),
            c["name"].as_str().unwrap_or(""),
            c["os"].as_str().unwrap_or(""),
            offers.join(" and "),
            note
        ));
    }
    lines.join("\n")
}

// --------------------------------------------- the user's computers online

struct Endpoint {
    owner: String,
    connection: u64,
    name: String,
    os: String,
    terminal: bool,
    desktop: bool,
    /// What else the app shares with bots: the Mac apps a user's Mac allows
    /// (`apple::APPS`), or a phone's calendar (`PHONE_CALENDAR`).
    shares: Vec<String>,
    folders: Value,
    calendar_zone: Option<chrono_tz::Tz>,
    sender: tokio::sync::mpsc::UnboundedSender<Value>,
}
type Pending = tokio::sync::oneshot::Sender<Result<Value>>;
#[derive(Clone, Copy, Debug)]
struct ApprovalSnapshot {
    global_epoch: Option<u64>,
    bot_epoch: Option<u64>,
    room_epoch: Option<u64>,
}
/// Captures only the approval epochs that govern the effective approval mode of
/// `(bot, room)` at admission time:
/// - Explicit room override (`rooms.approval_mode != 'inherit'`): room only.
/// - Inheriting room or non-room with explicit bot override: bot (+ room if in a room).
/// - Otherwise: global + bot (+ room if in a room).
fn approval_snapshot(
    home: &Path,
    bot: Option<&str>,
    room: Option<&str>,
) -> Result<Option<ApprovalSnapshot>> {
    if bot.is_none() && room.is_none() {
        return Ok(None);
    }
    let db = db::open(home)?;
    let room_mode = match room {
        Some(room_id) => db
            .query_row(
                "SELECT approval_mode FROM rooms WHERE id=?",
                [room_id],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten(),
        None => None,
    };
    let room_epoch = room.map(|r| crate::computers::room_approval_epoch(home, r));
    if room_mode
        .as_deref()
        .is_some_and(|mode| !mode.is_empty() && mode != "inherit")
    {
        return Ok(Some(ApprovalSnapshot {
            global_epoch: None,
            bot_epoch: None,
            room_epoch,
        }));
    }
    let bot_mode = match bot {
        Some(bot_name) => db
            .query_row(
                "SELECT approval_mode FROM bots WHERE name=?",
                [bot_name],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten(),
        None => None,
    };
    let bot_explicit = bot_mode
        .as_deref()
        .is_some_and(|mode| !mode.is_empty() && mode != "inherit");
    let (global_ep, bot_ep) = match bot {
        Some(b) => {
            let (g, be) = crate::computers::approval_epoch(home, b);
            (g, Some(be))
        }
        None => (crate::computers::global_approval_epoch(home), None),
    };
    Ok(Some(ApprovalSnapshot {
        global_epoch: (!bot_explicit).then_some(global_ep),
        bot_epoch: bot_ep,
        room_epoch,
    }))
}
struct PendingRequest {
    home: PathBuf,
    device: String,
    connection: u64,
    label: String,
    bot: Option<String>,
    room: Option<String>,
    kind: &'static str,
    service: Option<&'static str>,
    folder: Option<String>,
    approval: Option<ApprovalSnapshot>,
    stop_check: Option<crate::computers::Check>,
    cancelled: bool,
    cancel_notify: std::sync::Arc<tokio::sync::Notify>,
    sender: Pending,
}
impl PendingRequest {
    fn is_live(&self, home: &Path, device: &str, connection: u64) -> bool {
        !self.cancelled
            && self.home == home
            && self.device == device
            && self.connection == connection
            && !self
                .stop_check
                .as_ref()
                .is_some_and(|check| check().is_err())
            && self.approval.is_none_or(|snap| {
                snap.global_epoch
                    .is_none_or(|ep| crate::computers::global_approval_epoch(home) == ep)
                    && snap.bot_epoch.is_none_or(|ep| {
                        self.bot
                            .as_deref()
                            .is_none_or(|b| crate::computers::approval_epoch(home, b).1 == ep)
                    })
                    && snap.room_epoch.is_none_or(|ep| {
                        self.room
                            .as_deref()
                            .is_none_or(|r| crate::computers::room_approval_epoch(home, r) == ep)
                    })
            })
    }
}
struct Connection {
    revoke: tokio::sync::oneshot::Sender<()>,
    route: &'static str,
    latency_ms: Option<u128>,
    routes: Vec<Value>,
}

#[derive(Default)]
struct Registry {
    endpoints: HashMap<(PathBuf, String), Endpoint>,
    /// Waiting requests keyed by `request_id`.
    pending: HashMap<String, PendingRequest>,
    /// Active WebSocket revocation signals keyed by `(home, device, connection)`.
    revocations: HashMap<(PathBuf, String, u64), Connection>,
}
impl Registry {
    fn cancel_services(&mut self, matches: impl Fn(&PendingRequest, &str) -> bool) {
        self.cancel_matching(|p| p.service.is_some_and(|s| matches(p, s)));
    }

    fn cancel_matching(&mut self, matches: impl Fn(&PendingRequest) -> bool) {
        let ids: Vec<_> = self
            .pending
            .iter()
            .filter(|(_, p)| matches(p))
            .map(|(id, _)| id.clone())
            .collect();
        for id in ids {
            self.cancel_request(&id, "Access to this device was revoked.");
        }
    }

    fn cancel_request(&mut self, id: &str, message: &str) {
        if let Some(req) = self.pending.remove(id) {
            req.cancel_notify.notify_waiters();
            if let Some(endpoint) = self.endpoints.get(&(req.home, req.device))
                && endpoint.connection == req.connection
            {
                send_cancel(endpoint, id);
            }
            let _ = req.sender.send(Err(Error::new(4302, message)));
        }
    }
    /// Fails what went out on one connection of a device: it can't answer
    /// any more, even when the device is back on another connection.
    fn fail_connection(
        &mut self,
        home: &Path,
        device: &str,
        connection: u64,
        error: fn(&str) -> Error,
    ) {
        let ids = self
            .pending
            .iter()
            .filter(|(_, p)| p.home == home && p.device == device && p.connection == connection)
            .map(|(id, _)| id.clone())
            .collect::<Vec<_>>();
        for id in ids {
            if let Some(p) = self.pending.remove(&id) {
                p.cancel_notify.notify_waiters();
                let _ = p.sender.send(Err(error(&p.label)));
            }
        }
    }
}
/// Marks queued paired-device requests cancelled and wakes any in-flight
/// WebSocket send so the socket drops/aborts undelivered frames before
/// delivery (without disturbing requests that have already reached the app or
/// injecting extra wire frames ahead of `release`). Pass no kind to cancel
/// everything, for example when forgetting a device.
fn cancel_pending_in_critical(
    home: &Path,
    device: Option<&str>,
    bot: Option<&str>,
    kind: Option<&str>,
) {
    let mut registry = lock();
    for req in registry.pending.values_mut() {
        if req.cancelled || req.home != home {
            continue;
        }
        if device.is_some_and(|d| req.device != d) {
            continue;
        }
        if bot.is_some_and(|b| req.bot.as_deref() != Some(b)) {
            continue;
        }
        if (req.service.is_some() && device.is_some() && bot.is_some())
            || kind.is_some_and(|k| req.kind != k)
        {
            continue;
        }
        req.cancelled = true;
        req.cancel_notify.notify_waiters();
    }
}
fn send_cancel(endpoint: &Endpoint, id: &str) {
    let frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","session_id":null,"payload":{"kind":"cancel","request_id":common::id(),"cancels":id}}});
    let _ = endpoint.sender.send(frame);
}

pub(crate) fn cancel_access(home: &Path, bot: &str, device: &str) {
    let _crit = crate::computers::dispatch_critical(home);
    // Also ask the source to stop work it has already received.
    lock().cancel_matching(|req| {
        req.home == home && req.bot.as_deref() == Some(bot) && req.device == device
    });
}

pub(crate) fn cancel_service(home: &Path, bot: &str, service: &str, device: Option<&str>) {
    let _crit = crate::computers::dispatch_critical(home);
    lock().cancel_services(|req, id| {
        req.home == home
            && req.bot.as_deref() == Some(bot)
            && id == service
            && device.is_none_or(|d| req.device == d)
    });
}

fn cancel_pending(home: &Path, device: Option<&str>, bot: Option<&str>, kind: Option<&str>) {
    let _crit = crate::computers::dispatch_critical(home);
    cancel_pending_in_critical(home, device, bot, kind);
}
/// Invalidates queued/in-flight paired-device requests when the global or
/// per-bot approval mode changes so work queued under an older mode (e.g.
/// Bypass) cannot reach the paired app after switching to Manual, without
/// disturbing requests governed by an explicit bot or room override.
/// Caller holds `crate::computers::dispatch_critical(home)`.
pub(crate) fn cancel_pending_on_approval_change_in_critical(home: &Path, bot: Option<&str>) {
    let mut registry = lock();
    for req in registry.pending.values_mut() {
        let Some(snap) = req.approval else {
            continue;
        };
        if req.cancelled || req.home != home {
            continue;
        }
        let affected = match bot {
            None => snap.global_epoch.is_some(),
            Some(b) => snap.bot_epoch.is_some() && req.bot.as_deref() == Some(b),
        };
        if !affected {
            continue;
        }
        req.cancelled = true;
        req.cancel_notify.notify_waiters();
    }
}
/// Invalidates queued/in-flight paired-device requests belonging to `room`
/// when that room's approval mode override changes (`hexbot.rooms.update`).
/// Caller holds `crate::computers::dispatch_critical(home)`.
pub(crate) fn cancel_pending_on_room_approval_change_in_critical(home: &Path, room: &str) {
    let mut registry = lock();
    for req in registry.pending.values_mut() {
        let Some(snap) = req.approval else {
            continue;
        };
        if req.cancelled || req.home != home || snap.room_epoch.is_none() {
            continue;
        }
        if req.room.as_deref() != Some(room) {
            continue;
        }
        req.cancelled = true;
        req.cancel_notify.notify_waiters();
    }
}
/// Invalidates queued/in-flight paired-device requests when a bot is deleted.
/// Caller holds `crate::computers::dispatch_critical(home)`.
pub(crate) fn cancel_pending_on_bot_delete_in_critical(home: &Path, bot: &str) {
    cancel_pending_in_critical(home, None, Some(bot), None);
}
/// Immediately cancels and wakes any queued/in-flight paired-device request
/// whose lock-free `stop_check` reports Stop intent (even before dialog
/// cleanup or `Live::state` acquisition runs).
pub(crate) fn cancel_stopped_pending(home: &Path) {
    let _crit = crate::computers::dispatch_critical(home);
    let mut registry = lock();
    for req in registry.pending.values_mut() {
        if req.cancelled || req.home != home {
            continue;
        }
        if req
            .stop_check
            .as_ref()
            .is_some_and(|check| check().is_err())
        {
            req.cancelled = true;
            req.cancel_notify.notify_waiters();
        }
    }
}
/// Removes a dropped/aborted buffered request from `pending` so its caller does
/// not wait until timeout after the WebSocket drops the undelivered frame.
pub fn fail_dropped_request(home: &Path, device: &str, request_id: &str) {
    let removed = {
        let mut registry = lock();
        match registry.pending.get(request_id) {
            Some(p)
                if p.home == home
                    && p.device == device
                    && !p.is_live(home, device, p.connection) =>
            {
                registry.pending.remove(request_id)
            }
            _ => None,
        }
    };
    if let Some(req) = removed {
        req.cancel_notify.notify_waiters();
        let _ = req.sender.send(Err(Error::new(
            4302,
            "That computer action was cancelled before it reached the computer.",
        )));
    }
}
/// Removes and fails a single buffered request when the daemon could not
/// verify the device token due to a transient database error, without detaching
/// the device or closing its WebSocket with `4401`.
pub fn fail_request_on_error(home: &Path, device: &str, connection: u64, request_id: &str) {
    let removed = {
        let _crit = crate::computers::dispatch_critical(home);
        let mut registry = lock();
        match registry.pending.get(request_id) {
            Some(p) if p.home == home && p.device == device && p.connection == connection => {
                registry.pending.remove(request_id)
            }
            _ => None,
        }
    };
    if let Some(req) = removed {
        req.cancel_notify.notify_waiters();
        let _ = req.sender.send(Err(Error::new(
            5200,
            "Could not verify the device before sending that action. Try again.",
        )));
    }
}
fn registry() -> &'static Mutex<Registry> {
    static REGISTRY: OnceLock<Mutex<Registry>> = OnceLock::new();
    REGISTRY.get_or_init(Default::default)
}
fn lock() -> std::sync::MutexGuard<'static, Registry> {
    registry().lock().unwrap_or_else(|e| e.into_inner())
}
/// A connection number, so a device's older connection never detaches its newer one.
pub fn connection_id() -> u64 {
    static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    NEXT.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
}
/// `hexbot.computers.attach`: a desktop app offers its computer. The app
/// sends what the user allowed there; attaching with neither withdraws it.
pub fn attach(
    home: &Path,
    owner: &str,
    device: &str,
    connection: u64,
    sender: tokio::sync::mpsc::UnboundedSender<Value>,
    p: &Value,
) -> Result<Value> {
    if device_row(home, owner, device)?.is_none() {
        return Err(Error::new(
            4302,
            "This is the daemon's own computer. Set it up under This computer in Settings, Devices.",
        ));
    }
    let terminal = p[TERMINAL] == true;
    let desktop = p[DESKTOP] == true;
    let mut folders = json!({});
    for offer in p["folders"].as_array().into_iter().flatten().take(256) {
        let id = common::required(offer, "id")?;
        let name = common::required(offer, "name")?;
        if id.len() != 36
            || !id.chars().all(|c| c.is_ascii_hexdigit() || c == '-')
            || name.len() > 1024
            || name.contains(['/', '\\'])
            || name.chars().any(char::is_control)
        {
            return Err(Error::new(4202, "Invalid shared folder."));
        }
        folders[id] = json!(name);
    }
    let has_folders = folders != json!({});
    if (terminal || desktop || has_folders) && mobile_device(home, owner, device)? {
        return Err(Error::new(
            4302,
            "Phones and tablets cannot share a terminal or screen.",
        ));
    }
    let os = p["os"]
        .as_str()
        .map(|os| os.chars().take(40).collect::<String>())
        .unwrap_or_default();
    // Pairing names are editable. Follow OS renames only for automatic
    // labels, including the defaults used by older desktop and phone apps.
    if let Some(hostname) = p["name"]
        .as_str()
        .map(str::trim)
        .filter(|n| !n.is_empty() && n.chars().count() <= 128 && !n.chars().any(char::is_control))
        && matches!(
            os.as_str(),
            "macOS" | "Windows" | "Linux" | "iOS" | "iPadOS" | "Android"
        )
    {
        db::open(home)?.execute(
            "UPDATE devices SET hostname=?1, os=?2,
                name=CASE WHEN name IS NULL OR name=hostname OR name IN
                  ('', 'Unnamed device', 'Hexbot on darwin', 'Hexbot on win32', 'Hexbot on linux',
                   'Hexbot on macOS', 'Hexbot on Windows', 'Hexbot on Linux',
                   'Hexbot on iPhone', 'Hexbot on Android')
                  THEN ?1 ELSE name END
             WHERE id=?3 AND owner_id=?4 AND platform<>'local' AND revoked_at IS NULL
               AND (hostname IS NOT ?1 OR os IS NOT ?2)",
            rusqlite::params![hostname, os, device, owner],
        )?;
    }
    // Older clients sent stale app names after disabling their terminal.
    let mac = crate::apple::is_mac_os(&os);
    let mut shares: Vec<String> = if (terminal || p["independent_mac_apps"] == true) && mac {
        p["mac_apps"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .filter(|app| crate::apple::app(app).is_some())
            .map(str::to_owned)
            .collect()
    } else {
        vec![]
    };
    shares.sort();
    shares.dedup();
    if !terminal && !desktop && !mac {
        for share in [PHONE_CALENDAR, PHONE_LOCATION, PHONE_HEALTH]
            .into_iter()
            .filter(|s| *s != PHONE_HEALTH || os == "iOS")
            .chain(
                crate::phone::HEALTH
                    .iter()
                    .copied()
                    .filter(|_| matches!(os.as_str(), "iOS" | "iPadOS")),
            )
        {
            if p[share] == true {
                shares.push(share.to_owned());
            }
        }
    }
    let offered = terminal || desktop || !shares.is_empty() || has_folders;
    // Remember what was offered for offline settings and stable tool registration.
    // Dispatch still requires a live endpoint offering this service.
    let services: Vec<_> = shares
        .iter()
        .filter_map(|s| crate::device_access::service_of(s))
        .collect();
    let key = (home.to_owned(), device.to_owned());
    let computer = device_computer(device);
    let separate = p["screen_grants"] == true;
    let saved = configured(home)?.unwrap_or_default();
    let entry = &saved[&computer];
    let save_os = (terminal || desktop || has_folders) && !os.is_empty();
    if (save_os && entry["os"] != os)
        || names(&entry["services"]) != services
        || (entry["shares_terminal"] == true) != terminal
        || (entry["shares_desktop"] == true) != desktop
        || (separate && (terminal || desktop) && !entry[SCREEN].is_array())
    {
        // Persist the grant boundary before making the endpoint reachable.
        // Old terminal assignments don't prove this client shared a screen.
        migrate(home)?;
        common::update_config(home, |config| {
            let entry = &mut config["computers"][&computer];
            if save_os {
                entry["os"] = json!(os);
            }
            entry["services"] = json!(services);
            entry["shares_terminal"] = json!(terminal);
            entry["shares_desktop"] = json!(desktop);
            if separate && !entry[SCREEN].is_array() {
                entry[SCREEN] = json!([]);
            }
            Ok(())
        })?;
    }
    let mut replaced = None;
    {
        let _crit = crate::computers::dispatch_critical(home);
        let mut registry = lock();
        // Screen sharing belongs to the device. A withdrawal can arrive on
        // another connection while the old one still has work in flight.
        if !desktop {
            registry.cancel_matching(|req| {
                req.home == home && req.device == device && req.kind == DESKTOP
            });
        }
        registry.cancel_matching(|req| {
            req.home == home
                && req.device == device
                && req
                    .folder
                    .as_ref()
                    .is_some_and(|root| folders[root].is_null())
        });
        registry.cancel_services(|req, service| {
            req.home == home
                && req.device == device
                && req.connection == connection
                && !shares
                    .iter()
                    .any(|share| crate::device_access::service_of(share) == Some(service))
        });
        if !offered {
            if registry
                .endpoints
                .get(&key)
                .is_some_and(|e| e.connection == connection)
            {
                registry.endpoints.remove(&key);
                registry.fail_connection(home, device, connection, offline_error);
            } else if let Some(endpoint) = registry.endpoints.get_mut(&key) {
                endpoint.desktop = false;
            }
        } else {
            // A newer connection replaces an older one, which may be dead
            // without anyone knowing yet. What went out on it may still be
            // running in the app, so it fails only once the app, asked on
            // the new connection, confirms it stopped everything bots
            // started there; until then it waits as before, until the old
            // connection closes or the request times out.
            replaced = registry
                .endpoints
                .get(&key)
                .map(|e| e.connection)
                .filter(|old| *old != connection)
                .filter(|old| {
                    registry
                        .pending
                        .values()
                        .any(|p| p.home == home && p.device == device && p.connection == *old)
                });
            registry.endpoints.insert(
                key,
                Endpoint {
                    owner: owner.to_owned(),
                    connection,
                    name: p["name"]
                        .as_str()
                        .map(|n| n.chars().take(80).collect())
                        .unwrap_or_default(),
                    os: os.clone(),
                    terminal,
                    desktop,
                    calendar_zone: if p[PHONE_CALENDAR] == true {
                        p["calendar_zone"].as_str().and_then(|s| s.parse().ok())
                    } else {
                        None
                    },
                    shares,
                    folders,
                    sender,
                },
            );
        }
    }
    if let (Some(old), Ok(runtime)) = (replaced, tokio::runtime::Handle::try_current()) {
        let (home, owner, device) = (home.to_owned(), owner.to_owned(), device.to_owned());
        runtime.spawn(async move {
            // Marked, so the app keeps offering its computer on the new
            // connection (Forget's release takes the offer away).
            let released = device_call(
                &home,
                &owner,
                &device,
                RELEASE,
                json!({"reason":"replaced"}),
                Duration::from_secs(5),
            )
            .await
            .is_ok_and(|answer| answer["released"] == true);
            if released {
                lock().fail_connection(&home, &device, old, replaced_error);
            }
        });
    }
    changed(home, owner);
    Ok(json!({"computer":computer,"attached":offered}))
}
/// The connection closed: its computer goes offline and its waiting work fails.
pub fn detach(home: &Path, device: &str, connection: u64) {
    let owner = {
        let _crit = crate::computers::dispatch_critical(home);
        let mut registry = lock();
        let key = (home.to_owned(), device.to_owned());
        // What went out on this connection fails, even when the device is
        // already back on a newer one.
        registry.fail_connection(home, device, connection, offline_error);
        if !registry
            .endpoints
            .get(&key)
            .is_some_and(|e| e.connection == connection)
        {
            return;
        }
        registry.endpoints.remove(&key).map(|e| e.owner)
    };
    if let Some(owner) = owner {
        // Its screen may differ when it comes back: the next pointed action
        // waits for a new screenshot.
        SHOTS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .remove(&(home.to_owned(), format!("device:{device}")));
        changed(home, &owner);
    }
}
/// Drop any attached endpoint for `device` immediately (e.g. on device revocation).
pub fn detach_device(home: &Path, device: &str) {
    let connection = lock()
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .map(|e| e.connection);
    if let Some(connection) = connection {
        detach(home, device, connection);
    }
}
/// Fence every queued/in-flight computer request for `device` BEFORE a
/// revocation transaction commits, without detaching its endpoint or firing
/// the `4401` authentication revocation signal so a rolled-back SQLite revoke
/// leaves an idle still-paired desktop both signed in and attached.
pub fn fence_device(home: &Path, device: &str) {
    cancel_pending(home, Some(device), None, None);
}
/// Detach `device` AND immediately notify all active WebSocket connections for
/// that device so revocation closes them without waiting for the 1s poll or
/// letting a backpressured buffered frame flush.
pub fn revoke_device(home: &Path, device: &str) {
    detach_device(home, device);
    let _crit = crate::computers::dispatch_critical(home);
    let signals = {
        let mut registry = lock();
        let keys: Vec<_> = registry
            .revocations
            .keys()
            .filter(|(h, d, _)| h == home && d == device)
            .cloned()
            .collect();
        keys.into_iter()
            .filter_map(|k| registry.revocations.remove(&k).map(|c| c.revoke))
            .collect::<Vec<_>>()
    };
    for tx in signals {
        let _ = tx.send(());
    }
}
/// Registers a per-connection revocation signal closed immediately by `revoke_device`.
pub fn register_revoke_signal(
    home: &Path,
    device: &str,
    connection: u64,
) -> tokio::sync::oneshot::Receiver<()> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    lock().revocations.insert(
        (home.to_owned(), device.to_owned(), connection),
        Connection {
            revoke: tx,
            route: "Direct",
            latency_ms: None,
            routes: vec![],
        },
    );
    rx
}

/// Presence follows the authenticated socket, even when it offers no tools.
/// Routes are descriptive only and never participate in authorization.
pub(crate) fn note_connection(
    home: &Path,
    device: &str,
    connection: u64,
    route: &'static str,
    latency: Option<Duration>,
) {
    if let Some(c) = lock()
        .revocations
        .get_mut(&(home.to_owned(), device.to_owned(), connection))
    {
        c.route = route;
        c.latency_ms = latency.map(|d| d.as_millis().max(1));
    }
}
// Probe results are display-only and expire with this exact socket.
pub(crate) fn report_routes(
    home: &Path,
    device: &str,
    connection: u64,
    p: &Value,
) -> Result<Value> {
    let mut rows = vec![];
    for row in p["routes"].as_array().into_iter().flatten().take(10) {
        let name = common::required(row, "route")?;
        let state = common::required(row, "state")?;
        let address = common::required(row, "address")?;
        if !matches!(name, "LAN" | "Tailscale" | "Hex Connect" | "Direct")
            || !matches!(state, "active" | "standby" | "unavailable" | "disabled")
            || address.len() > 256
            || !address
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b".:-[]".contains(&b))
        {
            return Err(Error::new(4202, "Invalid connection details."));
        }
        rows.push(json!({"route":name,"state":state,"address":address,
            "latency_ms":row["latency_ms"].as_u64().filter(|ms| *ms<=60_000)}));
    }
    if rows.first().is_some_and(|r| r["state"] == "active")
        && rows.iter().skip(1).all(|r| r["state"] != "active")
        && let Some(c) =
            lock()
                .revocations
                .get_mut(&(home.to_owned(), device.to_owned(), connection))
    {
        c.routes = rows;
    }
    Ok(json!({"ok":true}))
}

pub(crate) fn connections(home: &Path, device: &str) -> Value {
    let registry = lock();
    let mut routes = registry
        .revocations
        .iter()
        .filter(|((h, d, _), _)| h == home && d == device)
        .flat_map(|((_, _, id), c)| {
            let mut rows = c.routes.clone();
            if let Some(active) = rows.first_mut() {
                if let Some(ms) = c.latency_ms {
                    active["latency_ms"] = json!(ms);
                }
                if c.route != "Direct" {
                    active["route"] = json!(c.route);
                }
            } else {
                rows.push(json!({"route":c.route,"latency_ms":c.latency_ms}));
            }
            rows.into_iter().map(|row| (*id, row))
        })
        .collect::<Vec<_>>();
    routes.sort_by_key(|(id, _)| *id);
    Value::Array(routes.into_iter().map(|(_, c)| c).collect())
}
/// Removes a connection's revocation signal when the WebSocket closes.
pub fn unregister_revoke_signal(home: &Path, device: &str, connection: u64) {
    lock()
        .revocations
        .remove(&(home.to_owned(), device.to_owned(), connection));
}
/// If `connection` is still the active attached endpoint for `device` AND
/// `request_id` is still live (not cancelled by Stop, grant removal, approval
/// mode change, timeout, or detach), returns its per-request cancellation
/// signal so an in-flight WebSocket write can abort immediately on cancellation.
pub fn request_cancel_signal(
    home: &Path,
    device: &str,
    connection: u64,
    request_id: &str,
) -> Option<std::sync::Arc<tokio::sync::Notify>> {
    let registry = lock();
    if !registry
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .is_some_and(|e| e.connection == connection)
    {
        return None;
    }
    registry
        .pending
        .get(request_id)
        .filter(|p| p.is_live(home, device, connection))
        .map(|p| p.cancel_notify.clone())
}
/// Whether `connection` is still the active attached endpoint for `device` AND
/// `request_id` is still live on that exact connection.
pub fn is_request_live(home: &Path, device: &str, connection: u64, request_id: &str) -> bool {
    request_cancel_signal(home, device, connection, request_id).is_some()
}
#[cfg(test)]
pub(crate) fn insert_pending_for_test(
    home: &Path,
    device: &str,
    connection: u64,
    request_id: &str,
    bot: Option<&str>,
    kind: &'static str,
) -> tokio::sync::oneshot::Receiver<Result<Value>> {
    insert_pending_full_for_test(home, device, connection, request_id, bot, None, kind, None)
}
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
pub(crate) fn insert_pending_full_for_test(
    home: &Path,
    device: &str,
    connection: u64,
    request_id: &str,
    bot: Option<&str>,
    room: Option<&str>,
    kind: &'static str,
    stop_check: Option<crate::computers::Check>,
) -> tokio::sync::oneshot::Receiver<Result<Value>> {
    let (tx, rx) = tokio::sync::oneshot::channel();
    let approval = approval_snapshot(home, bot, room).expect("approval_snapshot in test");
    lock().pending.insert(
        request_id.to_owned(),
        PendingRequest {
            home: home.to_owned(),
            device: device.to_owned(),
            connection,
            label: "Laptop".into(),
            bot: bot.map(str::to_owned),
            room: room.map(str::to_owned),
            kind,
            service: None,
            folder: None,
            approval,
            stop_check,
            cancelled: false,
            cancel_notify: std::sync::Arc::new(tokio::sync::Notify::new()),
            sender: tx,
        },
    );
    rx
}
#[cfg(test)]
pub(crate) fn remove_pending_for_test(home: &Path, request_id: &str) {
    let _crit = crate::computers::dispatch_critical(home);
    if let Some(req) = lock().pending.remove(request_id) {
        req.cancel_notify.notify_waiters();
    }
}
/// `hexbot.computers.reply`: the app's answer to one request. Only the device
/// that was asked can answer it.
pub fn reply(home: &Path, device: &str, p: &Value) -> Result<Value> {
    let id = common::required(p, "request_id")?;
    let sender = {
        let mut registry = lock();
        match registry.pending.get(id) {
            Some(p) if p.home == home && p.device == device => registry.pending.remove(id),
            _ => None,
        }
    };
    let Some(req) = sender else {
        return Err(Error::new(4204, "request is no longer waiting"));
    };
    let result = match p["error"].as_str() {
        Some(error) => Err(Error::new(
            4211,
            error.chars().take(2000).collect::<String>(),
        )),
        None => Ok(p["result"].clone()),
    };
    let _ = req.sender.send(result);
    Ok(json!({"ok":true}))
}
/// A request on a connection that a newer one replaced, stopped once the
/// app confirmed it: the computer is back, so the bot can try again.
fn replaced_error(name: &str) -> Error {
    Error::new(
        4212,
        format!("The connection to {name} was replaced and this was stopped there. Try again."),
    )
}
fn offline_error(name: &str) -> Error {
    Error::new(
        4212,
        format!(
            "{name} is offline: Hexbot is not open there, or the user stopped bots on it. Tell the user, or use another computer."
        ),
    )
}
pub(crate) fn offered_folders(home: &Path, device: &str) -> Value {
    lock()
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .map(|e| e.folders.clone())
        .unwrap_or_default()
}

pub(crate) fn cancel_folder(home: &Path, device: &str, root: &str, bot: Option<&str>) {
    let _crit = crate::computers::dispatch_critical(home);
    lock().cancel_matching(|req| {
        req.home == home
            && req.device == device
            && req.folder.as_deref() == Some(root)
            && bot.is_none_or(|name| req.bot.as_deref() == Some(name))
    });
}

fn online(home: &Path, device: &str) -> Option<(bool, bool, String, String)> {
    lock()
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .map(|e| (e.terminal, e.desktop, e.name.clone(), e.os.clone()))
}

pub(crate) fn offers_screen(home: &Path, device: &str) -> bool {
    online(home, device).is_some_and(|(_, desktop, ..)| desktop)
}

/// Only ask for a bot grant on a paired desktop that already offers its
/// screen independently. Recheck when the owner answers.
pub(crate) fn shared_screen(home: &Path, owner: &str, bot: &str, computer: &str) -> Result<String> {
    let device = device_id(computer).ok_or_else(|| not_granted(computer, DESKTOP))?;
    let name = device_row(home, owner, device)?
        .ok_or_else(|| Error::new(4204, "This computer is no longer paired."))?;
    common::bot_owner(home, owner, bot)?;
    crate::device_access::require_custom(home, bot, computer)?;
    if !computer_use_on(home, bot)? {
        return Err(Error::new(
            4302,
            "Computer Use is off for this bot in Settings, Plugins.",
        ));
    }
    // A second connection can withdraw sharing while the first stays open.
    let config = configured(home)?.unwrap_or_default();
    if config[computer]["shares_desktop"] != true
        || !offers_screen(home, device)
        || mobile_device(home, owner, device)?
    {
        return Err(Error::new(
            4302,
            format!(
                "{name} is offline or isn't sharing its screen. Open Hexbot there and check Computer Use under Settings, Devices, Sharing."
            ),
        ));
    }
    if !config[computer][SCREEN].is_array() {
        return Err(Error::new(
            4302,
            format!("Update Hexbot on {name} to share its screen separately from terminal access."),
        ));
    }
    Ok(name)
}

/// Caller holds the dispatch gate. As in Settings, take the config writer
/// before the Stop lock. Never wait for the writer while blocking Stop.
pub(crate) fn grant_shared_screen(
    home: &Path,
    owner: &str,
    bot: &str,
    computer: &str,
    epoch: u64,
    still_stop: crate::computers::Check,
) -> Result<()> {
    let writer = common::config_writer()?;
    let mut config = common::read_config(home)?;
    shared_screen(home, owner, bot, computer)?;
    let _crit = crate::computers::dispatch_critical(home);
    still_stop()?;
    if crate::computers::bot_delete_epoch(home, bot) != epoch
        || !device_id(computer).is_some_and(|id| offers_screen(home, id))
    {
        return Err(not_granted(computer, DESKTOP));
    }
    assign(&mut config["computers"][computer][SCREEN], bot, true);
    writer.write(home, &config)
}
/// Only the current connection knows the phone's calendar time zone.
pub(crate) fn calendar_zone(home: &Path, computer: &str) -> Option<chrono_tz::Tz> {
    lock()
        .endpoints
        .get(&(home.to_owned(), device_id(computer)?.to_owned()))?
        .calendar_zone
}

/// What `device`'s app shares with bots now: Mac apps, or a phone's calendar.
pub fn shared(home: &Path, device: &str) -> Vec<String> {
    lock()
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .map(|e| e.shares.clone())
        .unwrap_or_default()
}
/// The owner's devices online now that share `share` (a Mac app's id, or
/// `PHONE_CALENDAR`), as their ids and names, in the order they paired.
pub fn sharing(home: &Path, owner: &str, share: &str) -> Result<Vec<(String, String)>> {
    let online: HashSet<String> = lock()
        .endpoints
        .iter()
        .filter(|((h, _), e)| h == home && e.owner == owner && e.shares.iter().any(|s| s == share))
        .map(|((_, device), _)| device.clone())
        .collect();
    if online.is_empty() {
        return Ok(vec![]);
    }
    let conn = db::open(home)?;
    let mut stmt = conn.prepare(
        "SELECT id, COALESCE(name,'A device') FROM devices WHERE owner_id=? AND revoked_at IS NULL AND platform<>'local' ORDER BY created_at",
    )?;
    let rows = stmt
        .query_map([owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?;
    Ok(rows
        .into_iter()
        .filter(|(id, _)| online.contains(id))
        .collect())
}
/// Sends work for a Mac app (`MAC`) or a phone's calendar (`PHONE`) to the
/// owner's `device` and waits for its answer. The app checks again that it
/// shares what is asked before it runs anything.
pub async fn share_call(
    home: &Path,
    owner: &str,
    bot: &str,
    device: &str,
    kind: &'static str,
    payload: Value,
    wait: Duration,
) -> Result<Value> {
    debug_assert!(kind == MAC || kind == PHONE);
    let connector = crate::device_access::connector(kind, common::required(&payload, "app")?)?;
    let target = device_computer(device);
    let check = || crate::device_access::check(home, bot, connector, &target);
    let answer = device_call_checked(
        home,
        owner,
        Some(bot),
        None,
        device,
        kind,
        payload,
        wait,
        None,
        false,
        Some(check),
        None::<fn() -> Result<()>>,
        None,
    )
    .await?;
    check()?;
    if !shared(home, device)
        .iter()
        .any(|s| crate::device_access::service_of(s) == Some(connector))
    {
        return Err(Error::new(4302, "The device stopped sharing this service."));
    }
    Ok(answer)
}
/// Sends one request to a user's computer and waits for its answer.
async fn device_call(
    home: &Path,
    owner: &str,
    device: &str,
    kind: &'static str,
    payload: Value,
    wait: Duration,
) -> Result<Value> {
    device_call_until(home, owner, device, kind, payload, wait, None).await
}
/// `device_call` that also watches `stop`: when it turns true (the chat was
/// stopped), the computer is told to end the request, and the call keeps
/// waiting for its answer, so whoever holds the computer holds it until the
/// request has settled.
#[allow(clippy::too_many_arguments)]
async fn device_call_until(
    home: &Path,
    owner: &str,
    device: &str,
    kind: &'static str,
    payload: Value,
    wait: Duration,
    stop: Option<tokio::sync::watch::Receiver<bool>>,
) -> Result<Value> {
    device_call_checked(
        home,
        owner,
        None,
        None,
        device,
        kind,
        payload,
        wait,
        stop,
        false,
        None::<fn() -> Result<()>>,
        None::<fn() -> Result<()>>,
        None,
    )
    .await
}
/// `device_call_until` with optional dispatch serialization: `check_policy`
/// runs under `dispatch_gate` (outside `dispatch_critical`) before the device
/// row lookup, and `check_stop` + `stop` are ordered with the outbound enqueue
/// under `dispatch_critical` (the same lock Stop holds when publishing its
/// epoch) so neither a mode/grant change nor Stop can lose to enqueue.
/// `stored_stop_check` is also saved on `PendingRequest` so Stop intent wakes
/// and aborts the paired-device WebSocket sender directly before dialog cleanup.
/// When `refuse_if_gate_waited` is true and `dispatch_gate` was contended,
/// policy and Stop are still checked under the gate and `gate_waited_error()`
/// is returned without enqueueing so desktop callers re-resolve target windows.
#[allow(clippy::too_many_arguments)]
pub(crate) async fn device_call_checked<P, S>(
    home: &Path,
    owner: &str,
    bot: Option<&str>,
    room: Option<&str>,
    device: &str,
    kind: &'static str,
    mut payload: Value,
    wait: Duration,
    stop: Option<tokio::sync::watch::Receiver<bool>>,
    refuse_if_gate_waited: bool,
    check_policy: Option<P>,
    check_stop: Option<S>,
    stored_stop_check: Option<crate::computers::Check>,
) -> Result<Value>
where
    P: Fn() -> Result<()>,
    S: Fn() -> Result<()>,
{
    let id = common::id();
    let (sender, receiver) = tokio::sync::oneshot::channel();
    let mut activity = None;
    let label = {
        let needs_gate = check_policy.is_some() || matches!(kind, TERMINAL | DESKTOP);
        let (waited, _gate) = if needs_gate {
            #[cfg(test)]
            if check_policy.is_some() {
                crate::computers::signal_dispatch_wait(home);
            }
            let gate = crate::computers::dispatch_gate(home);
            match gate.clone().try_lock_owned() {
                Ok(guard) => (false, Some(guard)),
                Err(_) => (true, Some(gate.lock_owned().await)),
            }
        } else {
            (false, None)
        };
        if let Some(check) = &check_policy {
            check()?;
        }
        let approval = approval_snapshot(home, bot, room)?;
        if waited && refuse_if_gate_waited {
            let _crit = if check_stop.is_some() || stop.is_some() {
                Some(crate::computers::dispatch_critical(home))
            } else {
                None
            };
            if stop.as_ref().is_some_and(|stop| *stop.borrow()) {
                return Err(Error::new(5201, "The action was stopped."));
            }
            if let Some(check) = &check_stop {
                check()?;
            }
            return Err(crate::connectors::gate_waited_error());
        }
        let label = match device_row(home, owner, device)? {
            Some(label) => label,
            None if matches!(kind, TERMINAL | DESKTOP | MAC | PHONE | FOLDER) => {
                // Require an active, non-revoked device row before enqueuing
                // any work, a Mac app's or a phone's included, even if grant
                // cleanup failed or the WebSocket endpoint has not rechecked
                // its token yet.
                detach_device(home, device);
                return Err(Error::new(
                    4302,
                    "That computer is no longer paired. Pair it again in Settings, Devices.",
                ));
            }
            None => "That computer".into(),
        };
        let _crit = if check_stop.is_some() || stop.is_some() {
            match crate::computers::try_dispatch_critical(home) {
                Some(guard) => Some(guard),
                None => {
                    if refuse_if_gate_waited {
                        let _crit = crate::computers::dispatch_critical(home);
                        if stop.as_ref().is_some_and(|stop| *stop.borrow()) {
                            return Err(Error::new(5201, "The action was stopped."));
                        }
                        if let Some(check) = &check_stop {
                            check()?;
                        }
                        return Err(crate::connectors::gate_waited_error());
                    }
                    Some(crate::computers::dispatch_critical(home))
                }
            }
        } else {
            None
        };
        if stop.as_ref().is_some_and(|stop| *stop.borrow()) {
            return Err(Error::new(5201, "The action was stopped."));
        }
        if let Some(check) = &check_stop {
            check()?;
        }
        let mut registry = lock();
        let key = (home.to_owned(), device.to_owned());
        let Some(endpoint) = registry.endpoints.get(&key).filter(|e| e.owner == owner) else {
            return Err(offline_error(&label));
        };
        let folder = (kind == FOLDER).then(|| {
            payload["args"]["root"]
                .as_str()
                .unwrap_or_default()
                .to_owned()
        });
        if let Some(root) = &folder
            && !endpoint.folders[root].is_string()
        {
            return Err(Error::new(
                4302,
                "This folder is no longer shared on that computer.",
            ));
        }
        let allowed = match kind {
            TERMINAL => endpoint.terminal,
            DESKTOP => endpoint.desktop,
            MAC => payload["app"]
                .as_str()
                .is_some_and(|app| endpoint.shares.iter().any(|s| s == app)),
            PHONE => crate::phone::share_of(payload["app"].as_str().unwrap_or(""))
                .is_some_and(|share| endpoint.shares.iter().any(|s| s == share)),
            _ => true,
        };
        if !allowed && kind == MAC {
            let app = crate::apple::app(payload["app"].as_str().unwrap_or(""))
                .map_or("that app", |a| a.name);
            return Err(Error::new(
                4302,
                format!(
                    "{label} doesn't share {app} with bots. The user turns it on under Mac apps in Hexbot's Settings, Devices on that Mac."
                ),
            ));
        }
        if !allowed && kind == PHONE {
            let what = crate::phone::what(payload["app"].as_str().unwrap_or(""));
            return Err(Error::new(
                4302,
                format!(
                    "{label} doesn't share {what} with bots. The user turns it on in Hexbot's settings on that phone."
                ),
            ));
        }
        if !allowed {
            return Err(Error::new(
                4302,
                if kind == TERMINAL {
                    format!(
                        "{label} does not let bots work on it. The user turns on Share terminal in Hexbot on that computer."
                    )
                } else {
                    format!(
                        "{label} does not let Computer Use reach its screen. The user turns on Computer Use here in Hexbot on that computer."
                    )
                },
            ));
        }
        let service = if matches!(kind, MAC | PHONE) {
            Some(crate::device_access::connector(
                kind,
                common::required(&payload, "app")?,
            )?)
        } else {
            None
        };
        payload["request_id"] = json!(id);
        payload["kind"] = json!(kind);
        let frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","session_id":null,"payload":payload}});
        let connection = endpoint.connection;
        let endpoint_tx = endpoint.sender.clone();
        registry.pending.insert(
            id.clone(),
            PendingRequest {
                home: home.to_owned(),
                device: device.to_owned(),
                connection,
                label: label.clone(),
                bot: bot.map(str::to_owned),
                room: room.map(str::to_owned),
                kind,
                service,
                folder,
                approval,
                stop_check: stored_stop_check.clone(),
                cancelled: false,
                cancel_notify: std::sync::Arc::new(tokio::sync::Notify::new()),
                sender,
            },
        );
        if endpoint_tx.send(frame).is_err() {
            registry.pending.remove(&id);
            return Err(offline_error(&label));
        }
        if let Some(bot) = bot {
            let action = service.map(crate::connectors::name).unwrap_or_else(|| {
                if kind == TERMINAL {
                    "Terminal".into()
                } else if kind == FOLDER {
                    "Shared files".into()
                } else {
                    "Computer Use".into()
                }
            });
            activity = Some(activity::start(
                home,
                &device_computer(device),
                bot,
                &action,
                Some(&id),
            ));
        }
        label
    };
    // Dropped before its answer (the user stopped the chat): the computer is
    // told to end that one request.
    struct Cancel<'a> {
        home: &'a Path,
        device: &'a str,
        id: String,
        done: bool,
    }
    impl Drop for Cancel<'_> {
        fn drop(&mut self) {
            if self.done {
                return;
            }
            let _crit = crate::computers::dispatch_critical(self.home);
            let mut registry = lock();
            if let Some(req) = registry.pending.remove(&self.id) {
                req.cancel_notify.notify_waiters();
            }
            if let Some(endpoint) = registry
                .endpoints
                .get(&(self.home.to_owned(), self.device.to_owned()))
            {
                send_cancel(endpoint, &self.id);
            }
        }
    }
    let mut cancel = Cancel {
        home,
        device,
        id: id.clone(),
        done: false,
    };
    // Some(answer) when it came, None when the wait ran out.
    let answer = match stop {
        None => tokio::time::timeout(wait, receiver).await.ok(),
        Some(mut stop) => {
            let deadline = tokio::time::Instant::now() + wait;
            let mut receiver = receiver;
            let mut told = false;
            let stop_notify = crate::computers::stop_notify(home);
            loop {
                let stop_intent = async {
                    if let Some(check) = &stored_stop_check {
                        loop {
                            let notified = stop_notify.notified();
                            if check().is_err() {
                                return;
                            }
                            notified.await;
                        }
                    } else {
                        std::future::pending::<()>().await;
                    }
                };
                tokio::select! {
                    got = &mut receiver => break Some(got),
                    _ = tokio::time::sleep_until(deadline) => break None,
                    changed = stop.changed(), if !told => {
                        if changed.is_err() || *stop.borrow() {
                            told = true;
                            let _crit = crate::computers::dispatch_critical(home);
                            let mut registry = lock();
                            if let Some(req) = registry.pending.get_mut(&id) {
                                req.cancelled = true;
                                req.cancel_notify.notify_waiters();
                            }
                            if let Some(endpoint) = registry
                                .endpoints
                                .get(&(home.to_owned(), device.to_owned()))
                            {
                                let frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","session_id":null,"payload":{"kind":"cancel","request_id":common::id(),"cancels":id}}});
                                let _ = endpoint.sender.send(frame);
                            }
                        }
                    }
                    _ = stop_intent, if !told => {
                        told = true;
                        let _crit = crate::computers::dispatch_critical(home);
                        let mut registry = lock();
                        if let Some(req) = registry.pending.get_mut(&id) {
                            req.cancelled = true;
                            req.cancel_notify.notify_waiters();
                        }
                        if let Some(endpoint) = registry
                            .endpoints
                            .get(&(home.to_owned(), device.to_owned()))
                        {
                            let frame = json!({"jsonrpc":"2.0","method":"event","params":{"type":"hexbot.computers.request","session_id":null,"payload":{"kind":"cancel","request_id":common::id(),"cancels":id}}});
                            let _ = endpoint.sender.send(frame);
                        }
                    }
                }
            }
        }
    };
    // An answer arrived: nothing to cancel. A timeout leaves the guard to
    // tell the computer, so a late action is refused there.
    cancel.done = answer.is_some();
    drop(cancel);
    lock().pending.remove(&id);
    if let Some(row) = activity {
        row.finish(match &answer {
            Some(Ok(Ok(_))) => "Completed",
            Some(Ok(Err(e))) if e.code == 4302 => "Stopped",
            _ => "Failed",
        });
    }
    match answer {
        Some(Ok(result)) => result,
        Some(Err(_)) => Err(offline_error(&label)),
        None => Err(Error::new(
            4211,
            format!("{label} took too long to answer."),
        )),
    }
}
/// Tells the owner's apps to read the computers again.
pub(crate) fn device_changes() -> &'static tokio::sync::Notify {
    static CHANGES: std::sync::OnceLock<tokio::sync::Notify> = std::sync::OnceLock::new();
    CHANGES.get_or_init(tokio::sync::Notify::new)
}

pub(crate) fn changed(home: &Path, owner: &str) {
    device_changes().notify_waiters();
    if let Some(events) = hubs().lock().unwrap_or_else(|e| e.into_inner()).get(home) {
        events.emit(owner, None, "hexbot.computers.changed", json!({}));
    }
}
fn hubs() -> &'static Mutex<HashMap<PathBuf, crate::events::EventHub>> {
    static HUBS: OnceLock<Mutex<HashMap<PathBuf, crate::events::EventHub>>> = OnceLock::new();
    HUBS.get_or_init(Default::default)
}
pub fn attach_events(home: &Path, events: crate::events::EventHub) {
    hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(home.to_owned(), events);
}

// ------------------------------------------------------------- terminals

/// Runs a command on the bots' computer or a user's computer. This
/// computer's terminal is Pi's bash, which the extension runs itself.
/// `still` checks, right before the command is sent, that the approval
/// mode its gate decided under is still the section's and the section has
/// not been stopped.
pub async fn terminal(
    home: &Path,
    owner: &str,
    bot: &str,
    computer: &str,
    command: &str,
    timeout: Option<u64>,
    still: impl Fn() -> Result<()>,
) -> Result<Value> {
    terminal_checked_inner(
        home, owner, bot, None, computer, command, timeout, &still, &still, None,
    )
    .await
}

/// Runs a terminal command on `computer`, checking `still_policy` (mode and
/// grants) under `dispatch_gate` and reserving `dispatch_critical` only for
/// the fast in-memory `still_stop` check and `cua sb exec` spawn / paired-device
/// enqueue. `still_stop` is also stored on the paired-device `PendingRequest`
/// so Stop intent cancels and wakes the WebSocket sender immediately.
#[allow(clippy::too_many_arguments)]
pub async fn terminal_checked(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    command: &str,
    timeout: Option<u64>,
    still_policy: impl Fn() -> Result<()>,
    still_stop: Option<crate::computers::Check>,
) -> Result<Value> {
    let stored_stop = still_stop.clone();
    let check_stop = || {
        if let Some(check) = &still_stop {
            check()?;
        }
        Ok(())
    };
    let activity = (computer == HOST).then(|| activity::start(home, HOST, bot, "Terminal", None));
    let answer = terminal_checked_inner(
        home,
        owner,
        bot,
        room,
        computer,
        command,
        timeout,
        still_policy,
        check_stop,
        stored_stop,
    )
    .await;
    if let Some(row) = activity {
        row.complete(&answer)
    }
    answer
}

#[allow(clippy::too_many_arguments)]
async fn terminal_checked_inner(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    command: &str,
    timeout: Option<u64>,
    still_policy: impl Fn() -> Result<()>,
    still_stop: impl Fn() -> Result<()>,
    stored_stop_check: Option<crate::computers::Check>,
) -> Result<Value> {
    if command.trim().is_empty() {
        return Err(Error::new(4202, "command is empty"));
    }
    if !has(home, bot, computer, TERMINAL)? {
        return Err(not_granted(computer, "terminal"));
    }
    let seconds = timeout.unwrap_or(TERMINAL_DEFAULT).clamp(1, TERMINAL_MAX);
    if computer == VM {
        // Pause bots gives the user the bots' computer alone: no new commands.
        crate::computers::refuse_if_paused(home)?;
        let (cfg, env) = crate::computers::setup(home)?;
        crate::computers::ensure(home, &cfg, &env).await?;
        let sandbox = crate::computers::sandbox(home);
        let limit = seconds.to_string();
        // Its own session there, with its process group's id in a file, so a
        // stopped chat ends the command and what it started.
        let run = common::id();
        let line = vm_line(&run, command);
        let child = crate::computers::spawn_cua_checked(
            home,
            &cfg,
            &env,
            &["sb", "exec", &sandbox, "--timeout", &limit, "--", &line],
            || {
                crate::computers::refuse_if_paused(home)?;
                // Starting the computer can take a while: a grant taken away
                // meanwhile applies.
                if !has(home, bot, computer, TERMINAL)? {
                    return Err(not_granted(computer, "terminal"));
                }
                still_policy()
            },
            &still_stop,
        )
        .await?;
        struct Stop {
            cfg: Value,
            env: std::collections::BTreeMap<String, String>,
            sandbox: String,
            run: String,
            done: bool,
        }
        impl Drop for Stop {
            fn drop(&mut self) {
                if self.done {
                    return;
                }
                let (cfg, env, sandbox, run) = (
                    self.cfg.clone(),
                    self.env.clone(),
                    self.sandbox.clone(),
                    self.run.clone(),
                );
                if let Ok(handle) = tokio::runtime::Handle::try_current() {
                    handle.spawn(async move {
                        let kill = vm_stop_line(&run);
                        let _ = crate::computers::cua(
                            &cfg,
                            &env,
                            &["sb", "exec", &sandbox, "--timeout", "20", "--", &kill],
                            40,
                        )
                        .await;
                    });
                }
            }
        }
        let mut stop = Stop {
            cfg: cfg.clone(),
            env: env.clone(),
            sandbox: sandbox.clone(),
            run,
            done: false,
        };
        let out = crate::computers::wait_cua(child, seconds + 30).await;
        stop.done = finished(&out);
        let out = out?;
        let mut text = out.stdout;
        if !out.stderr.trim().is_empty() {
            if !text.is_empty() && !text.ends_with('\n') {
                text.push('\n');
            }
            text.push_str(&out.stderr);
        }
        return Ok(command_result(text, out.code, out.code == 124, seconds));
    }
    let Some(device) = device_id(computer) else {
        return Err(Error::new(
            4202,
            "This computer's terminal runs through bash itself.",
        ));
    };
    let answer = device_call_checked(
        home,
        owner,
        Some(bot),
        room,
        device,
        TERMINAL,
        json!({"command":command,"timeout":seconds}),
        Duration::from_secs(seconds + 30),
        None,
        false,
        Some(|| {
            if !has(home, bot, computer, TERMINAL)? {
                return Err(not_granted(computer, "terminal"));
            }
            still_policy()
        }),
        Some(&still_stop),
        stored_stop_check,
    )
    .await?;
    let code = answer["exit_code"].as_i64().unwrap_or(-1) as i32;
    Ok(command_result(
        answer["output"].as_str().unwrap_or("").to_owned(),
        code,
        answer["timed_out"] == true,
        seconds,
    ))
}
/// Whether a command on the bots' computer ended on its own. Cua's time limit
/// (exit 124) doesn't end it: the command runs in a session of its own, so
/// the stop line must still end its group.
fn finished(out: &Result<crate::computers::Output>) -> bool {
    out.as_ref().is_ok_and(|o| o.code != 124)
}
/// The shell line that runs `command` on the bots' computer in a session
/// of its own (`setsid -w` waits for it), leaving its process group's id in
/// /tmp/hexbot-run-<run> for a stop to end.
///
/// A stop and a start can't miss each other: the command writes its group's
/// id first and then looks for the stop's marker; a stop writes the marker
/// first and then reads the id (`vm_stop_line`).
fn vm_line(run: &str, command: &str) -> String {
    let quoted = format!("'{}'", command.replace('\'', "'\\''"));
    format!(
        "setsid -w sh -c 'echo $$ > /tmp/hexbot-run-{run}; if [ -e /tmp/hexbot-stop-{run} ]; then rm -f /tmp/hexbot-run-{run} /tmp/hexbot-stop-{run}; exit 130; fi; if command -v bash >/dev/null 2>&1; then bash -c \"$1\"; else sh -c \"$1\"; fi; code=$?; rm -f /tmp/hexbot-run-{run}; exit $code' _ {quoted}"
    )
}
/// What a stop runs on the bots' computer: its marker first, then the group.
fn vm_stop_line(run: &str) -> String {
    format!(
        "touch /tmp/hexbot-stop-{run}; if [ -e /tmp/hexbot-run-{run} ]; then kill -s KILL -- \"-$(cat /tmp/hexbot-run-{run})\" 2>/dev/null; rm -f /tmp/hexbot-run-{run}; fi"
    )
}
fn command_result(mut output: String, code: i32, timed_out: bool, seconds: u64) -> Value {
    if output.len() > OUTPUT_CAP {
        let mut start = output.len() - OUTPUT_CAP;
        while !output.is_char_boundary(start) {
            start += 1;
        }
        output = format!("[earlier output cut]\n{}", &output[start..]);
    }
    if timed_out {
        output.push_str(&format!(
            "\n[Stopped after {seconds} s. Run long jobs in the background and check on them.]"
        ));
    } else if code != 0 {
        output.push_str(&format!("\n[exit code {code}]"));
    }
    json!({"output":output,"exit_code":code,"timed_out":timed_out})
}
fn not_granted(computer: &str, what: &str) -> Error {
    let where_ = if what == DESKTOP {
        "Settings, Devices (the computer) and Settings, Plugins (Computer Use)"
    } else {
        "Settings, Devices"
    };
    Error::new(
        4302,
        format!(
            "You can't use the {what} of {computer}. Your Computers list says what you may use; the user changes it in {where_}."
        ),
    )
}

// ---------------------------------------------------------------- desktops

// The daemon and paired app both use the private, stdio-only Mac helper.
// Respect an explicitly configured desktop provider.
const MAC_DESKTOP: &str = "hexbot:mac";
pub(crate) const MAC_HELPER: &str = "Hexbot Computer Use.app/Contents/MacOS/Hexbot Computer Use";

fn mac_program() -> Result<PathBuf> {
    // Installed daemons run their own version's helper, even during an update.
    let daemon = std::env::current_exe()?;
    let directory = if daemon.file_name().is_some_and(|name| name == "hexbot-core") {
        daemon.parent().ok_or_else(host_not_set_up)?
    } else {
        // Cargo builds both debug and release executables as `hexbot`.
        Path::new(env!("OUT_DIR"))
    };
    Ok(directory.join(MAC_HELPER))
}

pub(crate) async fn mac_permission_note(program: &Path) -> Option<String> {
    let check = async {
        let mut command = tokio::process::Command::new(program);
        crate::credentials::desktop_environment(&mut command);
        let output = command
            .arg("--permissions")
            .kill_on_drop(true)
            .output()
            .await
            .ok()?;
        output
            .status
            .success()
            .then(|| String::from_utf8_lossy(&output.stdout).trim().to_owned())
    };
    match tokio::time::timeout(Duration::from_secs(5), check).await {
        Ok(Some(note)) if note == "ready" => None,
        Ok(Some(note)) if !note.is_empty() => Some(note),
        _ => Some("Could not check Hexbot Computer Use permissions on this Mac.".into()),
    }
}

pub(crate) fn mac_desktop(cfg: &Value) -> bool {
    cfg!(target_os = "macos")
        && cfg["computer_use"]["command"]
            .as_str()
            .is_none_or(str::is_empty)
}

/// This computer's Cua target: the direct connection `cua host setup
/// --direct` serves on loopback. Looked up at most every 30 s.
type HostFound = Option<(Instant, Option<String>)>;
static HOST_TARGET: OnceLock<Mutex<HostFound>> = OnceLock::new();
async fn host_target(home: &Path) -> Result<String> {
    if cfg!(target_os = "macos") && mac_desktop(&common::read_config_cached(home)?) {
        return Ok(MAC_DESKTOP.to_owned());
    }
    let cache = HOST_TARGET.get_or_init(Default::default);
    if let Some((at, found)) = cache.lock().unwrap_or_else(|e| e.into_inner()).clone()
        && at.elapsed() < Duration::from_secs(30)
    {
        return found.ok_or_else(host_not_set_up);
    }
    let (cfg, env) = crate::computers::setup(home)?;
    let out = crate::computers::cua(&cfg, &env, &["sb", "ls", "--json"], 30).await?;
    let found = serde_json::from_str::<Value>(out.stdout.trim())
        .ok()
        .and_then(|list| {
            list.as_array()?
                .iter()
                .find(|s| {
                    s["location"] == "direct"
                        && s["id"].as_str().is_some_and(local_direct)
                        && s["state"] == "running"
                })
                .and_then(|s| s["id"].as_str().map(str::to_owned))
        });
    *cache.lock().unwrap_or_else(|e| e.into_inner()) = Some((Instant::now(), found.clone()));
    found.ok_or_else(host_not_set_up)
}
fn local_direct(id: &str) -> bool {
    ["direct:127.0.0.1:", "direct:localhost:", "direct:[::1]:"]
        .iter()
        .any(|prefix| id.starts_with(prefix))
}
fn host_not_set_up() -> Error {
    Error::new(
        4302,
        "This computer's desktop is not set up for bots yet. The user sets it up in Settings, Devices.",
    )
}
/// Macs have built-in desktop tools. Other hosts use Cua on loopback.
pub async fn setup_host_desktop(home: &Path) -> Result<Value> {
    if host_target(home).await.is_ok() {
        return Ok(json!({"ok":true}));
    }
    let (cfg, env) = crate::computers::setup(home)?;
    let out = crate::computers::cua(
        &cfg,
        &env,
        &[
            "host",
            "setup",
            "--direct",
            "127.0.0.1:3211",
            "--no-provide-spaces",
            "--json",
        ],
        300,
    )
    .await?;
    if out.code != 0 {
        return Err(crate::computers::failure(
            &out.stderr,
            "Cua could not set up this computer's desktop.",
        ));
    }
    // What was cached before setup is stale: look again.
    *HOST_TARGET
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner()) = None;
    host_target(home).await?;
    Ok(json!({"ok":true}))
}
/// Calls one Cua tool on a computer's desktop. `vm` is never asked here;
/// it has its own path with turns, the viewer and pause (`computers::act`).
#[allow(clippy::too_many_arguments)]
async fn desktop_call(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    tool: &str,
    params: Value,
) -> Result<Value> {
    desktop_send(home, owner, bot, room, computer, None, tool, params).await
}
fn changed_under() -> Error {
    Error::new(
        4302,
        "The screen changed before this ran. Take a screenshot and try again.",
    )
}
/// One Cua tool on this computer's desktop (its target found already, or
/// found now) or a user's computer's.
#[allow(clippy::too_many_arguments)]
async fn desktop_send(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    target: Option<&str>,
    tool: &str,
    params: Value,
) -> Result<Value> {
    desktop_send_checked(
        home, owner, bot, room, computer, target, tool, params, None, None, None, false, false,
    )
    .await
}
#[cfg(test)]
#[allow(clippy::too_many_arguments)]
async fn desktop_send_until(
    home: &Path,
    owner: &str,
    bot: &str,
    computer: &str,
    target: Option<&str>,
    tool: &str,
    params: Value,
    stop: Option<tokio::sync::watch::Receiver<bool>>,
    final_send: bool,
) -> Result<Value> {
    desktop_send_checked(
        home, owner, bot, None, computer, target, tool, params, stop, None, None, final_send, false,
    )
    .await
}
/// The final send of an action: `stop` carries a stopped chat to a user's
/// computer, `still_policy` revalidates approval mode, per-app permission and
/// grants under `dispatch_gate`, `still_stop` checks the published daemon Stop
/// state under `dispatch_critical`, `final_send` requires this computer's Cua
/// session to be the one already up when the action was last checked, and
/// `refuse_if_gate_waited` asks callers to re-resolve target windows if the
/// action had to wait on `dispatch_gate`.
#[allow(clippy::too_many_arguments)]
async fn desktop_send_checked(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    target: Option<&str>,
    tool: &str,
    params: Value,
    stop: Option<tokio::sync::watch::Receiver<bool>>,
    still_policy: Option<crate::computers::Check>,
    still_stop: Option<crate::computers::Check>,
    final_send: bool,
    refuse_if_gate_waited: bool,
) -> Result<Value> {
    let check_stopped = || {
        if stop.as_ref().is_some_and(|stop| *stop.borrow()) {
            return Err(Error::new(5201, "The action was stopped."));
        }
        if let Some(check) = &still_stop {
            check()?;
        }
        Ok(())
    };
    let result = if computer == HOST {
        let target = match target {
            Some(target) => target.to_owned(),
            None => host_target(home).await?,
        };
        let server = if target == MAC_DESKTOP {
            json!({
                "command": mac_program()?,
                "args": ["--stdio"],
                "isolated_env": true,
                "client_name": "Hexbot",
            })
        } else {
            let (cfg, env) = crate::computers::setup(home)?;
            let program =
                crate::computers::command(&cfg, &env).ok_or_else(crate::computers::unavailable)?;
            json!({
                "command": program,
                // Only the tool groups desktop actions use: never Cua's shell,
                // files, clipboard or accessibility actions on a real computer.
                "args": ["mcp", "--sandbox", target, "--permissions", DESKTOP_PERMISSIONS],
                "isolated_env": true,
                "env": crate::computers::overrides(&cfg),
                "client_name": "Hexbot",
            })
        };
        // Once this computer's session is up and held: the chat wasn't
        // stopped, and its approval mode, app permission, switch and grant
        // are still valid under dispatch_gate.
        crate::connectors::mcp_call_config_checked_fresh(
            home,
            // One Mac helper owns the cursor panel, so the next bot can
            // exclude it from captures and window checks. Grants stay per bot.
            (target != MAC_DESKTOP).then_some(bot),
            "hexbot-this-computer",
            &server,
            tool,
            params,
            final_send,
            refuse_if_gate_waited,
            || {
                if let Some(check) = &still_policy {
                    check()?;
                } else {
                    allowed_here(home, bot, computer)?;
                }
                Ok(())
            },
            check_stopped,
        )
        .await?
    } else {
        let device = device_id(computer).ok_or_else(|| not_granted(computer, "desktop"))?;
        // Always recheck grants/policy under `dispatch_gate` for every paired
        // desktop request (including warm-up, window lookups, and follow-up
        // `capture_after` screenshots) so revoking a bot's desktop grant while
        // the call waits on `dispatch_gate` refuses before enqueue.
        let check_policy = Some(|| {
            if let Some(check) = &still_policy {
                check()?;
            } else {
                allowed_here(home, bot, computer)?;
            }
            Ok(())
        });
        let check_stop = if final_send || still_stop.is_some() {
            Some(|| {
                if let Some(check) = &still_stop {
                    check()?;
                }
                Ok(())
            })
        } else {
            None
        };
        device_call_checked(
            home,
            owner,
            Some(bot),
            room,
            device,
            DESKTOP,
            // A final action goes only through the Cua session already up there.
            json!({"tool":tool,"args":params,"final":final_send}),
            DESKTOP_WAIT,
            stop,
            refuse_if_gate_waited,
            check_policy,
            check_stop,
            still_stop.clone(),
        )
        .await?
    };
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
/// Window titles of a browser's script console (Chrome, Edge, Safari, Firefox).
const DEVTOOLS: [&str; 4] = [
    "devtools",
    "web inspector",
    "developer tools",
    "browser toolbox",
];
/// Apps that never take a bot's input on the user's computers: a terminal
/// would bypass the terminal's approvals, and Hexbot would approve itself.
pub fn blocked_app(app: &str) -> Option<&'static str> {
    let lower = app.to_lowercase();
    // "term" catches most emulators by name (Terminal, xterm, urxvt's
    // rxvt-term, WezTerm, Windows Terminal, xfce4-terminal…); the rest are
    // named. Shells and remote consoles count too.
    const TERMINALS: [&str; 42] = [
        "term",
        "rxvt",
        "foot",
        "warp",
        "ghostty",
        "kitty",
        "alacritty",
        "konsole",
        "console",
        "tilix",
        "tilda",
        "guake",
        "yakuake",
        "sakura",
        "terminator",
        "hyper",
        "tabby",
        "contour",
        "rio",
        "cool-retro",
        "putty",
        "mintty",
        "conemu",
        "cmder",
        "powershell",
        "pwsh",
        "cmd.exe",
        "command prompt",
        "wsl",
        "termius",
        "ssh",
        "tmux",
        "screen",
        "conhost",
        "command processor",
        "ptyxis",
        "blackbox",
        "black box",
        "xshell",
        "securecrt",
        // foot in client mode and Warp's preview build, by their own names.
        "footclient",
        "warppreview",
    ];
    // A process name as Cua may report it: "/bin/zsh", "-zsh" (a login
    // shell), "bash.exe" all mean the shell.
    let base = lower.trim().rsplit(['/', '\\']).next().unwrap_or("");
    let base = base
        .trim_start_matches('-')
        .trim_matches(['(', '[', ')', ']']);
    let base = base.strip_suffix(".exe").unwrap_or(base);
    let exact = [
        "st", "cmd", "bash", "zsh", "fish", "sh", "dash", "ksh", "tcsh", "csh", "nu", "xonsh",
        "elvish", "python", "python3", "node", "irb", "ubuntu", "debian", "idle", "idle3",
        // Interpreters and command runners, so "env python3 x.py" or
        // "nohup sh" isn't an app's name.
        "r", "julia", "ruby", "perl", "php", "lua", "env", "nohup", "nice", "timeout", "setsid",
        "exec", "sudo", "doas", "xargs",
    ];
    if exact.contains(&base) {
        return Some(
            "Terminal apps never take a bot's input. Use bash with this computer instead.",
        );
    }
    if lower.contains("hexbot") {
        return Some("Hexbot itself never takes a bot's input.");
    }
    if editor(&lower) || editor(base) {
        return Some(
            "Editors and IDEs never take a bot's input: their own buttons can run code past the terminal's approvals. Edit files with bash instead.",
        );
    }
    // Apps with a terminal of their own, and terminals whose names say
    // nothing ("Wave", "Prompt 3"): whole words, so Wavebox isn't one.
    let named: Vec<&str> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    if lower.contains("docker desktop") || named.contains(&"wave") || lower.contains("prompt 3") {
        return Some(
            "Apps with a terminal of their own never take a bot's input: it runs commands past the terminal's approvals. Use bash with this computer instead.",
        );
    }
    // Coding agents run commands on that computer themselves.
    const AGENTS: [&str; 10] = [
        "claude",
        "codex",
        "t3 code",
        "antigravity",
        "kiro",
        "trae",
        "void",
        "goose",
        "opencode",
        "conductor",
    ];
    let words: Vec<&str> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    if AGENTS.iter().any(|a| {
        if a.len() <= 4 {
            words.contains(a)
        } else {
            lower.contains(a)
        }
    }) {
        return Some(
            "Coding agents never take a bot's input: they run commands past the terminal's approvals. Use bash with this computer instead.",
        );
    }
    if DEVTOOLS.iter().any(|d| lower.contains(d)) {
        return Some(
            "A browser's developer tools never take a bot's input: their console runs code in any page, Hexbot's included.",
        );
    }
    // Apps whose job is running scripts or typed commands, and Windows' Run box.
    const SCRIPTS: [&str; 27] = [
        "script editor",
        "automator",
        "shortcuts",
        "applescript",
        "alfred",
        "krunner",
        "powertoys",
        "powerlauncher",
        "raycast",
        "spotlight",
        "searchhost",
        "searchapp",
        "startmenuexperiencehost",
        "windows search",
        "task manager",
        "taskmgr",
        "task scheduler",
        "taskschd",
        "management console",
        "notepad++",
        "power automate",
        "pad.designer",
        "keyboard maestro",
        "osascript",
        "wscript",
        "cscript",
        "mshta",
    ];
    // Launchers that run what is typed in them ("> cmd"), the short ones
    // as whole words so "Albertsons" or "Wordle" aren't.
    const LAUNCHERS: [&str; 4] = ["flow launcher", "ulauncher", "xfce4-appfinder", "appfinder"];
    const SHORT_LAUNCHERS: [&str; 5] = ["wox", "albert", "rofi", "wofi", "dmenu"];
    let words: Vec<&str> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    if matches!(lower.trim(), "run" | "search" | "start")
        || matches!(base, "run" | "search" | "start" | "mmc")
        || SCRIPTS.iter().any(|s| lower.contains(s))
        || LAUNCHERS.iter().any(|s| lower.contains(s))
        || SHORT_LAUNCHERS.iter().any(|s| words.contains(s))
        || base.starts_with("dmenu")
    {
        return Some(
            "Script, automation and launcher apps never take a bot's input: they run commands past the terminal's approvals. Use bash with this computer instead.",
        );
    }
    // Remote desktops reach another computer's terminals and Hexbot itself.
    const REMOTE: [&str; 14] = [
        "teamviewer",
        "anydesk",
        "parsec",
        "rustdesk",
        "remote desktop",
        "mstsc",
        "jump desktop",
        "iphone mirroring",
        "windows app",
        "chrome remote",
        "remmina",
        "nomachine",
        "splashtop",
        "royal ts",
    ];
    if lower.contains("vnc") || REMOTE.iter().any(|r| lower.contains(r)) {
        return Some(
            "Remote desktop apps never take a bot's input: they reach another computer past its approvals.",
        );
    }
    // Short names match whole words only, so "Priority Matrix", "Screenshot"
    // or Spanish macOS's "Calendario" isn't a terminal; the rest anywhere.
    const WHOLE: [&str; 7] = ["rio", "foot", "warp", "hyper", "screen", "kitty", "tilda"];
    let words: Vec<&str> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    if TERMINALS.iter().any(|t| {
        if WHOLE.contains(t) {
            words.contains(t)
        } else {
            lower.contains(t)
        }
    }) {
        return Some(
            "Terminal apps never take a bot's input. Use bash with this computer instead.",
        );
    }
    None
}
/// Editors and IDEs: their terminals, run buttons and tasks start commands
/// past the terminal's approvals, so they take no input at all.
fn editor(lower: &str) -> bool {
    const EDITORS: [&str; 35] = [
        "code",
        "codium",
        "emacs",
        "vim",
        "macvim",
        "gvim",
        "neovim",
        "eclipse",
        "rstudio",
        "positron",
        "kate",
        "visual studio",
        "visualstudio",
        "vscode",
        "spyder",
        "thonny",
        "jupyter",
        "vs code",
        "cursor",
        "windsurf",
        "zed",
        "xcode",
        "intellij",
        "pycharm",
        "webstorm",
        "goland",
        "rider",
        "clion",
        "rubymine",
        "phpstorm",
        "datagrip",
        "android studio",
        "fleet",
        "nova",
        "sublime",
    ];
    EDITORS.iter().any(|e| {
        lower == *e || lower.starts_with(&format!("{e} ")) || lower.contains(e) && e.len() > 4
    })
}
/// Words for an app whose card should say more about what it reaches.
fn app_warning(app: &str) -> Option<&'static str> {
    let lower = app.to_lowercase();
    // Short names match whole words only: "Edge", not "Knowledge".
    let words: Vec<&str> = lower.split(|c: char| !c.is_alphanumeric()).collect();
    if [
        "safari", "chrome", "firefox", "edge", "msedge", "arc", "brave", "opera", "vivaldi",
    ]
    .iter()
    .any(|b| {
        if b.len() <= 4 {
            words.contains(b)
        } else {
            lower.contains(b)
        }
    }) {
        Some(
            "A browser is signed in to your accounts; the bot can read and act on anything open there, Hexbot and Hex Connect included if you're signed in to them in this browser.",
        )
    } else if [
        "microsoft word",
        "microsoft excel",
        "microsoft powerpoint",
        "microsoft outlook",
        "microsoft access",
        "libreoffice",
    ]
    .iter()
    .any(|o| lower.contains(o))
        // Windows process names: EXCEL.EXE, WINWORD.EXE, olk.exe, soffice.
        || [
            "excel", "winword", "powerpnt", "outlook", "olk", "msaccess", "soffice",
        ]
        .iter()
        .any(|o| words.contains(o))
    {
        Some(
            "Office apps run macros, which can run commands on your computer past the terminal's approvals.",
        )
    } else if lower.contains("regedit") || lower.contains("registry editor") {
        Some("Registry Editor can change how Windows and its programs start and run.")
    } else if lower.contains("explorer") {
        Some(
            "File Explorer can move, rename and delete your files, open or run any program or script on it, and run commands typed in its address bar.",
        )
    } else if ["finder", "files", "nautilus", "dolphin"]
        .iter()
        .any(|b| lower.contains(b))
        // The Dock and Launchpad open any app or file dropped on them, whole
        // words so a "Dockside" app isn't one.
        || ["dock", "launchpad"].iter().any(|b| words.contains(b))
    {
        Some(
            "A file manager can move, rename and delete your files, and open or run any program or script on it.",
        )
    } else if ["system settings", "system preferences", "settings"]
        .iter()
        .any(|b| lower.contains(b))
    {
        Some("System settings can change how your computer works and who can use it.")
    } else {
        None
    }
}
/// A key combination the system takes before the focused app does: the
/// Windows or Super key, and the launchers that open a terminal or search.
/// `mac` says the computer runs macOS; anywhere else, or when it isn't
/// known, Cmd is the same key as Windows or Super (Cua has one logo key).
fn system_shortcut(keys: &str, mac: bool) -> bool {
    // One name per key: "Super_L", "winleft" and "RWin" are all "win".
    let parts: Vec<String> = keys.split('+').map(key_name).collect();
    let has = |k: &str| parts.iter().any(|p| p == k);
    has("win")
        || !mac && has("cmd")
        // Terminal, run boxes and launchers (Alt+F2, Xfce's Alt+F3, KRunner,
        // Alfred, Raycast, PowerToys Run), Spotlight, the Start menu, Task
        // Manager.
        || has("ctrl") && has("alt") && has("t")
        || has("alt") && (has("f2") || has("f3") || has("space"))
        || has("cmd") && has("space")
        || has("ctrl") && has("esc")
}
/// The OS a computer runs, when known: this computer's own, or what one of
/// the user's computers reported when it last offered itself.
fn computer_os(home: &Path, computer: &str) -> Option<String> {
    if computer == HOST {
        Some(host_os().to_owned())
    } else {
        saved_os(home, computer)
    }
}
/// The keys that open a browser's developer tools: F12, Ctrl+Shift+I/J/C/K,
/// Cmd+Option+I/J/C/K (K is Firefox's Web Console).
fn devtools_shortcut(keys: &str) -> bool {
    let parts: Vec<String> = keys.split('+').map(key_name).collect();
    let has = |k: &str| parts.iter().any(|p| p == k);
    let letter = has("i") || has("j") || has("c") || has("k");
    has("f12") || has("ctrl") && has("shift") && letter || has("cmd") && has("alt") && letter
}
/// A key's one name, whatever side or spelling: "Super_L" and "winleft" are
/// "win", "Control_R" is "ctrl", "Option" is "alt".
fn key_name(key: &str) -> String {
    let key = key.trim().to_lowercase().replace(['_', '-', ' '], "");
    let key = key
        .strip_suffix("left")
        .or_else(|| key.strip_suffix("right"))
        .filter(|base| !base.is_empty())
        .unwrap_or(&key);
    let key = match key {
        "superl" | "superr" | "metal" | "metar" | "hyperl" | "hyperr" | "controll" | "controlr"
        | "altl" | "altr" | "shiftl" | "shiftr" | "cmdl" | "cmdr" => &key[..key.len() - 1],
        _ => key,
    };
    match key {
        // Hyper shares Super's modifier on Linux: the same logo key.
        "lwin" | "rwin" | "windows" | "super" | "meta" | "hyper" | "os" => "win",
        "control" | "ctl" | "lctrl" | "rctrl" => "ctrl",
        "command" | "lcmd" | "rcmd" => "cmd",
        "option" | "opt" | "lalt" | "ralt" => "alt",
        "escape" => "esc",
        other => other,
    }
    .to_owned()
}
/// Actions that only look: they reach no app.
fn looks_only(action: &str) -> bool {
    matches!(action, "screenshot" | "windows" | "wait" | "move")
}
/// The apps an action reaches, by what it actually does: the app it
/// launches, the window under each point of a click, scroll or drag, and the
/// focused window for unscoped typing and keys, or the selected Mac window. An action
/// whose app can't be told is refused, never approved under another name.
#[allow(clippy::too_many_arguments)]
async fn target_apps(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    action: &str,
    args: &Value,
) -> Result<Vec<String>> {
    // Read exactly as `computers::translate` reads what it sends (two whole
    // numbers), so the point checked is the point pressed.
    let point = |key: &str| {
        args[key]
            .as_array()
            .filter(|p| p.len() == 2)
            .and_then(|p| Some((p[0].as_i64()? as f64, p[1].as_i64()? as f64)))
    };
    match action {
        "launch" => {
            let app = common::required(args, "app")?.trim().to_owned();
            // An app id or path (com.microsoft.VSCode, code.desktop, an .exe)
            // would slip past the names the checks know: the app's name only.
            let lower = app.to_lowercase();
            let id_like = app.contains(['/', '\\'])
                || [".desktop", ".app", ".exe"]
                    .iter()
                    .any(|e| lower.ends_with(e))
                || app.matches('.').count() >= 2 && !app.contains(' ');
            if id_like {
                return Err(Error::new(
                    4202,
                    "Launch an app by its name as the screen shows it (such as Notes), not an app id or path.",
                ));
            }
            // A command line, not an app's name: quotes, shell characters, a
            // control character (a line break could end the name) or an
            // option word. Parentheses only as a trailing qualifier, as
            // Windows names apps ("Outlook (new)"), never "(sh x.sh)".
            let qualifier = match (app.find('('), app.rfind(')')) {
                (None, None) => true,
                (Some(open), Some(close)) => {
                    open > 0
                        && app[..open].ends_with(' ')
                        && close == app.len() - 1
                        && app.matches('(').count() == 1
                        && app.matches(')').count() == 1
                }
                _ => false,
            };
            if !qualifier
                || app.contains([
                    '\'', '"', '`', '$', '|', ';', '&', '<', '>', '{', '}', '[', ']', ',',
                ])
                || app.chars().any(char::is_control)
                || app.split_whitespace().any(|word| word.starts_with('-'))
            {
                return Err(Error::new(
                    4202,
                    "Launch an app by its name as the screen shows it (such as Notes), not a command line.",
                ));
            }
            // A trailing qualifier's words are checked too: "Notes (bash)".
            if let Some(reason) = app
                .find('(')
                .map(|open| app[open..].trim_matches(['(', ')']).trim())
                .and_then(|inside| {
                    blocked_app(inside)
                        .or_else(|| inside.split_whitespace().next().and_then(blocked_app))
                })
            {
                return Err(Error::new(4302, reason));
            }
            // The first word too, so "bash something" is a shell.
            if let Some(reason) = app
                .split_whitespace()
                .next()
                .filter(|first| *first != app)
                .and_then(blocked_app)
            {
                return Err(Error::new(4302, reason));
            }
            // An app's name of several words starts with a capital ("Microsoft
            // Teams", "LibreOffice Calc"); one starting with a lowercase word
            // reads as a command and its arguments ("flock x touch y",
            // "dbus-launch sh"), whatever the program, so it isn't launched.
            // That helps where program names are case-sensitive (Linux);
            // Windows ignores case, so the comma refused above closes its
            // runner without quotes (rundll32's "file.dll,Entry").
            if app.split_whitespace().nth(1).is_some()
                && app
                    .split_whitespace()
                    .next()
                    .is_some_and(|first| first.chars().all(|c| !c.is_uppercase()))
            {
                return Err(Error::new(
                    4202,
                    "Launch an app by its name as the screen shows it (such as Notes), not a command line.",
                ));
            }
            // A one-dot id (Microsoft.VisualStudioCode) is checked by its
            // last part too, so a blocked app can't hide behind its vendor.
            if !app.contains(' ')
                && let Some(reason) = app
                    .rsplit_once('.')
                    .map(|(_, last)| last)
                    .filter(|last| last.len() > 1)
                    .and_then(blocked_app)
            {
                return Err(Error::new(4302, reason));
            }
            return Ok(vec![app]);
        }
        // The app that opens a file or link can't be known in advance.
        "open" => {
            return Err(Error::new(
                4302,
                "open is refused on the user's computers: the app that opens it can't be checked. Launch the app, then use it.",
            ));
        }
        // A browser's developer tools: a docked console can't be told from
        // its page, so the keys that open one are refused.
        "key" if devtools_shortcut(args["keys"].as_str().unwrap_or("")) => {
            return Err(Error::new(
                4302,
                "Developer tools shortcuts are refused on the user's computers.",
            ));
        }
        // System-wide shortcuts reach the system, not the app in front.
        "key"
            if system_shortcut(
                args["keys"].as_str().unwrap_or(""),
                computer_os(home, computer).as_deref() == Some("macOS"),
            ) =>
        {
            return Err(Error::new(
                4302,
                "System-wide shortcuts (the Windows or Super key, which Cmd is outside macOS, Ctrl+Alt+T, Cmd+Space) reach the system, not the app in front, so bots can't press them here. Launch the app instead.",
            ));
        }
        // One check covers a whole typed string: a line break inside it could
        // land in a window that took focus while it was typed.
        "type"
            if args["text"]
                .as_str()
                .is_some_and(|t| t.contains(['\n', '\r'])) =>
        {
            return Err(Error::new(
                4202,
                "Typed text can't include line breaks here: type the text, then press Return with a key action.",
            ));
        }
        "type" | "key"
            if args["window_id"].is_null()
                && args.get("coordinate").is_some_and(|c| !c.is_null()) =>
        {
            return Err(Error::new(
                4202,
                "Typing and keys go to the focused window, not to a point. Click the field first, then type without a coordinate.",
            ));
        }
        _ => {}
    }
    let target = if !args["window_id"].is_null() || !args["display_id"].is_null() {
        Some(target_shot(home, computer, bot, args)?)
    } else {
        if matches!(action, "type" | "key")
            && matches!(last_shot(home, computer), Some(Shot::Target { bot: actor, info })
                if actor == bot && !info["window_id"].is_null())
        {
            return Err(Error::new(
                4302,
                "Repeat the window ID for background typing. Take a display screenshot before using the focused window.",
            ));
        }
        None
    };
    let points = match action {
        "type" | "key" | "raise_window" => vec![None],
        // The start is `from_coordinate` only when `coordinate` is absent, as
        // `translate` decides; a malformed `coordinate` is refused, never
        // swapped for another point.
        "drag" => vec![
            Some(
                if args.get("coordinate").is_some_and(|c| !c.is_null()) {
                    point("coordinate")
                } else {
                    point("from_coordinate")
                }
                .ok_or_else(|| Error::new(4202, "drag needs coordinate as [x, y]"))?,
            ),
            Some(point("to_coordinate").ok_or_else(|| Error::new(4202, "drag needs to_coordinate"))?),
        ],
        _ => vec![Some(point("coordinate").ok_or_else(|| {
            Error::new(
                4202,
                format!("{action} needs a coordinate on the user's computers, so the app it reaches can be checked."),
            )
        })?)],
    };
    // For a display, approve only the stack the helper saw at capture.
    // A different app may briefly cover the point during this lookup.
    let (tool, params) = if let Some(shot) = &target
        && !shot["display_id"].is_null()
    {
        let (_, tool, mut params) = crate::computers::translate(args)?;
        params["action"] = json!("check");
        params["expected"] = shot.clone();
        (tool, params)
    } else {
        ("computer_window_list", json!({}))
    };
    let list = desktop_call(home, owner, bot, room, computer, tool, params).await?;
    let list = list["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["text"].as_str())
        .filter_map(|t| serde_json::from_str::<Value>(t).ok())
        .find(|v| v["windows"].is_array())
        .ok_or_else(changed_under)?;
    let windows = list["windows"].as_array().ok_or_else(changed_under)?;
    let (ox, oy, scale) = if let Some(shot) = target {
        if !shot["window_id"].is_null() {
            // Accessibility acts on the selected window alone, even when
            // another app covers it. The helper checks the same identity.
            let app = windows
                .iter()
                .find(|w| w["window_id"] == shot["window_id"])
                .filter(|w| {
                    ["pid", "app", "title", "size", "position"]
                        .iter()
                        .all(|k| w[*k] == shot[*k])
                })
                .and_then(window_app)
                .ok_or_else(changed_under)?;
            return Ok(vec![app]);
        }
        display_transform(&list, &shot)?
    } else if points.iter().any(Option::is_some) {
        (
            0.,
            0.,
            screen_scale(home, owner, bot, room, computer).await?,
        )
    } else {
        (0., 0., 1.)
    };
    let mut apps = vec![];
    for at in points {
        let here = apps_at(windows, at.map(|(x, y)| (ox + x * scale, oy + y * scale)));
        if here.is_empty() {
            return Err(Error::new(
                4302,
                "Can't tell which app this reaches. Take a screenshot and act on a window you can see.",
            ));
        }
        for app in here {
            if !apps.contains(&app) {
                apps.push(app);
            }
        }
    }
    Ok(apps)
}
// A window showing Hexbot, such as its web app in a browser, counts as
// Hexbot, which never takes a bot's input: a bot can't answer its own cards.
fn window_app(w: &Value) -> Option<String> {
    let name = w["app"].as_str().filter(|a| !a.is_empty())?;
    let title = w["title"].as_str().unwrap_or("").to_lowercase();
    Some(
        // Hex Connect's pages (signing an app in, approving a daemon)
        // reach the owner's daemons too.
        if (title.contains("hexbot") || title.contains("hex connect"))
            && !name.to_lowercase().contains("hexbot")
        {
            format!("Hexbot in {name}")
        } else if DEVTOOLS
            .iter()
            .any(|d| title.starts_with(d) || title.contains(d))
        {
            // A browser's script console runs code in whatever page it
            // inspects, Hexbot's included, whatever its title says.
            format!("DevTools in {name}")
        } else {
            name.to_owned()
        },
    )
}
/// The apps a point can reach: every app with a window under it, since Cua
/// doesn't say which is in front. Without a point, the focused window's app.
/// Empty when nothing listed is there, which the caller refuses.
fn apps_at(windows: &[Value], point: Option<(f64, f64)>) -> Vec<String> {
    let mut found: Vec<String> = vec![];
    let mut add = |name: Option<String>| {
        if let Some(name) = name
            && !found.contains(&name)
        {
            found.push(name);
        }
    };
    match point {
        Some((x, y)) => {
            for w in windows.iter().filter(|w| w["state"] != "minimized") {
                // A window that can't be placed may be over the point.
                let here = match (
                    w["position"][0].as_f64(),
                    w["position"][1].as_f64(),
                    w["size"][0].as_f64(),
                    w["size"][1].as_f64(),
                ) {
                    (Some(px), Some(py), Some(sw), Some(sh)) => {
                        x >= px && x < px + sw && y >= py && y < py + sh
                    }
                    _ => true,
                };
                if here {
                    // One that can't be named makes the whole point unknown.
                    let Some(name) = window_app(w) else {
                        return vec![];
                    };
                    add(Some(name));
                }
            }
        }
        // Every window marked focused (Cua may mark one per app): each must
        // pass, and one that can't be named makes the target unknown.
        None => {
            for w in windows.iter().filter(|w| w["focused"] == true) {
                let Some(name) = window_app(w) else {
                    return vec![];
                };
                add(Some(name));
            }
        }
    }
    found
}
/// Screenshot pixels to screen points, from the last screenshot's size. With
/// no screenshot or no screen size the scale is unknown, and the action is
/// refused rather than checked at a point it may not land on.
async fn screen_scale(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
) -> Result<f64> {
    let unknown = || {
        Error::new(
            4302,
            "Take a screenshot of that computer first, so where this lands can be checked.",
        )
    };
    let Some(Shot::Screen(width, then)) = last_shot(home, computer) else {
        return Err(unknown());
    };
    // The screen the bot saw must be the screen now: a display that changed
    // since then makes the screenshot's coordinates mean something else.
    // Cua maps screenshot pixels to points by the screen's size in points
    // (its screenshots are scaled to 1200 px), so density alone doesn't.
    let now = screen_points(home, owner, bot, room, computer)
        .await
        .ok_or_else(unknown)?;
    if (now.0 - then.0).abs() > 0.5 || (now.1 - then.1).abs() > 0.5 {
        return Err(Error::new(
            4302,
            "That computer's screen changed since your last screenshot. Take a screenshot first.",
        ));
    }
    if width > 0. {
        Ok(then.0 / width)
    } else {
        Err(unknown())
    }
}
/// The screen's width and height in points, as Cua reports them (height 0
/// when it doesn't say).
async fn screen_points(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
) -> Option<(f64, f64)> {
    let size = desktop_call(
        home,
        owner,
        bot,
        room,
        computer,
        "computer_get_screen_size",
        json!({}),
    )
    .await
    .ok()?;
    size["content"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|c| c["text"].as_str())
        .filter_map(|t| serde_json::from_str::<Value>(t).ok())
        .find_map(|v| {
            let width = v["width"].as_f64().or_else(|| v["size"][0].as_f64())?;
            let height = v["height"]
                .as_f64()
                .or_else(|| v["size"][1].as_f64())
                .unwrap_or(0.);
            Some((width, height))
        })
}
/// The last screenshot's coordinate space on each computer. A window or
/// display selection belongs only to the bot that took the screenshot.
#[derive(Clone)]
enum Shot {
    Screen(f64, (f64, f64)),
    Target { bot: String, info: Value },
}
type Shots = Mutex<HashMap<(PathBuf, String), Shot>>;
static SHOTS: OnceLock<Shots> = OnceLock::new();

fn last_shot(home: &Path, computer: &str) -> Option<Shot> {
    SHOTS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(home.to_owned(), computer.to_owned()))
        .cloned()
}

fn target_shot(home: &Path, computer: &str, bot: &str, args: &Value) -> Result<Value> {
    if let Some(Shot::Target { bot: actor, info }) = last_shot(home, computer)
        && actor == bot
        && info["window_id"] == args["window_id"]
        && info["display_id"] == args["display_id"]
    {
        return Ok(info);
    }
    Err(Error::new(
        4302,
        "Take a screenshot of that window or display first and repeat its ID.",
    ))
}

/// Convert display screenshot pixels to global Mac points, including
/// displays to the left of or above the main display.
fn display_transform(list: &Value, shot: &Value) -> Result<(f64, f64, f64)> {
    if !list["displays"].as_array().is_some_and(|displays| {
        displays.iter().any(|d| {
            ["display_id", "position", "size", "main", "name"]
                .iter()
                .all(|key| d[*key] == shot[*key])
        })
    }) {
        return Err(changed_under());
    }
    let width = shot["size"][0]
        .as_f64()
        .filter(|w| *w > 0.)
        .ok_or_else(changed_under)?;
    Ok((
        shot["position"][0].as_f64().ok_or_else(changed_under)?,
        shot["position"][1].as_f64().ok_or_else(changed_under)?,
        width / width.min(1200.),
    ))
}
/// Apps allowed for one section until the daemon restarts: (home, bot, computer, app) by section.
type SessionApps = Mutex<HashMap<(PathBuf, String, String, String), HashSet<String>>>;
fn session_apps() -> &'static SessionApps {
    static APPS: OnceLock<SessionApps> = OnceLock::new();
    APPS.get_or_init(Default::default)
}
fn app_key(app: &str) -> String {
    app.trim().to_lowercase()
}
/// The apps a bot may always use on a computer.
pub fn always_apps(home: &Path, computer: &str, bot: &str) -> Result<Vec<String>> {
    Ok(configured(home)?
        .map(|c| names(&c["apps"][computer][bot]))
        .unwrap_or_default())
}
fn app_allowed(home: &Path, computer: &str, bot: &str, section: &str, app: &str) -> Result<bool> {
    let key = app_key(app);
    if always_apps(home, computer, bot)?
        .iter()
        .any(|a| app_key(a) == key)
    {
        return Ok(true);
    }
    Ok(session_apps()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(&(home.to_owned(), bot.to_owned(), computer.to_owned(), key))
        .is_some_and(|sections| sections.contains(section)))
}
pub fn allow_app(
    home: &Path,
    computer: &str,
    bot: &str,
    section: &str,
    app: &str,
    always: bool,
) -> Result<()> {
    if always {
        migrate(home)?;
        common::update_config(home, |config| {
            let list = &mut config["computers"]["apps"][computer][bot];
            let mut apps = names(list);
            if !apps.iter().any(|a| app_key(a) == app_key(app)) {
                apps.push(app.trim().to_owned());
            }
            apps.sort();
            *list = json!(apps);
            Ok(())
        })?;
    } else {
        session_apps()
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .entry((
                home.to_owned(),
                bot.to_owned(),
                computer.to_owned(),
                app_key(app),
            ))
            .or_default()
            .insert(section.to_owned());
    }
    Ok(())
}
pub fn remove_app(home: &Path, computer: &str, bot: &str, app: &str) -> Result<()> {
    if let Some(device) = device_id(computer) {
        cancel_pending(home, Some(device), Some(bot), Some(DESKTOP));
    }
    if configured(home)?.is_none() {
        return Ok(());
    }
    common::update_config(home, |config| {
        let list = &mut config["computers"]["apps"][computer][bot];
        let mut apps = names(list);
        apps.retain(|a| app_key(a) != app_key(app));
        *list = json!(apps);
        Ok(())
    })?;
    session_apps()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(h, b, c, a), _| !(h == home && b == bot && c == computer && *a == app_key(app)));
    Ok(())
}
/// What a desktop action on a user's computer needs before it runs: nothing,
/// or the user's yes for an app.
pub enum Needs {
    Nothing,
    App {
        app: String,
        command: String,
        reason: String,
    },
}
/// Where a desktop action lands, and whether it is refused outright: the
/// grant and this computer's switch first, then refused actions, then the
/// apps it reaches, none of which may be blocked. Empty apps: it only looks,
/// or it is on the bots' computer, which has no app checks.
#[allow(clippy::too_many_arguments)]
async fn resolve_desktop(
    home: &Path,
    owner: &str,
    bot: &str,
    room: Option<&str>,
    computer: &str,
    args: &Value,
) -> Result<Vec<String>> {
    allowed_here(home, bot, computer)?;
    if computer == VM {
        return Ok(vec![]);
    }
    let (action, ..) = crate::computers::translate(args)?;
    if action == "shell" {
        return Err(Error::new(
            4302,
            "shell is refused on the user's computers. Use bash with this computer instead.",
        ));
    }
    if looks_only(action) {
        return Ok(vec![]);
    }
    let apps = target_apps(home, owner, bot, room, computer, action, args).await?;
    for app in &apps {
        if let Some(why) = blocked_app(app) {
            return Err(Error::new(4302, format!("{app}: {why}")));
        }
    }
    Ok(apps)
}
/// Whether `bot` may still use `computer`'s desktop, as it is now: an
/// answer to a card waits on this before it is recorded.
pub fn may_use_desktop(home: &Path, bot: &str, computer: &str) -> Result<()> {
    allowed_here(home, bot, computer)
}
/// The grant and this computer's desktop switch, as they are now.
fn allowed_here(home: &Path, bot: &str, computer: &str) -> Result<()> {
    // This computer's screen first: with it unshared, no bot has it.
    if computer == HOST && !host_desktop_on(home)? {
        return Err(host_not_set_up());
    }
    if !has(home, bot, computer, DESKTOP)? {
        return Err(not_granted(computer, "desktop"));
    }
    Ok(())
}
/// The first app still waiting for the user's yes, as things are now; none
/// in Bypass (`off`). Reads only local state, so it can run right before an
/// action with nothing awaited in between.
fn waiting_app(
    home: &Path,
    bot: &str,
    section: &str,
    computer: &str,
    mode: &str,
    apps: &[String],
) -> Result<Option<String>> {
    allowed_here(home, bot, computer)?;
    if mode == "off" {
        return Ok(None);
    }
    for app in apps {
        if !app_allowed(home, computer, bot, section, app)? {
            return Ok(Some(app.clone()));
        }
    }
    Ok(None)
}
/// Checks a desktop action before it runs: the grant, a refused action or
/// app, and whether an app still needs the user's yes. Bypass (`off`) asks
/// for no app, but blocked apps stay blocked in every mode.
#[allow(clippy::too_many_arguments)]
pub async fn check_desktop(
    home: &Path,
    owner: &str,
    bot: &str,
    section: &str,
    computer: &str,
    mode: &str,
    args: &Value,
) -> Result<Needs> {
    // Its lookups take the computer's turn too, so they never sit between
    // another action's last check and its send.
    let lock = desktop_lock(home, computer);
    let _turn = tokio::time::timeout(Duration::from_secs(120), lock.lock())
        .await
        .map_err(|_| Error::new(4209, "Another bot kept that computer busy. Try again."))?;
    let room = crate::runtime::session_room_id(home, owner, section)?;
    let apps = resolve_desktop(home, owner, bot, room.as_deref(), computer, args).await?;
    let Some(app) = waiting_app(home, bot, section, computer, mode, &apps)? else {
        return Ok(Needs::Nothing);
    };
    let place = computer_label(home, owner, computer)?;
    let mut reason = format!(
        "The bot wants to use {app} on {place}. Allow it for now, in this conversation, or always."
    );
    if let Some(warning) = app_warning(&app) {
        reason = format!("{reason} {warning}");
    }
    Ok(Needs::App {
        command: format!("Use {app} on {place}"),
        app,
        reason,
    })
}
pub fn computer_label(home: &Path, owner: &str, computer: &str) -> Result<String> {
    Ok(if computer == VM {
        "the bots' computer".into()
    } else if computer == HOST {
        host_name()
    } else {
        device_id(computer)
            .map(|d| device_row(home, owner, d))
            .transpose()?
            .flatten()
            .unwrap_or_else(|| "that computer".into())
    })
}
/// One desktop action at a time on each computer, so a check and the
/// action it allowed can't be split by another bot's action.
fn desktop_lock(home: &Path, computer: &str) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    type Locks = Mutex<HashMap<(PathBuf, String), std::sync::Arc<tokio::sync::Mutex<()>>>>;
    static LOCKS: OnceLock<Locks> = OnceLock::new();
    LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .entry((home.to_owned(), computer.to_owned()))
        .or_default()
        .clone()
}
/// Runs a desktop action on this computer or a user's computer. It checks
/// the grant, the computer and every app the action reaches again right
/// before it runs, under the computer's lock: an answer to an earlier card
/// never carries an action to a window or a bot it no longer fits.
/// `mode` reads the section's approval mode; it is read once the lock is
/// held, so a mode changed while the action waited applies.
#[allow(clippy::too_many_arguments)]
pub async fn act(
    home: &Path,
    owner: &str,
    bot: &str,
    section: &str,
    computer: &str,
    mode: impl Fn() -> Result<String> + Send + Sync + 'static,
    args: &Value,
) -> Result<Value> {
    act_checked(home, owner, bot, section, computer, mode, args, None).await
}

/// A one-time read never installs a grant, even temporarily. Send exactly
/// the approved read with no input, follow-up capture or other app actions.
pub(crate) async fn read_screen_once(
    home: &Path,
    owner: &str,
    bot: &str,
    computer: &str,
    action: &str,
    still_stop: crate::computers::Check,
) -> Result<Value> {
    let tool = match action {
        "screenshot" => "computer_screenshot",
        "windows" => "computer_window_list",
        _ => return Err(not_granted(computer, DESKTOP)),
    };
    let lock = desktop_lock(home, computer);
    let _turn = tokio::time::timeout(Duration::from_secs(120), lock.lock())
        .await
        .map_err(|_| Error::new(4209, "Another bot kept that computer busy. Try again."))?;
    let policy: crate::computers::Check = {
        let (home, owner, bot, computer) = (
            home.to_owned(),
            owner.to_owned(),
            bot.to_owned(),
            computer.to_owned(),
        );
        std::sync::Arc::new(move || shared_screen(&home, &owner, &bot, &computer).map(drop))
    };
    let result = desktop_send_checked(
        home,
        owner,
        bot,
        None,
        computer,
        None,
        tool,
        json!({}),
        None,
        Some(policy),
        Some(still_stop),
        false,
        false,
    )
    .await?;
    crate::native_tools::save_capture(home, bot, result)
}

/// Runs a desktop action on `computer`, revalidating approval mode, per-app
/// permission and grants under `dispatch_gate` and checking `still_stop` (the
/// session's published Stop state) under `dispatch_critical` on the final send
/// so a queued action never retains a stale mode or dispatches after Stop.
#[allow(clippy::too_many_arguments)]
pub async fn act_checked(
    home: &Path,
    owner: &str,
    bot: &str,
    section: &str,
    computer: &str,
    mode: impl Fn() -> Result<String> + Send + Sync + 'static,
    args: &Value,
    still_stop: Option<crate::computers::Check>,
) -> Result<Value> {
    let mode = std::sync::Arc::new(mode);
    let room = crate::runtime::session_room_id(home, owner, section)?;
    let lock = desktop_lock(home, computer);
    // Owned, so the action sent below keeps the computer until it is done,
    // even when the chat is stopped while it runs.
    // The mode before waiting for the computer, to say why an action that was
    // fine then is refused now.
    let mode_before = mode()?;
    let turn = std::sync::Arc::new(
        tokio::time::timeout(Duration::from_secs(120), lock.lock_owned())
            .await
            .map_err(|_| Error::new(4209, "Another bot kept that computer busy. Try again."))?,
    );
    let (action, tool, mut params) = crate::computers::translate(args)?;
    let targeted = tool == "computer_target";
    // Find the desktop target first so nothing waits on it later.
    let target = if computer == HOST {
        Some(host_target(home).await?)
    } else {
        None
    };
    let mac = target.as_deref() == Some(MAC_DESKTOP)
        || device_id(computer)
            .and_then(|device| online(home, device))
            .is_some_and(|e| crate::apple::is_mac_os(&e.3));
    if targeted {
        if !mac {
            return Err(Error::new(
                4202,
                "Window and display targeting needs Hexbot Computer Use on a Mac.",
            ));
        }
        if action != "screenshot" {
            params["expected"] = target_shot(home, computer, bot, args)?;
        }
    }
    let show_cursor = !matches!(action, "windows" | "wait" | "screenshot" | "launch");
    if show_cursor && (mac || computer != HOST) {
        params["cursor"] = crate::catalog::cursor_face(home, bot);
    }
    // Cua's session on this computer or the user's starts here, before the
    // last check, so sending the action waits on nothing else.
    if computer != VM {
        desktop_send_checked(
            home,
            owner,
            bot,
            room.as_deref(),
            computer,
            target.as_deref(),
            "computer_get_screen_size",
            json!({}),
            None,
            None,
            still_stop.clone(),
            false,
            false,
        )
        .await?;
    }
    const MAX_DISPATCH_RETRIES: usize = 4;
    // A scroll moves the pointer over its point before it is checked.
    if action == "scroll"
        && !targeted
        && let Some(point) = args["coordinate"].as_array()
    {
        let mut attempt = 0;
        loop {
            if let Some(check) = &still_stop {
                check()?;
            }
            let apps = resolve_desktop(home, owner, bot, room.as_deref(), computer, args).await?;
            let refuse_if_waited = !apps.is_empty();
            let move_policy: crate::computers::Check = {
                let (home, bot, section, computer, mode) = (
                    home.to_owned(),
                    bot.to_owned(),
                    section.to_owned(),
                    computer.to_owned(),
                    mode.clone(),
                );
                std::sync::Arc::new(move || {
                    if waiting_app(&home, &bot, &section, &computer, &mode()?, &apps)?.is_some() {
                        return Err(changed_under());
                    }
                    Ok(())
                })
            };
            move_policy()?;
            match desktop_send_checked(
                home,
                owner,
                bot,
                room.as_deref(),
                computer,
                target.as_deref(),
                "computer_move_cursor",
                json!({"x":point.first(),"y":point.get(1)}),
                None,
                Some(move_policy),
                still_stop.clone(),
                false,
                refuse_if_waited,
            )
            .await
            {
                Ok(_) => break,
                Err(err) if crate::connectors::is_gate_waited(&err) => {
                    attempt += 1;
                    if attempt >= MAX_DISPATCH_RETRIES {
                        return Err(changed_under());
                    }
                }
                Err(err) => return Err(err),
            }
        }
    }
    // Where it lands now, then the mode, grant, switch and apps as they are
    // after that lookup; the same policy closure also runs under dispatch_gate
    // right before the action is sent, and if dispatch_gate was contended we
    // re-resolve the screen before sending so focus cannot have moved to a
    // different or blocked app while queued.
    let result = {
        let mut attempt = 0;
        loop {
            if let Some(check) = &still_stop {
                check()?;
            }
            let apps = resolve_desktop(home, owner, bot, room.as_deref(), computer, args).await?;
            let refuse_if_waited = !apps.is_empty();
            let final_policy: crate::computers::Check = {
                let (home, bot, section, computer, mode, mode_before) = (
                    home.to_owned(),
                    bot.to_owned(),
                    section.to_owned(),
                    computer.to_owned(),
                    mode.clone(),
                    mode_before.clone(),
                );
                std::sync::Arc::new(move || {
                    let mode_now = mode()?;
                    if let Some(app) =
                        waiting_app(&home, &bot, &section, &computer, &mode_now, &apps)?
                    {
                        if mode_now != mode_before {
                            return Err(Error::new(
                                4302,
                                format!(
                                    "The approval mode changed before this ran, and {app} hasn't been allowed in this one. Take a screenshot and try again."
                                ),
                            ));
                        }
                        return Err(Error::new(
                            4302,
                            format!(
                                "The screen changed before this ran: it now reaches {app}, which you haven't been allowed to use. Take a screenshot and try again."
                            ),
                        ));
                    }
                    Ok(())
                })
            };
            final_policy()?;
            if action == "wait" {
                tokio::time::sleep(Duration::from_secs_f64(
                    params["seconds"].as_f64().unwrap_or(1.),
                ))
                .await;
                return Ok(json!({"ok":true,"action":"wait"}));
            }
            // Sent from a task that holds the computer until the action is done: a
            // stopped chat can't let another bot's action in while this one lands.
            // A stopped chat drops this future: the guard tells the task, which
            // cancels the request on a user's computer and still holds the computer
            // until the request has settled.
            struct Stopped(Option<tokio::sync::watch::Sender<bool>>);
            impl Drop for Stopped {
                fn drop(&mut self) {
                    if let Some(sender) = self.0.take() {
                        let _ = sender.send(true);
                    }
                }
            }
            let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
            let mut stopped = Stopped(Some(stop_tx));
            let send_result = {
                let held = turn.clone();
                let (home2, owner2, bot2, room2, computer2, target2) = (
                    home.to_owned(),
                    owner.to_owned(),
                    bot.to_owned(),
                    room.clone(),
                    computer.to_owned(),
                    target.clone(),
                );
                let params2 = params.clone();
                let still_stop2 = still_stop.clone();
                tokio::spawn(async move {
                    let _held = held;
                    desktop_send_checked(
                        &home2,
                        &owner2,
                        &bot2,
                        room2.as_deref(),
                        &computer2,
                        target2.as_deref(),
                        tool,
                        params2,
                        Some(stop_rx),
                        Some(final_policy),
                        still_stop2,
                        true,
                        refuse_if_waited,
                    )
                    .await
                })
                .await
                .map_err(|_| Error::new(4211, "The computer action stopped unexpectedly."))?
            };
            // Finished (or retrying after contention): nothing to cancel.
            stopped.0 = None;
            match send_result {
                Ok(value) => break value,
                Err(err) if crate::connectors::is_gate_waited(&err) => {
                    attempt += 1;
                    if attempt >= MAX_DISPATCH_RETRIES {
                        return Err(changed_under());
                    }
                }
                Err(err) => return Err(err),
            }
        }
    };
    // On a Cua host the local app draws at its own system pointer. No
    // coordinates, window details or images go into the event log.
    if show_cursor
        && computer == HOST
        && !mac
        && let Some(events) = hubs().lock().unwrap_or_else(|e| e.into_inner()).get(home)
    {
        events.emit(
            owner,
            None,
            "hexbot.computers.cursor",
            json!({"bot":bot,"at":common::now()}),
        );
    }
    // Remembers the screenshot's width with the screen's width then; without
    // both, no scale is kept and the next pointed action asks for another.
    let look = |result: Value, points: Option<(f64, f64)>| {
        let mut shots = SHOTS
            .get_or_init(Default::default)
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let key = (home.to_owned(), computer.to_owned());
        match (png_size(&result), points) {
            (Some(_), _) if targeted && result["target"].is_object() => {
                shots.insert(
                    key,
                    Shot::Target {
                        bot: bot.to_owned(),
                        info: result["target"].clone(),
                    },
                );
            }
            (Some((width, _)), Some(points)) if !targeted => {
                shots.insert(key, Shot::Screen(width, points));
            }
            _ => {
                shots.remove(&key);
            }
        }
        drop(shots);
        crate::native_tools::save_capture(home, bot, result)
    };
    if action == "screenshot" {
        let points = if targeted {
            None
        } else {
            screen_points(home, owner, bot, room.as_deref(), computer).await
        };
        return look(result, points);
    }
    if args["capture_after"] == true {
        tokio::time::sleep(Duration::from_millis(500)).await;
        // A grant or switch taken away during that wait applies to the look,
        // and `desktop_send_checked` also rechecks `allowed_here` under
        // `dispatch_gate` and `still_stop` under `dispatch_critical`.
        allowed_here(home, bot, computer)?;
        let shot = desktop_send_checked(
            home,
            owner,
            bot,
            room.as_deref(),
            computer,
            target.as_deref(),
            if targeted { "computer_target" } else { "computer_screenshot" },
            if targeted { json!({"action":"screenshot", "window_id":args["window_id"], "display_id":args["display_id"]}) } else { json!({}) },
            None,
            None,
            still_stop.clone(),
            false,
            false,
        )
        .await?;
        let points = if targeted {
            None
        } else {
            screen_points(home, owner, bot, room.as_deref(), computer).await
        };
        let capture = look(shot, points)?;
        let mut content = result["content"].as_array().cloned().unwrap_or_default();
        content.extend(capture["content"].as_array().cloned().unwrap_or_default());
        return Ok(json!({"content":content,"screenshot_path":capture["screenshot_path"]}));
    }
    Ok(result)
}
fn png_size(result: &Value) -> Option<(f64, f64)> {
    use base64::Engine;
    let data = result["content"]
        .as_array()?
        .iter()
        .find(|c| c["type"] == "image")?["data"]
        .as_str()?;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.get(..64.min(data.len()) / 4 * 4)?)
        .ok()?;
    if bytes.len() < 24 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return None;
    }
    let width = u32::from_be_bytes(bytes[16..20].try_into().ok()?) as f64;
    let height = u32::from_be_bytes(bytes[20..24].try_into().ok()?) as f64;
    Some((width, height))
}

/// The default computer for a capability, as the frozen list orders them.
pub fn default_for(list: &Value, capability: &str) -> Option<String> {
    list.as_array()?
        .iter()
        .find(|c| c[capability] == true)
        .and_then(|c| c["id"].as_str().map(str::to_owned))
}

/// The computer named by a live step, or the tool's default from the same
/// frozen list. A target outside that list never supplies a display name.
pub(crate) fn step_computer<'a>(
    list: &'a Value,
    capability: &str,
    args: &Value,
) -> Option<&'a Value> {
    let requested = args["computer"]
        .as_str()
        .map(|id| {
            if capability == TERMINAL {
                id.trim()
            } else {
                id
            }
        })
        .filter(|id| !id.is_empty());
    list.as_array()?
        .iter()
        .find(|c| c[capability] == true && requested.is_none_or(|id| c["id"] == id))
}

// ------------------------------------------------------- what clients see

/// Every computer the user has or could have, with its bots.
pub async fn list(home: &Path, owner: &str) -> Result<Value> {
    let config = configured(home)?;
    let bots = bot_names(home)?;
    let bots_for = |computer: &str, capability: &str| -> Result<Vec<String>> {
        let mut out = vec![];
        for bot in &bots {
            if has(home, bot, computer, capability)? {
                out.push(bot.clone());
            }
        }
        Ok(out)
    };
    let apps = |computer: &str| {
        config
            .as_ref()
            .map(|c| c["apps"][computer].clone())
            .filter(Value::is_object)
            .unwrap_or_else(|| json!({}))
    };
    let (cfg, env) = crate::computers::setup(home)?;
    let cua = crate::computers::command(&cfg, &env).is_some();
    let host_tools = mac_desktop(&cfg) || cua;
    let local_desktop = cfg!(unix);
    let vm_on = vm_on(home)?;
    let mut out = vec![json!({
        "id": VM,
        "kind": "vm",
        "name": "The bots' computer",
        "os": "Linux",
        "online": cua && vm_on,
        "on": vm_on,
        "available": cua,
        "terminal": {"available": cua, "bots": bots_for(VM, TERMINAL)?},
        "desktop": {
            "available": cua && local_desktop,
            "bots": if local_desktop { bots_for(VM, DESKTOP)? } else { vec![] },
            "note": if !local_desktop { Some("Computer Use on the bots' computer and Vault fills are unavailable when Hexbot runs on Windows.") } else { None },
        },
        "apps": {},
        "mac_apps": null,
    })];
    let host_desktop = local_desktop && host_desktop_on(home)?;
    let host_screen = cfg!(target_os = "macos")
        || cfg!(target_os = "windows")
        || std::env::var_os("DISPLAY").is_some()
        || std::env::var_os("WAYLAND_DISPLAY").is_some();
    let mac_note = if host_desktop && mac_desktop(&cfg) {
        mac_permission_note(&mac_program()?).await
    } else {
        None
    };
    let host_ready = host_desktop && mac_note.is_none() && host_target(home).await.is_ok();
    out.push(json!({
        "id": HOST,
        "kind": "host",
        "access": crate::device_access::summary(home, HOST)?,
        "folders": config.as_ref().map(|c|c[HOST]["folders"].clone()).unwrap_or_default(),
        "can_share_folders":cfg!(unix),
        "name": host_name(),
        "default_terminal":config.as_ref().and_then(|c| c["defaults"]["host_terminal"].as_bool()),
        "os": host_os(),
        "online": true,
        "on": true,
        "available": true,
        "terminal": {"available": true, "assigned": config.as_ref().and_then(|c| c[HOST][TERMINAL].as_array()), "bots": bots_for(HOST, TERMINAL)?, "sandboxed": !cfg!(windows)},
        "desktop": {
            "available": local_desktop && host_screen && host_tools,
            "assigned": config.as_ref().and_then(|c| c[HOST][SCREEN].as_array()),
            "computer_use": config.as_ref().map(|c| names(&c[COMPUTER_USE])),
            "on": host_desktop,
            "ready": host_ready,
            "bots": if local_desktop { bots_for(HOST, DESKTOP)? } else { vec![] },
            "note": if !local_desktop { Some("Computer Use is unavailable when Hexbot runs on Windows.".to_owned()) }
                else if !host_screen { Some(format!("{} has no screen. Use the bots' computer for a desktop.", host_name())) }
                else if !host_tools { Some(format!("Install Cua on {} to share its desktop.", host_name())) }
                else { mac_note },
        },
        "apps": apps(HOST),
        // The Mac apps this computer shares with bots (apple.rs).
        "mac_apps": crate::apple::host_entry(home)?,
    }));
    let devices = {
        let conn = db::open(home)?;
        let mut stmt = conn.prepare(
            "SELECT id, COALESCE(name,'A computer') FROM devices WHERE owner_id=? AND revoked_at IS NULL AND platform<>'local' ORDER BY created_at",
        )?;
        stmt.query_map([owner], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
        })?
        .collect::<std::result::Result<Vec<_>, _>>()?
    };
    for (device, name) in devices {
        let computer = device_computer(&device);
        // A phone that shares its calendar is online but no computer.
        let available = offered_folders(home, &device);
        let has_folders = available.as_object().is_some_and(|m| !m.is_empty());
        let live = online(home, &device).filter(|(t, d, ..)| *t || *d || has_folders);
        // Granted: a bot working on it, or an app allowed there
        // (its saved OS alone doesn't keep it listed).
        let granted = config.as_ref().is_some_and(|c| {
            [TERMINAL, DESKTOP, SCREEN]
                .iter()
                .any(|cap| !names(&c[computer.as_str()][*cap]).is_empty())
                || c["apps"][computer.as_str()]
                    .as_object()
                    .is_some_and(|apps| apps.values().any(|v| !names(v).is_empty()))
        });
        let folders = config
            .as_ref()
            .map(|c| c[&computer]["folders"].clone())
            .unwrap_or_default();
        if live.is_none() && !granted && !folders.as_object().is_some_and(|m| !m.is_empty()) {
            continue;
        }
        let (terminal, desktop) = live
            .as_ref()
            .map(|(t, d, ..)| (*t, *d))
            .unwrap_or((false, false));
        out.push(json!({
            "id": computer,
            "kind": "device",
            "folders": folders, "offered_folders":available,
            "access": crate::device_access::summary(home,&computer)?,
            "name": name,
            "os": live.as_ref().map(|l| l.3.clone()).filter(|o| !o.is_empty())
                .or_else(|| saved_os(home, &computer)).unwrap_or_default(),
            "online": live.is_some(),
            "on": true,
            "available": live.is_some(),
            "terminal": {"available": terminal, "assigned": config.as_ref().and_then(|c| c[&computer][TERMINAL].as_array()), "bots": bots_for(&computer, TERMINAL)?},
            // Preserve explicit screen permissions while offline so they can be revoked.
            "desktop": {
                "available": desktop,
                "assigned": config.as_ref().and_then(|c| c[&computer][SCREEN].as_array()),
                "computer_use": config.as_ref().map(|c| names(&c[COMPUTER_USE])),
                "bots": if desktop { bots_for(&computer, DESKTOP)? } else { vec![] },
            },
            "apps": apps(&computer),
            // What its app shares with bots while it is online; a Mac
            // decides that itself, so other apps only show it.
            "mac_apps": live.as_ref().filter(|l| crate::apple::is_mac_os(&l.3)).map(|_| json!({
                "available": true,
                "on": shared(home, &device),
                "here": false,
            })),
        }));
    }
    let devices = crate::auth::devices(home, owner)?;
    let services = crate::device_access::list(home, &devices, &bots)?;
    Ok(json!({"computers": out, "devices":devices, "services":services}))
}

/// `hexbot.computers.*` methods that need no connection of their own.
pub async fn call(home: &Path, owner: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    Some(match method {
        "hexbot.computers.list" => list(home, owner).await,
        "hexbot.computers.revoke_transfer" => {
            crate::device_access::revoke_transfer(home, owner, p).await
        }
        "hexbot.computers.direct_lan" => crate::device_access::direct_lan(home, owner, p),
        #[cfg(unix)]
        "hexbot.computers.folder" => crate::runtime::folders::manage(home, owner, p).await,
        "hexbot.computers.activity" => activity::list(home, owner, p),
        "hexbot.computers.stop_request" => activity::stop(home, owner, p),
        "hexbot.computers.sharing" => crate::device_access::sharing(home, owner, p).await,
        "hexbot.computers.prefer" => crate::device_access::prefer(home, owner, p).await,
        "hexbot.computers.access" => crate::device_access::set_mode(home, owner, p).await,
        "hexbot.computers.grant_service" => crate::device_access::grant(home, owner, p).await,
        "hexbot.computers.grant" => {
            async {
                let computer = common::required(p, "computer")?;
                let capability = common::required(p, "capability")?;
                let bot = common::required(p, "bot")?;
                let delete_epoch = crate::computers::bot_delete_epoch(home, bot);
                common::bot_owner(home, owner, bot)?;
                let on = p["on"] != false;
                // A user's computer must be one of the owner's paired devices: a
                // mistyped id would give a tool for a computer nobody can see.
                let device = on.then(|| device_id(computer)).flatten();
                let check_device = || {
                    if let Some(device) = device
                        && device_row(home, owner, device)?.is_none()
                    {
                        return Err(Error::new(
                            4204,
                            format!(
                                "No paired computer is called {computer}. hexbot computers lists them."
                            ),
                        ));
                    }
                    Ok(())
                };
                check_device()?;
                {
                    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
                    if crate::computers::bot_delete_epoch(home, bot) != delete_epoch {
                        return Err(Error::new(4204, format!("Bot not found: {bot}")));
                    }
                    common::bot_owner(home, owner, bot)?;
                    check_device()?;
                    if let Some(device)=device && mobile_device(home,owner,device)?{return Err(Error::new(4302,"Phones and tablets cannot share a terminal or screen."));}
                    if on { crate::device_access::require_custom(home,bot,computer)?; }
                    grant(home, computer, capability, bot, on, p["enable_computer_use"] == true)?;
                }
                changed(home, owner);
                bots_changed(home, owner, bot);
                Ok(json!({"ok":true}))
            }
            .await
        }
        "hexbot.computers.set" => set_computer(home, owner, p).await,
        // Setup's choice for every bot made from now on, HexBot first.
        "hexbot.computers.defaults" => (|| {
            migrate(home)?;
            common::update_config(home, |config| {
                // This computer as an environment, and Computer Use, for
                // every bot made from now on.
                for key in ["host_terminal", COMPUTER_USE] {
                    if let Some(on) = p[key].as_bool() {
                        config["computers"]["defaults"][key] = json!(on);
                    }
                }
                Ok(())
            })?;
            Ok(configured(home)?
                .map(|c| c["defaults"].clone())
                .unwrap_or(json!({})))
        })(),
        "hexbot.computers.remove_app" => {
            async {
                let computer = common::required(p, "computer")?;
                valid_computer(computer)?;
                let bot = common::required(p, "bot")?;
                let app = common::required(p, "app")?;
                common::bot_owner(home, owner, bot)?;
                {
                    #[cfg(test)]
                    crate::computers::signal_dispatch_wait(home);
                    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
                    remove_app(home, computer, bot, app)?;
                }
                changed(home, owner);
                Ok(json!({"ok":true}))
            }
            .await
        }
        "hexbot.computers.forget" => forget(home, owner, p).await,
        _ => return None,
    })
}
/// A user's computer leaves every bot: its grants and allowed apps go. Used
/// by Forget and when the device is revoked, so no bot keeps a tool for a
/// computer nobody can see any more.
pub fn forget_device(home: &Path, owner: &str, device: &str) -> Result<()> {
    cancel_pending(home, Some(device), None, None);
    let computer = device_computer(device);
    crate::device_access::forget(home, owner, &computer)?;
    activity::forget(home, &computer);
    let Some(config) = configured(home)? else {
        return Ok(());
    };
    // Bots that used it: their tools change, so open bot settings reload.
    let mut holders: Vec<String> = [TERMINAL, SCREEN, "full", "blocked"]
        .iter()
        .flat_map(|capability| names(&config[computer.as_str()][*capability]))
        .collect();
    holders.sort();
    holders.dedup();
    common::update_config(home, |config| {
        if let Some(map) = config["computers"].as_object_mut() {
            map.remove(&computer);
        }
        if let Some(map) = config["computers"]["apps"].as_object_mut() {
            map.remove(&computer);
        }
        Ok(())
    })?;
    session_apps()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|(h, _, c, _), _| !(h == home && *c == computer));
    changed(home, owner);
    for bot in &holders {
        bots_changed(home, owner, bot);
    }
    Ok(())
}
/// `hexbot.computers.forget`: a user's computer loses its bots and allowed
/// apps. Online now, its running and waiting work ends there first and the
/// app confirms it within a few seconds; then it goes offline until Hexbot
/// there offers it again. `released` false: the app didn't confirm.
async fn forget(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let computer = common::required(p, "computer")?;
    let Some(device) = device_id(computer) else {
        return Err(Error::new(4202, "only a user's computer can be forgotten"));
    };
    {
        let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
        forget_device(home, owner, device)?;
    }
    let connection = lock()
        .endpoints
        .get(&(home.to_owned(), device.to_owned()))
        .map(|e| e.connection);
    let mut out = json!({"ok":true});
    if let Some(connection) = connection {
        let answer = device_call(
            home,
            owner,
            device,
            RELEASE,
            json!({}),
            Duration::from_secs(5),
        )
        .await;
        let released = answer.is_ok_and(|a| a["released"] == true);
        detach(home, device, connection);
        out["released"] = json!(released);
        if !released {
            let name = device_row(home, owner, device)?.unwrap_or_else(|| "That computer".into());
            out["note"] = json!(format!(
                "{name} didn't confirm that bots stopped there. Choose Stop bots on this computer from Hexbot's icon there (menu bar or notification area), or quit Hexbot there."
            ));
        }
    }
    changed(home, owner);
    Ok(out)
}
pub(crate) fn bots_changed(home: &Path, owner: &str, bot: &str) {
    if let Some(events) = hubs().lock().unwrap_or_else(|e| e.into_inner()).get(home) {
        events.emit(owner, None, "hexbot.bots.changed", json!({"name":bot}));
    }
}
fn switches() -> &'static Mutex<HashMap<PathBuf, u64>> {
    static SWITCHES: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
    SWITCHES.get_or_init(Default::default)
}
/// A new request for this computer's desktop switch: its generation.
fn next_switch(home: &Path) -> u64 {
    let mut map = switches().lock().unwrap_or_else(|e| e.into_inner());
    let generation = map.entry(home.to_owned()).or_default();
    *generation += 1;
    *generation
}
fn switch_now(home: &Path) -> u64 {
    *switches()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(home)
        .unwrap_or(&0)
}
/// `hexbot.computers.set`: the bots' computer on or off, this computer's
/// desktop on (set up first) or off, or the Mac apps it shares.
async fn set_computer(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let computer = common::required(p, "computer")?;
    migrate(home)?;
    match computer {
        VM => {
            let on = p["on"] != false;
            {
                let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
                common::update_config(home, |config| {
                    config["computers"][VM]["off"] = json!(!on);
                    Ok(())
                })?;
                if !on {
                    crate::computers::bump_all_desktop_epochs(home);
                }
            }
            if !on {
                // Nothing keeps the computer running for no one.
                let _ = crate::computers::call(home, "hexbot.computer.stop", &json!({})).await;
            }
        }
        // The Mac apps this computer shares: no setup, and taking one away
        // applies to the next call.
        HOST if p.get("mac_apps").is_some() => {
            crate::apple::set_host_apps(home, &p["mac_apps"])?;
        }
        HOST => {
            let on = p["desktop"] == true;
            // Every request moves the switch's generation on; an enable whose
            // setup finishes after a later request changes nothing, so turning
            // it off always wins over a setup still running.
            let generation = next_switch(home);
            if !on {
                #[cfg(test)]
                crate::computers::signal_dispatch_wait(home);
                let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
                common::update_config(home, |config| {
                    config["computers"][HOST]["desktop_on"] = json!(false);
                    Ok(())
                })?;
            } else {
                if cfg!(not(unix)) {
                    return Err(Error::new(
                        4302,
                        crate::connectors::WINDOWS_CHECKED_MCP_UNAVAILABLE,
                    ));
                }
                setup_host_desktop(home).await?;
                let mut stale = false;
                {
                    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
                    common::update_config(home, |config| {
                        if switch_now(home) != generation {
                            stale = true;
                            return Ok(());
                        }
                        config["computers"][HOST]["desktop_on"] = json!(true);
                        Ok(())
                    })?;
                }
                if stale {
                    return Err(Error::new(
                        4209,
                        "Sharing this computer's desktop changed while it was being set up. It stays as you set it last.",
                    ));
                }
            }
        }
        _ => return Err(Error::new(4202, "only vm and host have settings")),
    }
    changed(home, owner);
    for bot in bot_names(home)? {
        bots_changed(home, owner, &bot);
    }
    list(home, owner).await
}

#[cfg(test)]
#[path = "machines_tests.rs"]
mod tests;
