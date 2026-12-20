//! One dedicated 1Password vault per owner. Only the service account token
//! (in its own encrypted KDBX) and item grants live here. A missing, stale or
//! unreadable remote item must never be looked up in the local vault.
use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

const TYPES: &str = include_str!("../../../../apps/web/src/lib/onepassword.json");
pub(crate) fn types() -> &'static Value {
    static SPEC: OnceLock<Value> = OnceLock::new();
    SPEC.get_or_init(|| serde_json::from_str(TYPES).expect("1Password item types"))
}

#[derive(Serialize, Deserialize, Default)]
struct State {
    connection: Option<Connection>,
    grants: BTreeMap<String, Vec<String>>,
}
#[derive(Serialize, Deserialize)]
struct Connection {
    id: String,
    encrypted: String,
}
pub(super) fn path(home: &Path, owner: &str) -> Result<PathBuf> {
    Ok(dir(home, owner)?.join("onepassword.json"))
}
fn read(home: &Path, owner: &str) -> Result<State> {
    match std::fs::read(path(home, owner)?) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|_| locked()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(State::default()),
        Err(e) => Err(e.into()),
    }
}
fn write(home: &Path, owner: &str, state: &State) -> Result<()> {
    private_dir(home, owner)?;
    common::atomic_write(
        &path(home, owner)?,
        &serde_json::to_vec(state).map_err(|_| locked())?,
    )
}

pub(crate) fn provider(home: &Path, owner: &str) -> Result<String> {
    Ok(read(home, owner)?.provider())
}

fn failed() -> Error {
    Error::new(
        5300,
        "1Password couldn't complete the request. Check the service account token, read and write permissions, and connection.",
    )
}

fn run(
    token: &str,
    op: &str,
    vault: &str,
    ids: &[&str],
    input: &Value,
    stop: Option<(PathBuf, crate::computers::Check)>,
) -> Result<Value> {
    use tokio::io::{AsyncReadExt, AsyncWrite, AsyncWriteExt};
    // In an install, use only the Node and SDK shipped beside the daemon.
    let root = std::env::current_exe()?
        .parent()
        .ok_or_else(failed)?
        .to_owned();
    let bundled = root.join(if cfg!(windows) { "node.exe" } else { "node" });
    let (node, cwd) = if cfg!(debug_assertions) && !bundled.is_file() {
        (
            common::command_path("node", &root).ok_or_else(failed)?,
            PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../pi-runtime"),
        )
    } else {
        (bundled, root.join("pi"))
    };
    let request = Zeroizing::new(
        serde_json::to_vec(&json!({
            "op":op,"token":token,"vaultId":vault,"ids":ids,"input":input,"spec":types(),"checkStop":stop.is_some()
        }))
        .map_err(|_| failed())?,
    );
    // The caller is a blocking worker. A deadline bounds startup, pipe I/O
    // (including documents) and the remote operation together.
    let output = std::thread::spawn(move || -> Result<_> {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()?
            .block_on(async {
                tokio::time::timeout(Duration::from_secs(25), async {
                    let mut child = tokio::process::Command::new(node)
                        .current_dir(cwd)
                        .env_clear()
                        .args([
                            "--input-type=commonjs",
                            "-e",
                            concat!(
                                include_str!("../../../pi-runtime/onepassword.cjs"),
                                "\nmain().catch(() => process.exit(1))"
                            ),
                        ])
                        .stdin(Stdio::piped())
                        .stdout(Stdio::piped())
                        .stderr(Stdio::null())
                        .kill_on_drop(true)
                        .spawn()
                        .map_err(|_| failed())?;
                    let mut stdin = child.stdin.take().ok_or_else(failed)?;
                    stdin.write_all(&request).await.map_err(|_| failed())?;
                    stdin.write_all(b"\n").await.map_err(|_| failed())?;
                    let mut first = None;
                    if let Some((home, check)) = stop {
                        // Authenticate and read the item before committing. The SDK
                        // bridge waits for one byte immediately before its write.
                        let byte = child
                            .stdout
                            .as_mut()
                            .ok_or_else(failed)?
                            .read_u8()
                            .await
                            .map_err(|_| failed())?;
                        if byte == b'?' {
                            // As for Computer Use, order Stop with the nonblocking
                            // dispatch only. No lock is held during network I/O.
                            std::future::poll_fn(|cx| {
                                let _crit = crate::computers::dispatch_critical(&home);
                                check()?;
                                std::pin::Pin::new(&mut stdin).poll_write(cx, b"\n").map(
                                    |n| match n {
                                        Ok(1) => Ok(()),
                                        _ => Err(failed()),
                                    },
                                )
                            })
                            .await?;
                        } else {
                            // An error response (e.g. a stale version) needs no write.
                            first = Some(byte);
                        }
                    }
                    drop(stdin);
                    let mut result = child.wait_with_output().await.map_err(|_| failed())?;
                    if let Some(byte) = first {
                        result.stdout.insert(0, byte);
                    }
                    Ok(result)
                })
                .await
                .map_err(|_| failed())?
            })
    })
    .join()
    .map_err(|_| failed())??;
    if !output.status.success() {
        return Err(failed());
    }
    let answer: Value =
        serde_json::from_slice(&Zeroizing::new(output.stdout)).map_err(|_| failed())?;
    match answer["error"].as_str() {
        Some("scope") => Err(Error::new(
            4202,
            "Use a service account with access to exactly one dedicated vault named Hexbot.",
        )),
        Some("changed") => Err(changed_elsewhere()),
        Some("size") => Err(Error::new(4202, "Choose a nonempty file up to 10 MB.")),
        Some(_) => Err(failed()),
        None => Ok(answer),
    }
}

pub(super) fn configure(
    home: &Path,
    owner: &str,
    p: &Value,
    gate: Option<&tokio::sync::Mutex<()>>,
) -> Result<Value> {
    let disconnect = p["disconnect"] == true;
    let connection = if disconnect {
        None
    } else {
        let token = common::required(p, "token")?.trim();
        if !token.starts_with("ops_") || token.len() > MAX_KEY {
            return Err(Error::new(
                4202,
                "Enter a 1Password service account token starting with ops_.",
            ));
        }
        let answer = run(token, "connect", "", &[], &Value::Null, None)?;
        let id = common::required(&answer, "id")?.to_owned();
        let _lock = lock(home, owner)?;
        let mut local = load_or_new(home, owner)?;
        if local.unsaved_key {
            persist(home, owner, &mut local)?;
        }
        // Never add the token to the item database visible to bots.
        let mut db = Database::with_config(config());
        db.root_mut()
            .add_entry()
            .set_protected(fields::PASSWORD, token);
        let mut encrypted = vec![];
        db.save(&mut encrypted, database_key(&local.key))
            .map_err(|_| locked())?;
        Some(Connection {
            id,
            encrypted: STANDARD.encode(encrypted),
        })
    };
    let _lock = lock(home, owner)?;
    let mut state = read(home, owner)?;
    if p.get("provider")
        .is_some_and(|v| v != &json!(state.provider()))
    {
        return Err(changed_elsewhere());
    }
    state.connection = connection;
    let _guard = gate.map(|g| g.blocking_lock());
    write(home, owner, &state)?;
    Ok(json!({"provider":state.provider()}))
}
impl State {
    fn provider(&self) -> String {
        self.connection
            .as_ref()
            .map(|c| format!("op:{}", c.id))
            .unwrap_or_else(|| "local".into())
    }
}
pub(super) fn forget(home: &Path, owner: &str, bot: &str) -> Result<()> {
    let mut state = read(home, owner)?;
    let mut changed = vec![];
    for (id, bots) in &mut state.grants {
        if bots.iter().any(|b| b == bot) {
            bots.retain(|b| b != bot);
            changed.push(id.clone());
        }
    }
    if !changed.is_empty() {
        let _guard = lock_dispatch_gate_sync(home);
        write(home, owner, &state)?;
        for id in changed {
            crate::computers::bump_vault_item_epoch(home, &id);
        }
    }
    Ok(())
}

pub(super) struct Remote<'a> {
    home: &'a Path,
    owner: &'a str,
    state: State,
    token: Zeroizing<String>,
    vault: String,
}
impl<'a> Remote<'a> {
    /// Called under the vault mutex, never the computer dispatch gate.
    pub(super) fn open(home: &'a Path, owner: &'a str) -> Result<Option<Self>> {
        let state = read(home, owner)?;
        let Some(c) = &state.connection else {
            return Ok(None);
        };
        let (key, _) = key(home, owner)?.ok_or_else(locked)?;
        let bytes = STANDARD.decode(&c.encrypted).map_err(|_| locked())?;
        let db = Database::parse(&bytes, database_key(&key)).map_err(|_| locked())?;
        let token = Zeroizing::new(
            db.iter_all_entries()
                .next()
                .and_then(|e| e.get_password().map(str::to_owned))
                .ok_or_else(locked)?,
        );
        Ok(Some(Self {
            home,
            owner,
            vault: c.id.clone(),
            state,
            token,
        }))
    }
    fn request(
        &self,
        op: &str,
        ids: &[&str],
        input: &Value,
        stop: Option<crate::computers::Check>,
    ) -> Result<Value> {
        let prefix = format!("op:{}:", self.vault);
        let ids = ids
            .iter()
            .map(|id| {
                id.strip_prefix(&prefix)
                    .filter(|s| !s.is_empty() && s.bytes().all(|c| c.is_ascii_alphanumeric()))
                    .ok_or_else(not_found)
            })
            .collect::<Result<Vec<_>>>()?;
        run(
            &self.token,
            op,
            &self.vault,
            &ids,
            input,
            stop.map(|check| (self.home.to_owned(), check)),
        )
    }
    fn decorate(&self, item: &mut Value) -> Result<()> {
        let id = common::required(item, "id")?.to_owned();
        item["bots"] = json!(self.state.grants.get(&id));
        item["site"] = json!(item["url"].as_str().and_then(host));
        if item["type"] == "api_key" && item["variable"] == "" {
            item["variable"] = json!(default_variable(common::required(item, "title")?));
        }
        Ok(())
    }
    pub(super) fn list(&self, bot: Option<&str>) -> Result<Vec<Value>> {
        let mut data = self.request("list", &[], &Value::Null, None)?;
        let mut rows = vec![];
        for entry in data.as_array_mut().ok_or_else(failed)? {
            let mut row = entry["item"].take();
            self.decorate(&mut row)?;
            if bot.is_none_or(|b| allowed(&row, b)) {
                rows.push(row);
            }
        }
        rows.sort_by_key(|r| r["title"].as_str().unwrap_or("").to_lowercase());
        Ok(rows)
    }
    pub(super) fn get(&self, id: &str, reveal: bool) -> Result<Value> {
        let mut data = self.request(
            if reveal { "reveal" } else { "read" },
            &[id],
            &Value::Null,
            None,
        )?;
        self.decorate(&mut data["item"])?;
        Ok(data)
    }
    pub(super) fn file(&self, p: &Value) -> Result<Value> {
        let file_id = common::required(p, "file_id")?;
        self.request(
            "file",
            &[common::required(p, "id")?],
            &json!({"file_id":file_id}),
            None,
        )
    }
    pub(super) fn save(
        &mut self,
        p: &Value,
        bots: BotsParam,
        gate: Option<&tokio::sync::Mutex<()>>,
        stop: Option<crate::computers::Check>,
    ) -> Result<Value> {
        let (bots, epochs) = bots;
        let id = text(p, "id")?;
        let mut row = if let Some(id) = id {
            self.get(id, false)?["item"].take()
        } else {
            Value::Null
        };
        if p.get("expected_bots").is_some_and(|b| b != &row["bots"]) {
            return Err(Error::new(
                4209,
                "The bots for this item changed elsewhere. Look again, then change them.",
            ));
        }
        if p.get("version").is_some_and(|v| v != &row["version"])
            || (p["seen"].is_object()
                && (p["seen"]["version"] != row["version"] || p["seen"]["bots"] != row["bots"]))
        {
            return Err(changed_elsewhere());
        }
        if p["for_bot"].as_str().is_some_and(|b| !allowed(&row, b)) {
            return Err(denied());
        }
        if let Some(bots) = bots {
            // Grant edits are local and independent of 1Password item edits.
            // Never create a remotely visible unrestricted item then narrow it.
            let id = id.ok_or_else(|| Error::new(4202, "Choose bots after adding this item."))?;
            if p.as_object().is_none_or(|m| {
                m.keys()
                    .any(|k| !matches!(k.as_str(), "id" | "bots" | "expected_bots"))
            }) {
                return Err(Error::new(
                    4202,
                    "Change the bots separately from the item.",
                ));
            }
            let _guard = gate.map(|g| g.blocking_lock());
            for (bot, epoch) in epochs {
                if crate::computers::bot_delete_epoch(self.home, &bot) != epoch {
                    return Err(not_found());
                }
                common::bot_owner(self.home, self.owner, &bot)?;
            }
            if let Some(names) = bots {
                self.state.grants.insert(id.to_owned(), names);
            } else {
                self.state.grants.remove(id);
            }
            let _crit = stop
                .as_ref()
                .map(|_| crate::computers::dispatch_critical(self.home));
            if let Some(check) = stop {
                check()?;
            }
            write(self.home, self.owner, &self.state)?;
            crate::computers::bump_vault_item_epoch(self.home, id);
            self.decorate(&mut row)?;
            return Ok(row);
        }
        let mut input = p.clone();
        let kind = if id.is_some() {
            common::required(&row, "type")?
        } else {
            text(p, "type")?.unwrap_or("login")
        };
        if types().get(kind).is_none() || text(p, "type")?.is_some_and(|t| t != kind) {
            return Err(Error::new(4202, "This item type can’t be edited here."));
        }
        input["type"] = json!(kind);
        input["version"] = row["version"].clone();
        let title = text(p, "title")?
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .or_else(|| row["title"].as_str().map(str::to_owned))
            .or_else(|| p["url"].as_str().and_then(host))
            .ok_or_else(|| Error::new(4202, "Enter a name for this item."))?;
        input["title"] = json!(title);
        for name in ["username", "password", "host", "notes", "passphrase", "key"] {
            text_up_to(p, name, if name == "notes" { MAX_KEY } else { MAX_FIELD })?;
        }
        for name in ["values", "fields"] {
            if let Some(values) = p.get(name) {
                let values = values
                    .as_object()
                    .filter(|v| v.len() <= 256)
                    .ok_or_else(failed)?;
                for field in values.keys() {
                    text(&p[name], field)?;
                }
            }
        }
        if let Some(code) = text(p, "code")?.filter(|v| !v.trim().is_empty()) {
            input["code"] = json!(otp_uri(code, &title)?);
        }
        match kind {
            "login" if id.is_none() && text(p, "password")?.is_none_or(str::is_empty) => {
                return Err(Error::new(4202, "Enter the password."));
            }
            "api_key" => {
                if let Some(key) = text(p, "key")? {
                    check_card_secret(kind, key, "")?;
                } else if id.is_none() {
                    return Err(Error::new(4202, "Enter the key."));
                }
                if id.is_none() && !p["variable"].is_string() {
                    input["variable"] = json!(default_variable(&title));
                }
            }
            "ssh_key" => {
                if let Some(key) = text_up_to(p, "private_key", MAX_KEY)? {
                    let pass = text(p, "passphrase")?.unwrap_or("");
                    let (key, encrypted) = check_private_key(key, Some(pass))?;
                    if !encrypted && !pass.is_empty() {
                        return Err(Error::new(4202, "This key has no passphrase."));
                    }
                    input["private_key"] = json!(
                        key.to_openssh(ssh_key::LineEnding::LF)
                            .map_err(|_| failed())?
                            .as_str()
                    );
                    input.as_object_mut().unwrap().remove("passphrase");
                } else if id.is_none() || p.get("passphrase").is_some() {
                    return Err(Error::new(4202, "Paste the private key."));
                }
            }
            "secure_note"
                if id.is_none()
                    && text_up_to(p, "notes", MAX_KEY)?.is_none_or(|v| v.trim().is_empty()) =>
            {
                return Err(Error::new(4202, "Enter a note."));
            }
            "password"
                if id.is_none() && text(&p["values"], "password")?.is_none_or(str::is_empty) =>
            {
                return Err(Error::new(4202, "Enter the password."));
            }
            "document" if id.is_none() => {
                common::required(&p["document"], "name")?;
                text_up_to(&p["document"], "base64", 14 * 1024 * 1024)?.ok_or_else(failed)?;
            }
            _ if p.get("document").is_some() => {
                return Err(Error::new(4202, "Choose New document to add a file."));
            }
            _ => {}
        }
        let result = self.request("save", &id.into_iter().collect::<Vec<_>>(), &input, stop);
        if let Some(id) = id {
            self.bump(id, gate);
        }
        let mut saved = result?["item"].take();
        self.decorate(&mut saved)?;
        Ok(saved)
    }
    fn bump(&self, id: &str, gate: Option<&tokio::sync::Mutex<()>>) {
        let _guard = gate.map(|g| g.blocking_lock());
        crate::computers::bump_vault_item_epoch(self.home, id);
    }
    pub(super) fn delete(
        &self,
        id: &str,
        gate: Option<&tokio::sync::Mutex<()>>,
        stop: Option<crate::computers::Check>,
    ) -> Result<()> {
        let result = self.request("delete", &[id], &Value::Null, stop);
        self.bump(id, gate);
        result.map(|_| ())
    }
    pub(super) fn fill(&self, id: &str, bot: Option<&str>, names: &[&str]) -> Result<FillRead> {
        let data = self.get(id, true)?;
        let item = &data["item"];
        if bot.is_some_and(|b| !allowed(item, b)) {
            return Err(denied());
        }
        let mut values = vec![];
        for &name in names {
            let value = match (item["type"].as_str().unwrap_or(""), name) {
                ("login", "username") => &item["username"],
                ("login", "password") => &data["password"],
                ("login", "code") => &data["code"]["code"],
                ("identity", key) if IDENTITY.iter().any(|(id, _, _)| *id == key) => {
                    &data["fields"][key]
                }
                ("api_key" | "ssh_key", _) => return Err(denied()),
                ("secure_note", "notes") => &data["notes"],
                (_, key) => &data["values"][key],
            };
            let raw = value
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(not_found)?;
            let address = (item["type"] == "identity" && matches!(name, "address1" | "address2"))
                || item["details"].as_array().is_some_and(|fields| {
                    fields
                        .iter()
                        .any(|f| f["key"] == name && f["kind"] == "Address")
                });
            values.push(typed_value(raw, address)?);
        }
        Ok(FillRead {
            title: common::required(item, "title")?.to_owned(),
            revision: revision(item),
            values,
        })
    }
    pub(super) fn commands(
        &self,
        ids: &[&str],
        bot: Option<&str>,
        secrets: bool,
    ) -> Result<Vec<CommandItem>> {
        let mut seen = std::collections::HashSet::new();
        let mut rows = self.request("commands", ids, &Value::Null, None)?;
        rows.as_array_mut()
            .ok_or_else(failed)?
            .iter_mut()
            .map(|data| {
                self.decorate(&mut data["item"])?;
                let item = &data["item"];
                if bot.is_some_and(|b| !allowed(item, b)) {
                    return Err(denied());
                }
                let title = common::required(item, "title")?.to_owned();
                let (label, secret) = match item["type"].as_str() {
                    Some("api_key") => {
                        let variable = variable(common::required(item, "variable")?)?;
                        if !seen.insert(variable.clone()) {
                            return Err(Error::new(4202, "Two keys use the same variable."));
                        }
                        let value = common::required(data, "key")?;
                        check_card_secret("api_key", value, "")?;
                        (
                            format!("{title} API key (as ${variable})"),
                            secrets.then(|| CommandSecret::Env {
                                variable,
                                value: Zeroizing::new(value.to_owned()),
                            }),
                        )
                    }
                    Some("ssh_key") => {
                        let host = item["host"].as_str().unwrap_or("");
                        let label = if host.is_empty() {
                            format!("{title} SSH key")
                        } else {
                            format!("{title} SSH key (for {host})")
                        };
                        let key = if secrets {
                            let (key, _) =
                                check_private_key(common::required(data, "private_key")?, None)?;
                            // Resolving PKCS#8 as OpenSSH can involve a second
                            // read. It must still match the approved item's key.
                            if let Some(public) =
                                item["public_key"].as_str().filter(|v| !v.is_empty())
                                && ssh_key::PublicKey::from_openssh(public)
                                    .map_err(|_| failed())?
                                    .key_data()
                                    != key.public_key().key_data()
                            {
                                return Err(changed_elsewhere());
                            }
                            Some(CommandSecret::Ssh {
                                private_key: key
                                    .to_openssh(ssh_key::LineEnding::LF)
                                    .map_err(|_| failed())?,
                            })
                        } else {
                            None
                        };
                        (label, key)
                    }
                    _ => return Err(Error::new(4202, "Commands use API keys and SSH keys only.")),
                };
                Ok(CommandItem {
                    title,
                    label,
                    revision: revision(item),
                    secret,
                })
            })
            .collect()
    }
}
fn typed_value(raw: &str, address: bool) -> Result<String> {
    let value = if address {
        one_line(raw)
    } else {
        raw.to_owned()
    };
    if value.contains(['\r', '\n']) {
        return Err(Error::new(
            4202,
            "Hexbot can’t type a field with line breaks.",
        ));
    }
    if value.is_empty() || value.chars().any(char::is_control) {
        return Err(Error::new(4202, "This field can’t be typed safely."));
    }
    Ok(value)
}

fn denied() -> Error {
    Error::new(4302, "That item isn't shared with you.")
}
fn revision(item: &Value) -> String {
    salted(&[
        &item["id"].to_string(),
        &item["version"].to_string(),
        &item["bots"].to_string(),
    ])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn broken_connection_never_falls_back_or_writes_to_keepass() {
        let home = super::super::tests::home();
        let h = home.path();
        let local = save(h, "alice", &json!({"title":"Personal","password":"secret"})).unwrap();
        let original = std::fs::read(vault_path(h, "alice").unwrap()).unwrap();
        std::fs::write(path(h, "alice").unwrap(), b"{").unwrap();
        assert!(list(h, "alice", None).is_err());
        let state = State {
            connection: Some(Connection {
                id: "shared".into(),
                encrypted: "invalid".into(),
            }),
            grants: BTreeMap::from([("op:shared:one".into(), vec!["owl".into()])]),
        };
        write(h, "alice", &state).unwrap();
        assert!(list(h, "alice", None).is_err());
        assert!(save(h, "alice", &json!({"title":"Remote","password":"other"})).is_err());
        assert!(
            configure(
                h,
                "alice",
                &json!({"provider":"local","disconnect":true}),
                None
            )
            .is_err()
        );
        let result = configure(
            h,
            "alice",
            &json!({"provider":"op:shared","disconnect":true}),
            None,
        )
        .unwrap();
        assert_eq!(result["provider"], "local");
        assert_eq!(list(h, "alice", None).unwrap(), vec![local]);
        assert_eq!(
            std::fs::read(vault_path(h, "alice").unwrap()).unwrap(),
            original
        );
        assert!(
            save(
                h,
                "alice",
                &json!({"provider":"op:shared","password":"stale"})
            )
            .is_err()
        );
        forget(h, "alice", "owl").unwrap();
        assert!(read(h, "alice").unwrap().grants["op:shared:one"].is_empty());
    }

    #[test]
    fn remote_requests_reject_foreign_ids_before_calling_the_sdk() {
        let remote = Remote {
            home: Path::new(""),
            owner: "alice",
            state: State::default(),
            token: Zeroizing::new(String::new()),
            vault: "shared".into(),
        };
        for id in ["op:personal:item", "local"] {
            assert_eq!(remote.get(id, true).unwrap_err().code, not_found().code);
        }
    }

    #[test]
    fn only_addresses_are_reformatted_for_typing() {
        assert_eq!(typed_value("  secret  ", false).unwrap(), "  secret  ");
        assert!(typed_value("one\ntwo", false).is_err());
        assert_eq!(typed_value("Street\nCity", true).unwrap(), "Street, City");
    }

    #[test]
    fn cards_accept_only_fields_for_the_requested_category() {
        for (kind, valid) in [
            ("identity", json!({"name":"A","postcode":"10001"})),
            ("secure_note", json!({"notes":"one\ntwo"})),
            ("credit_card", json!({"ccnum":"1234"})),
            ("password", json!({"password":"value"})),
        ] {
            assert!(card_type(kind));
            assert_eq!(card_fields(kind, &valid.to_string()).unwrap(), valid);
            assert!(card_fields(kind, r#"{"notes":"  "}"#).is_err());
            assert!(card_fields(kind, r#"{"notes":"a","bots":null}"#).is_err());
        }
        assert!(card_fields("password", r#"{"notes":"missing password"}"#).is_err());
        assert!(!card_type("document"));
        assert!(!card_type("unknown"));
    }
}
