//! What the tools for Google and Microsoft connectors share: where they are
//! offered, and which account a call means. A tool such as `hexbot_calendar`
//! serves both Google Calendar and Outlook Calendar; the bot has it once
//! either connector is on and connected, and names the account only when
//! it has both.
use super::*;
use crate::accounts::{self, Service};

/// These tools reach the user's own mail, calendar and files, so they are
/// in the bot's own chat and its scheduled jobs only: a room or a thread
/// between bots may be read by someone who isn't their owner. A heartbeat
/// has none of them.
pub(super) fn here(own: bool, overrides: Option<&Value>) -> bool {
    let job = overrides.is_some_and(|o| o["job"].is_string());
    let heartbeat = overrides.is_some_and(|o| o["heartbeat"].is_string());
    !heartbeat && ((own && overrides.is_none()) || job)
}

/// The connectors of `pairs` (account, connector) that `bot` has on and
/// connected, Google first.
pub(super) fn on(home: &Path, bot: &str, pairs: &[(&str, &str)]) -> Result<Vec<&'static Service>> {
    let mut on = vec![];
    for (_, id) in pairs {
        if crate::connectors::enabled(home, bot, id)? && accounts::connected(home, id)? {
            on.push(accounts::service(id)?);
        }
    }
    Ok(on)
}
