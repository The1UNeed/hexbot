//! Read-only, on demand, in the bot's own chat. No jobs or rooms.
use super::*;
use crate::phone;

pub(super) const NAME: &str = "hexbot_health";

pub(super) fn offered(home: &Path, bot: &str) -> Result<bool> {
    crate::connectors::enabled(home, bot, crate::machines::PHONE_HEALTH)
}

pub(super) fn descriptor() -> Value {
    json!({
        "name": NAME,
        "label": "Apple Health",
        "description": "Read today's steps, active energy in kcal and average heart rate in bpm from a sharing iPhone, including synced Apple Watch data. Use only when the user asks about their health or activity. Missing metrics are unavailable, never zero. Do not save these readings to memory or notes.",
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["today"] },
                "device": { "type": "string", "description": "Optional device id from an earlier answer." }
            },
            "required": ["action"]
        }
    })
}

impl Runtime {
    pub(super) async fn health_tool(&self, s: &Live, args: &Value) -> Result<Value> {
        let check = || {
            device_tool::check_service(s, crate::machines::PHONE_HEALTH)?;
            if s.own_chat
                && s.tools.iter().any(|t| t["name"] == NAME)
                && offered(&self.home, &s.bot)?
            {
                Ok(())
            } else {
                Err(Error::new(4210, "Apple Health is off for this chat."))
            }
        };
        check()?;
        if required(args, "action")? != "today" {
            return Err(Error::new(4202, "Only today's summary is available."));
        }
        let (device, name) = phone::pick(
            &self.home,
            &s.owner,
            &s.bot,
            "health",
            args["device"].as_str(),
        )?;
        let summary = phone::call(
            &self.home,
            &s.owner,
            &s.bot,
            &device,
            "health",
            "today",
            json!({}),
        )
        .await?;
        check()?;
        Ok(json!({"device": device, "device_name": name, "summary": summary}))
    }
}
