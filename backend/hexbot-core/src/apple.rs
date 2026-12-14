//! Mac apps: Calendar, Reminders, Contacts, Notes, Mail and Messages on a
//! Mac, and where the Mac is (Location), for bots. Each is a connector the user turns on for each bot in
//! Settings, Plugins (`apple_calendar`, ...), and each Mac decides which of
//! its apps bots may use, in Settings, Devices:
//!
//! - this computer, when the daemon runs on macOS: `computers.host.mac_apps`
//!   in config.yaml, set by the owner from any app;
//! - a user's Mac: its desktop app keeps the switches, asks natively before
//!   turning one on, and offers them with its computer
//!   (`hexbot.computers.attach`, `mac_apps`). The app can offer them independently of its terminal.
//!
//! A bot needs both: the connector, and a Mac that shares the app. It never
//! needs the Mac as one of its environments: reaching a calendar is not a
//! terminal. Which Macs share an app can change at any time, so the tools
//! never depend on it; a call says when no Mac shares the app now.
//!
//! The work itself is one script, `assets/mac.js`, run as JavaScript for
//! Automation. The daemon runs it on its own Mac; a user's Mac runs the same
//! script in its desktop app, which bundles it. The request goes on stdin,
//! never on the command line, so another user's `ps` can't read it.
use crate::{Error, Result, common, machines};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

/// The script both Macs run.
pub(crate) const SCRIPT: &str = include_str!("../assets/mac.js");

/// The account word the tools take for a Mac app.
pub(crate) const ACCOUNT: &str = "mac";

/// How long one request may take: Mail reads its inbox field by field, and
/// the first use of an app may wait for the user to allow it.
const WAIT: Duration = Duration::from_secs(150);
/// The most a script may print: a read is cut well before this.
const OUTPUT_CAP: usize = 4 * 1024 * 1024;

/// One Mac app: its id in requests and `mac_apps`, its connector, and its
/// name as the Mac shows it.
#[derive(Debug, PartialEq)]
pub(crate) struct App {
    pub id: &'static str,
    pub connector: &'static str,
    pub name: &'static str,
}

pub(crate) const APPS: &[App] = &[
    App {
        id: "calendar",
        connector: "apple_calendar",
        name: "Calendar",
    },
    App {
        id: "reminders",
        connector: "apple_reminders",
        name: "Reminders",
    },
    App {
        id: "contacts",
        connector: "apple_contacts",
        name: "Contacts",
    },
    App {
        id: "notes",
        connector: "apple_notes",
        name: "Notes",
    },
    App {
        id: "mail",
        connector: "apple_mail",
        name: "Mail",
    },
    App {
        id: "messages",
        connector: "apple_messages",
        name: "Messages",
    },
    // Where the Mac is, for `hexbot_location`. Its connector, Location, also
    // reaches a phone that shares its place (`phone.rs`).
    App {
        id: "location",
        connector: "location",
        name: "Location",
    },
];

pub(crate) fn app(id: &str) -> Option<&'static App> {
    APPS.iter().find(|a| a.id == id)
}

pub(crate) fn by_connector(connector: &str) -> Option<&'static App> {
    APPS.iter().find(|a| a.connector == connector)
}

/// Whether an OS name an app reported is macOS.
pub(crate) fn is_mac_os(os: &str) -> bool {
    let os = os.to_ascii_lowercase();
    os.contains("macos") || os.contains("mac os") || os == "darwin"
}

/// Whether the daemon itself runs on a Mac.
pub(crate) fn host_is_mac() -> bool {
    cfg!(target_os = "macos")
}

/// The Mac apps this computer shares with bots.
pub(crate) fn host_apps(home: &Path) -> Result<Vec<String>> {
    if !host_is_mac() {
        return Ok(vec![]);
    }
    let config = common::read_config_cached(home)?;
    Ok(config["computers"][machines::HOST]["mac_apps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|id| app(id).is_some())
        .map(str::to_owned)
        .collect())
}

/// This computer's Mac apps as Settings, Devices shows them: `here`, as
/// the owner sets them from any app.
pub(crate) fn host_entry(home: &Path) -> Result<Value> {
    Ok(if host_is_mac() {
        json!({"available": true, "on": host_apps(home)?, "here": true})
    } else {
        Value::Null
    })
}

/// `hexbot.computers.set` with `mac_apps`: the Mac apps this computer shares.
pub(crate) fn set_host_apps(home: &Path, apps: &Value) -> Result<()> {
    if !host_is_mac() {
        return Err(Error::new(
            4302,
            "Mac apps are only on a Mac, and Hexbot doesn't run on one here.",
        ));
    }
    let list = apps
        .as_array()
        .ok_or_else(|| Error::new(4202, "mac_apps must be a list of app ids"))?;
    let mut ids = vec![];
    for id in list {
        let id = id.as_str().and_then(app).ok_or_else(|| {
            Error::new(
                4202,
                format!(
                    "mac_apps takes {}",
                    APPS.iter().map(|a| a.id).collect::<Vec<_>>().join(", ")
                ),
            )
        })?;
        if !ids.contains(&id.id) {
            ids.push(id.id);
        }
    }
    machines::migrate(home)?;
    common::update_config(home, |config| {
        config["computers"][machines::HOST]["mac_apps"] = json!(ids);
        Ok(())
    })
}

/// The Macs that share `app` now: this computer first, then the user's
/// Macs online, as `(id, name)` with the ids bash and computer_use use.
pub(crate) fn macs(home: &Path, owner: &str, app: &App) -> Result<Vec<(String, String)>> {
    let mut out = vec![];
    if host_apps(home)?.iter().any(|a| a == app.id) {
        out.push((
            machines::HOST.to_owned(),
            crate::osutil::hostname().unwrap_or_else(|| "This Mac".into()),
        ));
    }
    for (device, name) in machines::sharing(home, owner, app.id)? {
        out.push((machines::device_computer(&device), name));
    }
    Ok(out)
}

/// The Mac a call means: `device` when named, or the first Mac sharing the app.
pub(crate) fn pick(
    home: &Path,
    owner: &str,
    bot: &str,
    app: &App,
    device: Option<&str>,
) -> Result<(String, String)> {
    let macs = crate::device_access::eligible(home, bot, app.connector, macs(home, owner, app)?)?;
    match device.filter(|d| !d.is_empty()) {
        Some(want) => macs.into_iter().find(|(id, _)| id == want).ok_or_else(|| {
            Error::new(
                4210,
                format!(
                    "{want} doesn't share {} with bots now: it isn't a Mac, Hexbot isn't open there, or the app is off under Mac apps in Settings, Devices. Leave device out to use a Mac that shares it.",
                    app.name
                ),
            )
        }),
        None => macs.into_iter().next().ok_or_else(|| {
            Error::new(
                4210,
                format!(
                    "No Mac shares {} with bots now. The user turns it on under Mac apps in Settings, Devices, on a Mac where Hexbot is open.",
                    app.name
                ),
            )
        }),
    }
}

/// Runs one action of a Mac app on the Mac `device` (`host` or `device:<id>`)
/// for `bot`, and answers with what the script returned.
pub(crate) async fn call(
    home: &Path,
    owner: &str,
    bot: &str,
    device: &str,
    app: &App,
    action: &str,
    args: Value,
) -> Result<Value> {
    if device == machines::HOST {
        // Asked again: the owner may have turned it off since the pick.
        if !host_apps(home)?.iter().any(|a| a == app.id) {
            return Err(Error::new(
                4302,
                format!(
                    "This computer doesn't share {} with bots now. The user turns it on under Mac apps in Settings, Devices.",
                    app.name
                ),
            ));
        }
        crate::device_access::check(home, bot, app.connector, device)?;
        let activity = machines::activity::start(home, device, bot, app.name, None);
        let result = run_here(app, action, args).await;
        activity.complete(&result);
        let answer = result?;
        if !host_apps(home)?.iter().any(|a| a == app.id) {
            return Err(Error::new(4302, "This Mac stopped sharing the app."));
        }
        crate::device_access::check(home, bot, app.connector, device)?;
        return Ok(answer);
    }
    let id = machines::device_id(device)
        .ok_or_else(|| Error::new(4202, format!("unknown device: {device}")))?;
    // The desktop app runs the script and answers with its result, or with
    // its refusal as the request's error.
    machines::share_call(
        home,
        owner,
        bot,
        id,
        machines::MAC,
        json!({"app": app.id, "action": action, "args": args}),
        WAIT,
    )
    .await
}

/// What the script printed, as its result or its refusal.
pub(crate) fn script_answer(answer: Value) -> Result<Value> {
    if answer["ok"] == true {
        return Ok(answer["result"].clone());
    }
    let error = answer["error"]
        .as_str()
        .filter(|e| !e.trim().is_empty())
        .unwrap_or("The Mac app gave no answer.");
    Err(Error::new(
        4211,
        error.chars().take(2_000).collect::<String>(),
    ))
}

/// Runs the script on the daemon's own Mac.
async fn run_here(app: &App, action: &str, args: Value) -> Result<Value> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let request = json!({"app": app.id, "action": action, "args": args}).to_string();
    let mut child = tokio::process::Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", SCRIPT])
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .kill_on_drop(true)
        .spawn()
        .map_err(|e| Error::new(5201, format!("{} couldn't start: {e}", app.name)))?;
    let mut stdin = child.stdin.take().expect("piped stdin");
    let mut stdout = child.stdout.take().expect("piped stdout");
    let mut stderr = child.stderr.take().expect("piped stderr");
    let work = async {
        // A script that exits before reading answers on stdout instead.
        match stdin.write_all(request.as_bytes()).await {
            Err(e) if e.kind() != std::io::ErrorKind::BrokenPipe => return Err(e),
            _ => {}
        }
        drop(stdin);
        let mut out = vec![];
        let mut err = vec![];
        let mut stdout = (&mut stdout).take(OUTPUT_CAP as u64);
        let mut stderr = (&mut stderr).take(64 * 1024);
        let (read_out, read_err) =
            tokio::join!(stdout.read_to_end(&mut out), stderr.read_to_end(&mut err));
        read_out?;
        read_err?;
        let status = child.wait().await?;
        Ok::<_, std::io::Error>((status, out, err))
    };
    let (status, out, err) = tokio::time::timeout(WAIT, work)
        .await
        .map_err(|_| Error::new(4211, format!("{} took too long to answer.", app.name)))?
        .map_err(|e| Error::new(5201, format!("{} couldn't run: {e}", app.name)))?;
    let printed = String::from_utf8_lossy(&out);
    match serde_json::from_str::<Value>(printed.trim()) {
        Ok(answer) => script_answer(answer),
        Err(_) => {
            let reason = String::from_utf8_lossy(&err);
            let reason = reason
                .lines()
                .rev()
                .find(|l| !l.trim().is_empty())
                .unwrap_or("");
            Err(Error::new(
                4211,
                format!(
                    "{} couldn't run here ({}){}",
                    app.name,
                    status,
                    if reason.is_empty() {
                        String::new()
                    } else {
                        format!(": {}", reason.chars().take(500).collect::<String>())
                    }
                ),
            ))
        }
    }
}

#[cfg(test)]
#[path = "apple_tests.rs"]
mod tests;
