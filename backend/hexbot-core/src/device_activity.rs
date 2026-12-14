//! Bounded history for this daemon run. Do not retain arguments, results,
//! paths, command lines, coordinates or other private contents.
use super::*;
use std::collections::VecDeque;
struct Record {
    id: String,
    home: PathBuf,
    computer: String,
    bot: String,
    action: String,
    at: f64,
    status: &'static str,
    remote: bool,
}
fn history() -> std::sync::MutexGuard<'static, VecDeque<Record>> {
    static HISTORY: OnceLock<Mutex<VecDeque<Record>>> = OnceLock::new();
    HISTORY
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner())
}
pub(crate) struct Activity(String);
pub(crate) fn start(
    home: &Path,
    computer: &str,
    bot: &str,
    action: &str,
    request: Option<&str>,
) -> Activity {
    let id = request.map(str::to_owned).unwrap_or_else(common::id);
    let mut rows = history();
    rows.push_front(Record {
        id: id.clone(),
        home: home.into(),
        computer: computer.into(),
        bot: bot.into(),
        action: action.into(),
        at: common::now(),
        status: "Running",
        remote: request.is_some(),
    });
    if rows.len() > 500
        && let Some(i) = rows.iter().rposition(|r| r.status != "Running")
    {
        rows.remove(i);
    }
    Activity(id)
}
impl Activity {
    pub(super) fn finish(&self, status: &'static str) {
        if let Some(row) = history()
            .iter_mut()
            .find(|r| r.id == self.0 && r.status == "Running")
        {
            row.status = status;
        }
    }
    pub(crate) fn complete(&self, result: &Result<Value>) {
        self.finish(if result.is_ok() {
            "Completed"
        } else {
            "Failed"
        });
    }
}
impl Drop for Activity {
    fn drop(&mut self) {
        self.finish("Stopped");
    }
}
pub(super) fn forget(home: &Path, target: &str) {
    history().retain(|r| r.home != home || r.computer != target);
}
pub(super) fn list(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    if target != HOST
        && !(if let Some(device) = device_id(target) {
            device_row(home, owner, device)?.is_some()
        } else {
            false
        })
    {
        return Err(Error::new(4204, "This device is no longer paired."));
    }
    let rows: Vec<_> = history()
        .iter()
        .filter(|r| r.home == home && r.computer == target)
        .map(|r| {
            json!({
                "id": r.id, "bot": r.bot, "action": r.action, "at": r.at,
                "status": r.status, "can_stop": r.remote && r.status == "Running"
            })
        })
        .collect();
    Ok(json!({"activity":rows}))
}
pub(super) fn stop(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let target = common::required(p, "computer")?;
    let request = common::required(p, "request")?;
    let device = device_id(target).ok_or_else(|| Error::new(4202, "Choose a paired computer."))?;
    if device_row(home, owner, device)?.is_none() {
        return Err(Error::new(4204, "This device is no longer paired."));
    }
    let _crit = crate::computers::dispatch_critical(home);
    let mut registry = lock();
    if !registry
        .pending
        .get(request)
        .is_some_and(|r| r.home == home && r.device == device && r.bot.is_some())
    {
        return Err(Error::new(4204, "This request has ended."));
    }
    registry.cancel_request(request, "Stopped from Devices.");
    Ok(json!({"ok":true}))
}
