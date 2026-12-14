//! `hexbot_location`: where the user is, from a device they chose to share
//! it on. A Mac shares it as one of its Mac apps (Settings, Devices), a
//! phone in Hexbot's own settings there. A bot asks for the position when it
//! needs it; nothing is tracked or kept. The tool is in the bot's own chat
//! and its jobs only, like the other connectors of the user's own things.
use super::*;
use crate::{apple, phone};

pub(super) const NAME: &str = "hexbot_location";
/// The connector both kinds of device share through.
const CONNECTOR: &str = "location";

pub(super) fn offered(home: &Path, bot: &str) -> Result<bool> {
    crate::connectors::enabled(home, bot, CONNECTOR)
}

pub(super) fn descriptor() -> Value {
    json!({
        "name": NAME,
        "label": "Location",
        "description": "Find where the user is now, from their phone or a Mac that shares its location with bots. where gives the position (latitude, longitude, how accurate in metres, when) and the place: street, neighbourhood, city, region, country and time zone. Ask only when the user's place matters to what they asked, such as weather, travel time or what is nearby. Leave account out to use the user's preferred available device, otherwise a phone first; every answer names its device, and device picks another. Never keep or repeat a position beyond what the answer needs.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["where"] },
                "account": { "type": "string", "enum": [phone::ACCOUNT, apple::ACCOUNT], "description": "phone for their phone, mac for a Mac" },
                "device": { "type": "string", "description": "Which device, by the id an earlier answer gave, such as device:abc or host" }
            },
            "required": ["action"]
        }
    })
}

impl Runtime {
    pub(super) async fn location_tool(&self, s: &Live, args: &Value) -> Result<Value> {
        if !s.tools.iter().any(|t| t["name"] == NAME) {
            return Err(Error::new(4210, "This tool is disabled for this section."));
        }
        let check = || {
            if offered(&self.home, &s.bot)? {
                Ok(())
            } else {
                Err(Error::new(
                    4210,
                    "Location isn't on for you. The user turns it on for you in Settings, Plugins.",
                ))
            }
        };
        check()?;
        let action = required(args, "action")?;
        if action != "where" {
            return Err(Error::new(
                4202,
                format!("unknown action for {NAME}: {action}"),
            ));
        }
        if s.state
            .lock()
            .unwrap()
            .denied_services
            .iter()
            .any(|id| id == CONNECTOR)
        {
            return Err(Error::new(4302, "Location denied for this turn."));
        }
        let requested = args["device"].as_str().filter(|d| !d.is_empty());
        let account = args["account"].as_str().filter(|a| !a.is_empty());
        let phones = phone::phones(&self.home, &s.owner, "location")?;
        // Both kinds of device can provide Location. Only choose among
        // authorized sources, keeping an explicit target or account intact.
        let automatic = if requested.is_none() && account.is_none() {
            let mut sources = phones.clone();
            sources.extend(apple::macs(&self.home, &s.owner, location_app())?);
            let mut eligible =
                crate::device_access::eligible(&self.home, &s.bot, CONNECTOR, sources)?.into_iter();
            Some(eligible.next().ok_or_else(|| Error::new(
                4210, "No device shares its location now. Check Settings, Devices and open Hexbot on the source device."
            ))?.0)
        } else {
            None
        };
        let device = requested.or(automatic.as_deref());
        let account = match account {
            Some(a @ (phone::ACCOUNT | apple::ACCOUNT)) => a,
            Some(_) => return Err(Error::new(4202, "account must be phone or mac")),
            None if phones.iter().any(|(id, _)| Some(id.as_str()) == device) => phone::ACCOUNT,
            None => apple::ACCOUNT,
        };
        let (device, name, mut out) = if account == phone::ACCOUNT {
            let (device, name) = phone::pick(&self.home, &s.owner, &s.bot, "location", device)?;
            let out = phone::call(
                &self.home,
                &s.owner,
                &s.bot,
                &device,
                "location",
                "where",
                json!({}),
            )
            .await?;
            (device, name, out)
        } else {
            let app = location_app();
            let (device, name) = apple::pick(&self.home, &s.owner, &s.bot, app, device)?;
            let out = apple::call(
                &self.home,
                &s.owner,
                &s.bot,
                &device,
                app,
                "where",
                json!({}),
            )
            .await?;
            (device, name, out)
        };
        check()?;
        if !out.is_object() {
            out = json!({"position": out});
        }
        out["account"] = json!(account);
        out["device"] = json!(device);
        out["device_name"] = json!(name);
        Ok(out)
    }
}

fn location_app() -> &'static apple::App {
    apple::app("location").expect("Location is a Mac app")
}
