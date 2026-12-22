//! Live shares on the daemon and paired computers. Only user RPCs can browse unshared
//! folders. Bots receive opaque IDs and paths relative to a pinned directory.
use super::{files::FileAccess, *};
use crate::{device_access, machines};

fn root(path: &Path) -> Result<FileAccess> {
    FileAccess::open(&path.join(".anchor"), false)
}

fn protect(home: &Path, path: &Path) -> Result<()> {
    let private = fs::canonicalize(home)?;
    if path.starts_with(&private) || private.starts_with(path) || path.parent().is_none() {
        return Err(Error::new(
            4302,
            "Choose a folder outside Hexbot’s private data.",
        ));
    }
    Ok(())
}

fn checked_path(p: &Value) -> Result<PathBuf> {
    let path = PathBuf::from(required(p, "path")?);
    if !path.is_absolute()
        || path
            .components()
            .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err(Error::new(4202, "Enter an absolute folder path."));
    }
    Ok(path)
}

fn browse(home: &Path, p: &Value) -> Result<Value> {
    let path = if p["path"].is_string() {
        checked_path(p)?
    } else {
        fs::canonicalize(
            crate::osutil::user_home().ok_or_else(|| Error::new(4204, "No home folder."))?,
        )?
    };
    if fs::canonicalize(&path)?.starts_with(fs::canonicalize(home)?) {
        return Err(Error::new(4302, "This folder is private."));
    }
    let dir = root(&path)?;
    Ok(json!({
        "name": machines::host_name(), "path": path, "parent": path.parent(),
        "entries": dir.entries(true)?, "identity": dir.parent_identity()?,
        "shareable": protect(home, &fs::canonicalize(&path)?).is_ok(),
        "full": device_access::summary(home, machines::HOST)?["full"]
    }))
}

pub(crate) async fn manage(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let computer = required(p, "computer")?;
    let device = machines::device_id(computer);
    if computer != machines::HOST && device.is_none() {
        return Err(Error::new(4202, "Choose a paired computer."));
    }
    let action = required(p, "action")?;
    if action == "browse" && device.is_none() {
        return browse(home, p);
    }
    let bot = required(p, "bot")?;
    let epoch = crate::computers::bot_delete_epoch(home, bot);
    let _gate = crate::computers::dispatch_gate(home).lock_owned().await;
    common::bot_owner(home, owner, bot)?;
    if crate::computers::bot_delete_epoch(home, bot) != epoch {
        return Err(Error::new(4204, "Bot has changed."));
    }
    machines::migrate(home)?;
    let mut id = String::new();
    let access = device_access::summary(home, computer)?;
    if action != "revoke" {
        if p["full"] != access["full"] {
            return Err(Error::new(
                4302,
                "Full Access changed. Review the bots and try again.",
            ));
        }
        if access["paused"] == true || machines::names(&access["blocked"]).iter().any(|b| b == bot)
        {
            return Err(Error::new(4302, "This bot has No access to this device."));
        }
    }
    let mut removed = None;
    let new = match action {
        "share" if device.is_some() => {
            let device = device.unwrap();
            let root = required(p, "root")?;
            let offered = machines::offered_folders(home, device);
            if machines::device_row(home, owner, device)?.is_none()
                || !offered[root].is_string()
                || offered[root] != p["path"]
            {
                return Err(Error::new(
                    4302,
                    "Choose a folder currently shared by that computer.",
                ));
            }
            Some(json!({"path":offered[root],"root":root,"bots":[]}))
        }
        "share_file" if device.is_some() => {
            return Err(Error::new(4202, "Choose a folder on that computer."));
        }
        "share" | "share_file" => {
            let file = action == "share_file";
            let path = checked_path(p)?;
            protect(home, &fs::canonicalize(&path)?)?;
            let parent = if file {
                path.parent()
                    .ok_or_else(|| Error::new(4202, "Choose a file."))?
            } else {
                &path
            };
            let dir = root(parent)?;
            let identity = dir.parent_identity()?;
            if p["identity"] != json!(identity) {
                return Err(Error::new(4302, "The folder changed. Choose it again."));
            }
            Some(json!({"path":path,"identity":identity,"file":file,"bots":[]}))
        }
        "revoke" => {
            id = required(p, "folder")?.to_owned();
            None
        }
        _ => return Err(Error::new(4202, "Unknown folder action.")),
    };
    common::update_config(home, |config| {
        let folders = &mut config["computers"][computer]["folders"];
        if folders.is_null() {
            *folders = json!({})
        }
        let shares = folders
            .as_object_mut()
            .ok_or_else(|| Error::new(4302, "Invalid folder settings."))?;
        if let Some(new) = new {
            id = shares
                .iter()
                .find(|(_, row)| {
                    row["root"] == new["root"]
                        && row["file"] == new["file"]
                        && row["identity"] == new["identity"]
                        && row["path"] == new["path"]
                })
                .map(|(k, _)| k.clone())
                .unwrap_or_else(common::id);
            shares.entry(id.clone()).or_insert(new);
        }
        let row = shares
            .get_mut(&id)
            .ok_or_else(|| Error::new(4204, "This folder is no longer shared."))?;
        let mut names = machines::names(&row["bots"]);
        names.retain(|n| n != bot);
        if action != "revoke" {
            names.push(bot.to_owned())
        }
        if action == "revoke"
            && let Some(root) = row["root"].as_str()
        {
            removed = Some((root.to_owned(), names.is_empty()));
        }
        if names.is_empty() {
            shares.remove(&id);
        } else {
            row["bots"] = json!(names);
        }
        Ok(())
    })?;
    if let (Some(device), Some((root, last))) = (device, removed) {
        machines::cancel_folder(home, device, &root, (!last).then_some(bot));
    }
    machines::changed(home, owner);
    Ok(json!({"folder":id}))
}

fn allowed(host: &Value, share: &Value, bot: &str) -> bool {
    let includes = |names: &Value| names.as_array().is_some_and(|a| a.iter().any(|b| b == bot));
    host["paused"] != true
        && !includes(&host["blocked"])
        && (includes(&share["bots"]) || includes(&host["full"]))
}

pub(super) fn visible(home: &Path, bot: &str) -> Result<Value> {
    let config = common::read_config_cached(home)?;
    let mut rows = vec![];
    for (computer, host) in config["computers"].as_object().into_iter().flatten() {
        for (id, share) in host["folders"].as_object().into_iter().flatten() {
            if allowed(host, share, bot) {
                rows.push(json!({
                    "folder": id, "device": computer, "path": share["path"],
                    "single_file": share["file"] == true, "access": "read/write"
                }));
            }
        }
    }
    Ok(json!(rows))
}

fn resolve(
    home: &Path,
    s: &Live,
    id: &str,
    relative: &Path,
    op: &str,
) -> Result<(PathBuf, FileAccess, String)> {
    let listing = op == "list_folder";
    let config = common::read_config_cached(home)?;
    let host = &config["computers"][machines::HOST];
    let share = &host["folders"][id];
    if !share.is_object() || !allowed(host, share, &s.bot) {
        return Err(Error::new(
            4302,
            "Ask the user to share this folder from + in chat.",
        ));
    }
    let path = checked_path(share)?;
    protect(home, &path)?;
    let (base, child) = if share["file"] == true {
        let file = path
            .file_name()
            .ok_or_else(|| Error::new(4202, "Choose a file."))?;
        if listing || !(relative.as_os_str().is_empty() || relative.as_os_str() == file) {
            return Err(Error::new(
                4302,
                "This share covers only the requested file.",
            ));
        }
        (path.parent().unwrap(), Path::new(file))
    } else {
        (path.as_path(), relative)
    };
    let dir = root(base)?;
    if json!(dir.parent_identity()?) != share["identity"] {
        return Err(Error::new(
            4302,
            "The shared folder changed. Share it again.",
        ));
    }
    let file = dir.child(child, listing)?;
    let path = base.join(child);
    // A share chooses a root. It does not exempt files from the bot's policy.
    let mode = approval_mode_at(home, &s.owner, &s.stored)?;
    guarded_file_path(
        home,
        &path,
        op == "write_file",
        &mode,
        &[base.to_path_buf()],
    )?;
    Ok((path, file, mode))
}

impl Runtime {
    // No stat, listing or existence check until the user approves this
    // exact path. Always allow lives beside folder grants, with a file limit.
    async fn request_file(&self, s: &Live, args: &Value) -> Result<Value> {
        let path = checked_path(args)?;
        let label = path
            .to_str()
            .ok_or_else(|| Error::new(4202, "Enter a file path."))?;
        if label.chars().any(char::is_control) || label.contains(['\u{202e}', '\u{202d}']) {
            return Err(Error::new(
                4202,
                "Choose a file without control characters.",
            ));
        }
        protect(&self.home, &path)?;
        let reason = required(args, "reason")?.trim();
        if reason.is_empty() || reason.len() > 500 {
            return Err(Error::new(4202, "Give a short reason for this request."));
        }
        let full = device_access::summary(&self.home, machines::HOST)?;
        let block = || {
            s.state
                .lock()
                .unwrap()
                .denied_services
                .iter()
                .any(|id| id == "files")
        };
        let allowed = || {
            let access = device_access::summary(&self.home, machines::HOST)?;
            if access["paused"] == true
                || block()
                || machines::names(&access["blocked"]).contains(&s.bot)
                || access != full
            {
                return Err(Error::new(4302, "File access was denied or has changed."));
            }
            Ok(())
        };
        allowed()?;
        let extra = machines::names(&full["full"])
            .into_iter()
            .filter(|b| b != &s.bot)
            .collect::<Vec<_>>();
        let inherited = if extra.is_empty() {
            String::new()
        } else {
            format!(
                " Bots with Full Access also receive permanent access until revoked, including {}.",
                extra.join(", ")
            )
        };
        let title = format!(
            "Allow {} to read {} on {}?",
            s.bot,
            label,
            machines::host_name()
        );
        let card = json!({
            "tool":device_tool::NAME,"toolCall":{"title":title},
            "reason":format!("{reason}\nAllow once reads only this file. Always allow grants read and write access to this file until revoked.{inherited}"),
            "choices":["once","always","deny"]
        });
        let decision = self.ask_native(s, card, true).await?;
        if !matches!(decision.as_deref(), Some("once" | "always")) {
            s.state.lock().unwrap().denied_services.push("files".into());
            return Err(Error::new(
                4302,
                "File access denied. Do not try other paths or bots.",
            ));
        }
        let (content, identity) = {
            let _gate = crate::computers::dispatch_gate(&self.home)
                .lock_owned()
                .await;
            allowed()?;
            common::bot_owner(&self.home, &s.owner, &s.bot)?;
            if s.state.lock().unwrap().dialogs_cancelled() {
                return Err(Error::new(4302, "Stopped."));
            }
            // Check the on-disk spelling too, including on case-insensitive volumes.
            protect(&self.home, &fs::canonicalize(&path)?)?;
            let mode = approval_mode_at(&self.home, &s.owner, &s.stored)?;
            guarded_file_path(&self.home, &path, false, &mode, &[])?;
            let file = FileAccess::open(&path, false)?;
            (file.shared_text()?, file.parent_identity()?)
        };
        let mut result = json!({"content":content});
        if decision.as_deref() == Some("always") {
            let saved = manage(
                &self.home,
                &s.owner,
                &json!({"computer":machines::HOST,"action":"share_file",
                "bot":s.bot,"path":path,"identity":identity,"full":full["full"]}),
            )
            .await?;
            result["folder"] = saved["folder"].clone();
        }
        Ok(result)
    }

    async fn paired_folder(
        &self,
        s: &Live,
        computer: &str,
        id: &str,
        op: &str,
        args: &Value,
    ) -> Result<Value> {
        let home = &self.home;
        let device =
            machines::device_id(computer).ok_or_else(|| Error::new(4202, "Unknown computer."))?;
        let label = machines::device_row(home, &s.owner, device)?
            .ok_or_else(|| Error::new(4302, "Pair the computer again."))?;
        let mode = approval_mode_at(home, &s.owner, &s.stored)?;
        let config = common::read_config_cached(home)?;
        let share = &config["computers"][computer]["folders"][id];
        let root = required(share, "root")?;
        let check = || {
            let config = common::read_config_cached(home)?;
            let entry = &config["computers"][computer];
            let now = &entry["folders"][id];
            if now["root"] != root
                || !allowed(entry, now, &s.bot)
                || approval_mode_at(home, &s.owner, &s.stored)? != mode
                || s.state.lock().unwrap().dialogs_cancelled()
            {
                return Err(Error::new(4302, "Folder access changed or stopped."));
            }
            Ok(())
        };
        check()?;
        let path = args["path"].as_str().unwrap_or("").trim_end_matches('/');
        if (!path.is_empty() && path.split('/').any(|part| matches!(part, "" | "." | "..")))
            || path.contains(['\\', ':'])
            || path.chars().any(|c| {
                c.is_control() || matches!(c,'\u{202a}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
            })
        {
            return Err(Error::new(4202, "Use a relative path inside the folder."));
        }
        let mut request = json!({"root":root,"path":path,"operation":op,"bypass":mode == "off"});
        if op == "write_file" {
            let content = args["content"]
                .as_str()
                .filter(|v| v.len() <= 256 * 1024)
                .ok_or_else(|| Error::new(4202, "Provide up to 256 KiB of text."))?;
            let title = format!("Write {}/{path} on {label}?", required(share, "path")?);
            let card = json!({"tool":"write_file","toolCall":{"title":title},
                "reason":"This changes the original file on this computer.","bytes":content.len()});
            if mode != "off" && !self.ask_approval(s, card, true).await? {
                return Err(Error::new(4302, "Write denied."));
            }
            request["content"] = json!(content);
        }
        let room = session_room_id(home, &s.owner, &s.stored)?;
        let result = machines::device_call_checked(
            home,
            &s.owner,
            Some(&s.bot),
            room.as_deref(),
            device,
            machines::FOLDER,
            json!({"args":request}),
            std::time::Duration::from_secs(30),
            None,
            false,
            Some(check),
            None::<fn() -> Result<()>>,
            None,
        )
        .await?;
        check()?;
        Ok(result)
    }

    pub(super) async fn folder_tool(&self, s: &Live, op: &str, args: &Value) -> Result<Value> {
        let id = args["folder"].as_str().unwrap_or_default();
        let config = common::read_config_cached(&self.home)?;
        for (computer, entry) in config["computers"].as_object().into_iter().flatten() {
            if machines::device_id(computer).is_some() && entry["folders"][id].is_object() {
                return self.paired_folder(s, computer, id, op, args).await;
            }
        }
        let label = match op {
            "read_file" => "Read file",
            "write_file" => "Write file",
            _ => "Browse folder",
        };
        let activity = machines::activity::start(&self.home, machines::HOST, &s.bot, label, None);
        let result = self.host_folder(s, op, args).await;
        activity.complete(&result);
        result
    }
    async fn host_folder(&self, s: &Live, op: &str, args: &Value) -> Result<Value> {
        if op == "read_file" && !args["folder"].is_string() {
            return self.request_file(s, args).await;
        }
        let id = required(args, "folder")?;
        let relative = Path::new(args["path"].as_str().unwrap_or(""));
        let authorized = if op == "write_file" {
            let (path, _, mode) = resolve(&self.home, s, id, relative, op)?;
            let text = args["content"]
                .as_str()
                .filter(|s| s.len() <= 256 * 1024)
                .ok_or_else(|| Error::new(4202, "Provide up to 256 KiB of text."))?;
            let title = format!("Write {} on {}?", path.display(), machines::host_name());
            let card = json!({
                "tool": "write_file", "toolCall": {"title": title},
                "reason": "This changes the original file on this computer.",
                "bytes": text.len()
            });
            if (mode != "off" || crate::credentials::instruction_file(&path))
                && !self.ask_approval(s, card, true).await?
            {
                return Err(Error::new(4302, "Write denied."));
            }
            Some(mode)
        } else {
            None
        };
        let _gate = crate::computers::dispatch_gate(&self.home)
            .lock_owned()
            .await;
        if s.state.lock().unwrap().dialogs_cancelled() {
            return Err(Error::new(4302, "Stopped."));
        }
        let (_, file, mode) = resolve(&self.home, s, id, relative, op)?;
        if authorized.is_some_and(|before| before != mode) {
            return Err(Error::new(
                4302,
                "Approval mode changed. Request the write again.",
            ));
        }
        match op {
            "list_folder" => Ok(json!({"entries":file.entries(false)?})),
            "read_file" => Ok(json!({"content":file.shared_text()?})),
            "write_file" => {
                file.pi_write(args["content"].as_str().unwrap().as_bytes(), false)?;
                Ok(json!({"written":true}))
            }
            _ => Err(Error::new(4202, "Unknown folder operation.")),
        }
    }
}
