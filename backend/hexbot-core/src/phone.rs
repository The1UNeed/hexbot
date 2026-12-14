//! The phone can share its calendar, location and, on iPhone, today's
//! Apple Health summary. The mobile app
//! shares each once the user turns it on in its own settings and the phone
//! allows it, and offers them on its connection to the daemon
//! (`hexbot.computers.attach`); the daemon sends it each request there
//! (`machines.rs`, kind `phone`), as it does a user's computer. A phone is
//! online only while Hexbot is open on it, so a call says when no phone
//! shares it now. The calendar is the system's own, with every calendar the
//! phone syncs, such as iCloud, Google or Exchange.
use crate::{Error, Result, machines};
use serde_json::{Value, json};
use std::{path::Path, time::Duration};

/// The account word `hexbot_calendar` takes for the phone's calendar.
pub(crate) const ACCOUNT: &str = "phone";
/// The phone calendar's connector in Settings, Plugins.
pub(crate) const CONNECTOR: &str = "phone_calendar";

/// HealthKit categories are independent, read-only service grants.
pub(crate) const HEALTH: &[&str] = &[
    "health_steps",
    "health_sleep",
    "health_heart_rate",
    "health_workouts",
    "health_active_energy",
    "health_distance",
    "health_weight",
];
pub(crate) fn health(id: &str) -> Option<&'static str> {
    HEALTH.iter().copied().find(|v| *v == id)
}

/// How long the phone may take: the first use may wait for the user to
/// allow Hexbot in the phone's settings, and a position takes a moment.
const WAIT: Duration = Duration::from_secs(90);

/// What a request names (`calendar`, `location`, `health`) as what the phone shares.
pub(crate) fn share_of(app: &str) -> Option<&'static str> {
    match app {
        "calendar" => Some(machines::PHONE_CALENDAR),
        "health" => Some(machines::PHONE_HEALTH),
        "location" => Some(machines::PHONE_LOCATION),
        other => health(other),
    }
}

pub(crate) fn what(app: &str) -> &'static str {
    if health(app).is_some() {
        "these Apple Health readings"
    } else if app == "health" {
        "Apple Health summary"
    } else if app == "location" {
        "its location"
    } else {
        "its calendar"
    }
}

/// The owner's phones that share `app` now, as `(device:<id>, name)`.
pub(crate) fn phones(home: &Path, owner: &str, app: &str) -> Result<Vec<(String, String)>> {
    let Some(share) = share_of(app) else {
        return Ok(vec![]);
    };
    Ok(machines::sharing(home, owner, share)?
        .into_iter()
        .map(|(device, name)| (machines::device_computer(&device), name))
        .collect())
}

/// The phone a call means: `device` when named, or the first one sharing.
pub(crate) fn pick(
    home: &Path,
    owner: &str,
    bot: &str,
    app: &str,
    device: Option<&str>,
) -> Result<(String, String)> {
    let phones = crate::device_access::eligible(
        home,
        bot,
        crate::device_access::connector(machines::PHONE, app)?,
        phones(home, owner, app)?,
    )?;
    let what = what(app);
    match device.filter(|d| !d.is_empty()) {
        Some(want) => phones.into_iter().find(|(id, _)| id == want).ok_or_else(|| {
            Error::new(
                4210,
                format!(
                    "{want} doesn't share {what} now: Hexbot isn't open on it, or it is off in Hexbot's settings there. Leave device out to use one that shares it."
                ),
            )
        }),
        None => phones.into_iter().next().ok_or_else(|| {
            Error::new(
                4210,
                format!(
                    "No phone shares {what} now. A phone is reachable only while Hexbot is open on it, with this turned on in Hexbot's settings there. Tell the user."
                ),
            )
        }),
    }
}

/// Runs one action (`calendar`, `location` or `health`) on the phone
/// `device` (`device:<id>`) for `bot`.
pub(crate) async fn call(
    home: &Path,
    owner: &str,
    bot: &str,
    device: &str,
    app: &str,
    action: &str,
    args: Value,
) -> Result<Value> {
    let id = machines::device_id(device)
        .ok_or_else(|| Error::new(4202, format!("unknown device: {device}")))?;
    machines::share_call(
        home,
        owner,
        bot,
        id,
        machines::PHONE,
        json!({"app": app, "action": action, "args": args}),
        WAIT,
    )
    .await
}
