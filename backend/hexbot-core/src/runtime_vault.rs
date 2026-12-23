//! `hexbot_vault`: a bot uses the user's vault without ever reading a
//! secret. It lists the items it may use, asks the user for a new login or
//! key through a card, has the daemon type a login's or an identity's
//! fields into a page on the bots' computer, runs SSH with a saved login,
//! makes passwords and SSH keys, and gives API keys and SSH keys to a command through
//! the bash tool's `vault`. On the bots' computer, where the daemon can't
//! see which site is showing, filling runs
//! automatically in Auto and Bypass and asks the user in Manual. The primary
//! bot, in its own chat, also chooses which bots get each item, renames and
//! deletes them.
use super::*;
use crate::vault::{self, CommandSecret};
use std::collections::HashMap;
use std::process::Stdio;
use std::sync::OnceLock;
use zeroize::Zeroizing;

pub(super) const NAME: &str = "hexbot_vault";
/// The extension's requests for a command's keys; never offered to models.
pub(super) const LEASE: &str = "hexbot_vault_lease";
pub(super) const RELEASE: &str = "hexbot_vault_release";
/// How long a command's SSH agent may outlive a release that never came.
const LEASE_MAX: Duration = Duration::from_secs(4 * 3600);

pub(super) fn descriptor() -> Value {
    let identity = vault::IDENTITY
        .iter()
        .map(|(key, _, _)| *key)
        .collect::<Vec<_>>();
    let types = vault::remote_types()
        .as_object()
        .unwrap()
        .keys()
        .filter(|k| *k != "document")
        .collect::<Vec<_>>();
    let fill_policy = if cfg!(unix) {
        "It runs automatically in Auto and Bypass, and asks the user first in Manual."
    } else {
        "It is unavailable when Hexbot runs on Windows."
    };
    json!({
        "name": NAME,
        "label": "Vault",
        "description": format!("The user's vault stores logins, API keys, SSH keys and identities. With 1Password it also supports Secure Notes and other categories. Use ask with a type and title to request a new item privately. Continue independent work until the result arrives. Wait for the saved item before using it. To fill additional 1Password fields use keys from details, or notes for a Secure Note. The vault tool never returns a password, key or identity field to you: the daemon types or passes it for you. Never ask the user to type a secret in the chat. list shows what you may use: each item's id, type and title, a login's site and username, an API key's environment variable, an SSH key's host and public key, and the names of an identity's fields. When a site needs a sign-in, or a command needs an API key or SSH key, and none fits, call ask straight away with its type: it shows the user a secure card in your chat, and what they type is saved for all their bots and never returned by this tool. Pass id to ask again for a login or key that stopped working. fill types a login's username, password or one-time code, or an identity's fields ({}), into a page on the bots' computer: give each field's coordinate from the latest screenshot. {fill_policy} After filling, press the button yourself. For SSH password authentication use ssh with a shared Login id and the remote command alone. The daemon uses the saved address and username, checks the host key and asks the user before every command. For an ssh:// address, have the user update the existing Login directly in 1Password. Never copy a password to an API key, change the saved address to redirect it, or ask for a duplicate secret. To use an API key or SSH key, run the command with the bash tool and its vault set to the item ids, on this computer (host): an API key is set as its variable, an SSH key is loaded into an ssh-agent for that command only, and neither shows in the output. generate makes a new SSH key and gives you its public key to add to a server or a site. With type login it instead makes a strong random password and saves it as a new Login, with no card and without showing it to you: use it when you create an account or change a password, then type it with fill. When changing a password, keep the old Login until the new password works. A Login's password can't be given to a shell command. The primary bot, in its own chat, sees every item and can also share (choose which bots get an item; bots null means every bot), update (title, url, username, variable, host) and delete, but uses only what is shared with it.", identity.join(", ")),
        "parameters": {
            "type": "object",
            "properties": {
                "action": { "type": "string", "enum": ["list", "ask", "fill", "ssh", "generate", "share", "update", "delete"] },
                "id": { "type": "string", "description": "The item's id from list" },
                "type": { "type": "string", "enum": types, "description": "For ask, default login. For generate, ssh_key (default) or login. With 1Password, use secure_note, identity or another listed category to let the user enter details privately. Never ask for them in chat." },
                "title": { "type": "string", "description": "With ask, generate or update: the name people know it by, such as Schoology or OpenAI" },
                "url": { "type": "string", "description": "With ask, update or generate for a login: a login's sign-in page, or an API key's service" },
                "username": { "type": "string", "description": "With ask: a username to suggest; with update: the new username; with generate for a login: the account's username" },
                "length": { "type": "integer", "minimum": vault::PASSWORD_LENGTHS.start(), "maximum": vault::PASSWORD_LENGTHS.end(), "description": "With generate for a login: the password's length, default 24. Set it only when the site has a limit" },
                "variable": { "type": "string", "description": "With ask or update for an API key: the environment variable a command reads it from, such as OPENAI_API_KEY" },
                "host": { "type": "string", "description": "With ask, generate or update for an SSH key: where it signs in, such as git@github.com" },
                "command": { "type": "string", "description": "With ssh, one command to run on the saved server, such as whoami. Omit ssh itself, connection options and credentials. Relative deletion targets are checked from the account's home even after cd. Requires this computer's terminal in your own chat." },
                "fields": {
                    "type": "array",
                    "description": "With fill: the fields to type into, in order",
                    "items": {
                        "type": "object",
                        "properties": {
                            "field": { "type": "string", "description": "username, password, code, or a field key from list. For a secure note use notes." },
                            "coordinate": { "type": "array", "items": { "type": "integer" }, "minItems": 2, "maxItems": 2, "description": "The field's point in the latest screenshot of the bots' computer" }
                        },
                        "required": ["field", "coordinate"]
                    }
                },
                "bots": {
                    "type": ["array", "null"],
                    "items": { "type": "string" },
                    "description": "With share: the bots that may use the item, or null for every bot"
                }
            },
            "required": ["action"]
        }
    })
}

/// A bot with Computer Use or a terminal may use the vault, in
/// its own chat and its scheduled jobs; rooms and threads between bots
/// never see it.
pub(super) fn offered(
    tools: &[Value],
    toolsets: &[String],
    own: bool,
    overrides: Option<&Value>,
) -> bool {
    let job = overrides.is_some_and(|o| o["job"].is_string());
    let uses = tools
        .iter()
        .any(|t| t["name"].as_str().is_some_and(|n| n == "computer_use"))
        || toolsets.iter().any(|t| t == "terminal");
    uses && ((own && overrides.is_none()) || job)
}

/// What a bot sees of an item.
fn listed(item: &Value, primary: bool) -> Value {
    let mut row = json!({"id": item["id"], "type": item["type"], "title": item["title"]});
    match item["type"].as_str().unwrap_or("login") {
        "login" => {
            row["site"] = item["site"].clone();
            #[cfg(unix)]
            if let Some(url) = item["url"].as_str()
                && let Ok((host, port)) = vault::ssh::address(url)
                && (item["site"] != host || port != 22)
            {
                row["ssh_host"] = json!(host);
                row["ssh_port"] = json!(port);
            }
            row["username"] = item["username"].clone();
            row["has_code"] = item["has_code"].clone();
        }
        "api_key" => {
            row["site"] = item["site"].clone();
            row["variable"] = item["variable"].clone();
        }
        "ssh_key" => {
            row["host"] = item["host"].clone();
            row["public_key"] = item["public_key"].clone();
        }
        _ => row["fields"] = item["fields"].clone(),
    }
    if item["details"].is_array() && !matches!(item["type"].as_str(), Some("ssh_key" | "api_key")) {
        row["details"] = item["details"].clone();
        if item["type"] == "secure_note" {
            row["fields"] = json!(["notes"]);
        }
    }
    if primary {
        row["bots"] = item["bots"].clone();
    }
    row
}

/// A command's keys while it runs: the SSH agent ends when the lease goes.
struct Lease {
    home: PathBuf,
    owner: String,
    /// The conversation the command runs in: Stop or closing it ends the lease.
    stored: String,
    _agent: Option<Agent>,
}

/// Ends every lease of a daemon home, and so every agent, as it stops.
pub(super) fn release_all(home: &Path) {
    leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, lease| lease.home != home);
}

/// Ends every lease of a conversation, on Stop or when it closes: Stop
/// cancels the extension's own release, so the daemon must not wait for it.
pub(super) fn release_conversation(stored: &str) {
    leases()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|_, lease| lease.stored != stored);
}
fn leases() -> &'static Mutex<HashMap<String, Lease>> {
    static LEASES: OnceLock<Mutex<HashMap<String, Lease>>> = OnceLock::new();
    LEASES.get_or_init(Default::default)
}

/// A command's SSH agent. The daemon holds the write end of its
/// supervisor's stdin: when it closes, as this is dropped or the daemon
/// ends in any way, a crash included, the supervisor kills the agent.
pub(super) struct Agent {
    // First, so it closes first.
    _pipe: tokio::process::ChildStdin,
    _supervisor: tokio::process::Child,
    _dir: tempfile::TempDir,
}

/// Holds ssh-agent until its stdin closes, then ends it. A plain shell, so
/// it works where ssh-agent is setgid and drops a parent-death signal.
const SUPERVISOR: &str = r#"command -v ssh-agent >/dev/null 2>&1 || exit 127
ssh-agent -D -t "$2" -a "$1" </dev/null >/dev/null 2>&1 &
agent=$!
read -r _ || true
kill "$agent" 2>/dev/null
wait "$agent" 2>/dev/null"#;

/// Starts an ssh-agent for one command, with the keys added from stdin so
/// they never touch a disk. OpenSSH's agent signs for the command and never
/// gives a key back; its keys also expire by themselves.
async fn agent(keys: &[Zeroizing<String>]) -> Result<(String, Agent)> {
    use tokio::io::AsyncWriteExt;
    let missing = |what: &str| {
        Error::new(
            5300,
            format!("OpenSSH's {what} isn't on this computer, so SSH keys can't be used here."),
        )
    };
    let dir = tempfile::Builder::new().prefix("hexbot-agent-").tempdir()?;
    // Owner only, whatever the umask.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(dir.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let socket = dir.path().join("agent.sock");
    let socket_text = socket.to_string_lossy().to_string();
    let mut supervisor = tokio::process::Command::new("/bin/sh")
        .args([
            "-c",
            SUPERVISOR,
            "hexbot-ssh-agent",
            &socket_text,
            &LEASE_MAX.as_secs().to_string(),
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| missing("ssh-agent"))?;
    let pipe = supervisor
        .stdin
        .take()
        .ok_or_else(|| Error::new(5300, "Hexbot couldn't start an SSH agent."))?;
    let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
    while !socket.exists() {
        if let Some(status) = supervisor.try_wait()? {
            return Err(if status.code() == Some(127) {
                missing("ssh-agent")
            } else {
                Error::new(5300, "Hexbot couldn't start an SSH agent.")
            });
        }
        if tokio::time::Instant::now() > deadline {
            return Err(Error::new(5300, "Hexbot couldn't start an SSH agent."));
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // From here, dropping this ends the agent.
    let agent = Agent {
        _pipe: pipe,
        _supervisor: supervisor,
        _dir: dir,
    };
    for key in keys {
        let mut add = tokio::process::Command::new("ssh-add")
            .args(["-q", "-"])
            .env("SSH_AUTH_SOCK", &socket)
            .env_remove("SSH_ASKPASS")
            .env_remove("DISPLAY")
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true)
            .spawn()
            .map_err(|_| missing("ssh-add"))?;
        if let Some(mut stdin) = add.stdin.take() {
            stdin.write_all(key.as_bytes()).await?;
        }
        let status = tokio::time::timeout(Duration::from_secs(10), add.wait())
            .await
            .map_err(|_| Error::new(5300, "Adding the SSH key took too long."))??;
        if !status.success() {
            return Err(Error::new(5300, "The SSH agent didn't take the key."));
        }
    }
    Ok((socket_text, agent))
}

/// Run blocking vault reads off the Tokio async worker threads so waiting on
/// the vault mutex can never stall an in-flight MCP write or Stop.
async fn vault_blocking<T: Send + 'static>(
    f: impl FnOnce() -> Result<T> + Send + 'static,
) -> Result<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| Error::new(5200, e.to_string()))?
}

impl Runtime {
    pub(super) async fn vault_tool(&self, s: &Arc<Live>, args: &Value) -> Result<Value> {
        if !s.tools.iter().any(|t| t["name"] == NAME) {
            return Err(Error::new(4210, "This tool is disabled for this section."));
        }
        let owner = s.owner.as_str();
        let (start_approval_epoch, start_desktop_epoch, admitted_item_epoch) = TOOL_CALL
            .try_with(|call| {
                (
                    call.approval_epoch,
                    call.desktop_epoch,
                    call.vault_item_epoch,
                )
            })
            .unwrap_or_else(|_| {
                (
                    crate::computers::approval_epoch(&self.home, &s.bot),
                    crate::computers::desktop_epoch(&self.home, &s.bot),
                    None,
                )
            });
        let settings = self.session_settings(s)?;
        let job = settings["job"].is_string();
        let primary = self.vault_primary(s, job)?;
        match required(args, "action")? {
            "list" => {
                let (home, owner_owned, filter_bot) = (
                    self.home.clone(),
                    s.owner.clone(),
                    (!primary).then(|| s.bot.clone()),
                );
                let items =
                    vault_blocking(move || vault::list(&home, &owner_owned, filter_bot.as_deref()))
                        .await?
                        .iter()
                        .map(|item| listed(item, primary))
                        .collect::<Vec<_>>();
                let empty = items.is_empty();
                let mut out = json!({"items": items});
                if vault::provider(&self.home, owner)? != "local" {
                    out["provider"] = json!("1Password");
                }
                if empty {
                    out["note"] = json!(
                        "Nothing saved yet. To sign in or use a key, call ask with its type now: the user types it into a secure card. Don't ask for it in the chat."
                    );
                }
                Ok(out)
            }
            "ask" => {
                if settings["canAsk"] == false || job {
                    return Err(Error::new(
                        4302,
                        "Nobody can answer a card here. Tell the user to add it in Settings, Vault.",
                    ));
                }
                let existing = match args["id"].as_str().filter(|id| !id.is_empty()) {
                    Some(id) => {
                        let (home, owner_owned, id_owned, bot_owned) = (
                            self.home.clone(),
                            s.owner.clone(),
                            id.to_owned(),
                            s.bot.clone(),
                        );
                        let item = vault_blocking(move || {
                            let item = vault::find(&home, &owner_owned, &id_owned)?;
                            if !primary && !vault::allowed(&item, &bot_owned) {
                                return Err(Error::new(
                                    4302,
                                    "That item isn't shared with you. Use one from list, or ask the user.",
                                ));
                            }
                            Ok(item)
                        })
                        .await?;
                        Some(item)
                    }
                    None => None,
                };
                let kind = match (&existing, args["type"].as_str()) {
                    (Some(item), _) => item["type"].as_str().unwrap_or("login").to_owned(),
                    (None, Some(kind)) => kind.to_owned(),
                    (None, None) => "login".to_owned(),
                };
                match kind.as_str() {
                    "login" => self.vault_ask_login(s, args, existing, primary).await,
                    "api_key" | "ssh_key" => {
                        self.vault_ask_key(s, args, &kind, existing, primary).await
                    }
                    kind if vault::card_type(kind) && existing.is_none() => {
                        let provider = vault::provider(&self.home, owner)?;
                        if provider == "local" {
                            return Err(Error::new(
                                4202,
                                if kind == "identity" {
                                    "Identities are added by the user in Settings, Vault. Tell them what you need."
                                } else {
                                    "Additional categories require 1Password."
                                },
                            ));
                        }
                        let title = required(args, "title")?;
                        let label = &vault::remote_types()[kind][1];
                        let request = json!({"tool":NAME,"toolCall":{"title":format!("Add {title} to your vault")},
                            "reason":"Enter the details in this card. The bot sees only the item name and field labels.",
                            "form":{"kind":"vault_secret","type":kind,"title":title,"category":label}});
                        let answer = self
                            .ask_native(s, request, true)
                            .await?
                            .ok_or_else(|| Error::new(4302, "The user closed the vault card."))?;
                        let typed: Value = serde_json::from_str(&answer).map_err(|_| {
                            after_agreeing(Error::new(4202, "The card sent no details."))
                        })?;
                        let mut values =
                            vault::card_fields(kind, typed["secret"].as_str().unwrap_or(""))
                                .map_err(after_agreeing)?;
                        let mut fields = json!({"provider":provider,"title":title,"type":kind,"notes":values.as_object_mut().unwrap().remove("notes").unwrap_or(json!(""))});
                        fields[if kind == "identity" {
                            "fields"
                        } else {
                            "values"
                        }] = values;
                        let item = vault::save_async(&self.home, owner, &fields)
                            .await
                            .map_err(after_agreeing)?;
                        self.vault_changed(owner);
                        Ok(listed(&item, false))
                    }
                    kind if vault::remote_types().get(kind).is_some() => Err(Error::new(
                        4202,
                        "Ask the user to manage this item in Settings, Vault. Additional categories require 1Password.",
                    )),
                    other => Err(Error::new(4202, format!("unknown type: {other}"))),
                }
            }
            #[cfg(unix)]
            "ssh" => {
                self.vault_ssh(s, args, &settings, admitted_item_epoch)
                    .await
            }
            #[cfg(not(unix))]
            "ssh" => Err(Error::new(
                4302,
                "SSH with a saved Login requires a macOS or Linux daemon.",
            )),
            "fill" => {
                {
                    // Using an item takes its grant, the primary bot's too:
                    // managing items is not using them. Capture the item's
                    // invalidation epoch before reading it so an edit committed
                    // between lookup and fill cannot become the new baseline.
                    let id = required(args, "id")?;
                    let start_item_epoch = admitted_item_epoch
                        .unwrap_or_else(|| crate::computers::vault_item_epoch(&self.home, id));
                    let (home, owner_owned, id_owned) =
                        (self.home.clone(), s.owner.clone(), id.to_owned());
                    let item =
                        vault_blocking(move || vault::find(&home, &owner_owned, &id_owned)).await?;
                    if !vault::allowed(&item, &s.bot) {
                        return Err(Error::new(
                            4302,
                            "That item isn't shared with you. Use one from list, or ask the user.",
                        ));
                    }
                    self.vault_fill(
                        s,
                        args,
                        item,
                        Some(s.bot.as_str()),
                        start_approval_epoch,
                        start_desktop_epoch,
                        start_item_epoch,
                    )
                    .await
                }
            }
            "generate" => {
                // A secret nobody asked for, in a job nobody watches, would sit
                // in the vault for every bot.
                if settings["canAsk"] == false || job {
                    return Err(Error::new(
                        4302,
                        "A scheduled job can't make passwords or keys. Tell the user what you need.",
                    ));
                }
                let title = args["title"]
                    .as_str()
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .ok_or_else(|| Error::new(4200, "missing parameter: title"))?;
                let login = match args["type"].as_str().unwrap_or("ssh_key") {
                    "login" => true,
                    "ssh_key" => false,
                    _ => {
                        return Err(Error::new(
                            4202,
                            "generate makes a login or an ssh_key. Use ask for other types.",
                        ));
                    }
                };
                let fields = if login {
                    let length = match &args["length"] {
                        Value::Null => vault::PASSWORD_LENGTH,
                        given => given
                            .as_u64()
                            .and_then(|n| usize::try_from(n).ok())
                            .filter(|n| vault::PASSWORD_LENGTHS.contains(n))
                            .ok_or_else(|| {
                                Error::new(4202, "length must be a whole number from 8 to 128")
                            })?,
                    };
                    json!({
                        "type": "login",
                        "title": title,
                        "url": args["url"].as_str().unwrap_or(""),
                        "username": args["username"].as_str().unwrap_or(""),
                        "password": vault::new_password(length).as_str(),
                    })
                } else {
                    json!({
                        "type": "ssh_key",
                        "title": title,
                        "host": args["host"].as_str().unwrap_or(""),
                        "private_key": vault::new_private_key(title)?.as_str(),
                    })
                };
                let item = vault::save_async_checked(
                    &self.home,
                    owner,
                    &fields,
                    self.vault_stop_check(s, "The vault action was stopped."),
                    self.vault_commit_notify(owner),
                )
                .await?;
                self.vault_icons_refresh(owner);
                if login {
                    let mut out = listed(&item, false);
                    out["note"] = json!(
                        "Saved with a new random password for all the user's bots. The account doesn't have it yet: type it into the sign-up or change-password form with fill."
                    );
                    return Ok(out);
                }
                Ok(json!({
                    "id": item["id"],
                    "title": item["title"],
                    "public_key": item["public_key"],
                    "fingerprint": item["fingerprint"],
                    "note": "Saved for all the user's bots. Add the public key where it signs in, then run commands with the bash tool's vault set to this id.",
                }))
            }
            "share" | "update" | "delete" => {
                if !primary {
                    return Err(Error::new(
                        4210,
                        "Only the primary bot manages the vault, from its own chat. The user can in Settings, Vault.",
                    ));
                }
                let id = required(args, "id")?;
                let (home, owner_owned, id_owned) =
                    (self.home.clone(), s.owner.clone(), id.to_owned());
                let item =
                    vault_blocking(move || vault::find(&home, &owner_owned, &id_owned)).await?;
                let title = item["title"].as_str().unwrap_or("this item").to_owned();
                let check_stop = self.vault_stop_check(s, "The vault action was stopped.");
                let on_commit = self.vault_commit_notify(owner);
                let result = match required(args, "action")? {
                    "share" => {
                        if args.get("bots").is_none() {
                            return Err(Error::new(4200, "missing parameter: bots"));
                        }
                        vault::save_async_checked(
                            &self.home,
                            owner,
                            &json!({"id": id, "bots": args["bots"]}),
                            check_stop,
                            on_commit,
                        )
                        .await?
                    }
                    "update" => {
                        let mut patch = json!({"id": id});
                        for key in ["title", "url", "username", "variable", "host"] {
                            if let Some(value) = args[key].as_str() {
                                patch[key] = json!(value);
                            }
                        }
                        vault::save_async_checked(&self.home, owner, &patch, check_stop, on_commit)
                            .await?
                    }
                    _ => {
                        let request = json!({
                            "tool": NAME,
                            "toolCall": {"title": format!("Delete {title} from your vault")},
                            "reason": "Deleting always asks.",
                        });
                        if !self.ask_approval(s, request, true).await? {
                            return Err(Error::new(
                                4302,
                                "The user said no. Leave it, and ask what they would like instead.",
                            ));
                        }
                        vault::delete_async_checked(&self.home, owner, id, check_stop, on_commit)
                            .await?;
                        return Ok(json!({"deleted": id}));
                    }
                };
                self.vault_icons_refresh(owner);
                Ok(listed(&result, true))
            }
            other => Err(Error::new(
                4202,
                format!("unknown action for {NAME}: {other}"),
            )),
        }
    }

    #[cfg(unix)]
    async fn vault_ssh(
        &self,
        s: &Arc<Live>,
        args: &Value,
        settings: &Value,
        admitted_epoch: Option<u64>,
    ) -> Result<Value> {
        use crate::machines::{HOST, TERMINAL};
        use vault::ssh;
        let id = required(args, "id")?;
        let command = required(args, "command")?;
        if command.trim().is_empty()
            || command.len() > 16 * 1024
            || command
                .chars()
                .any(|c| c.is_control() && !matches!(c, '\n' | '\t'))
        {
            return Err(Error::new(
                4202,
                "Give SSH a nonempty command of up to 16 KiB without control characters other than tabs and newlines.",
            ));
        }
        if ["host", "username", "url", "port", "password"]
            .iter()
            .any(|key| !args[key].is_null())
        {
            return Err(Error::new(
                4202,
                "Give ssh only the item id and the remote command. The address and username come from the saved item.",
            ));
        }
        let terminal = || crate::machines::has(&self.home, &s.bot, HOST, TERMINAL);
        if !s.own_chat
            || !chat_options(settings)
            || settings["canAsk"] == false
            || !settings["computers"]
                .as_array()
                .is_some_and(|list| list.iter().any(|c| c["id"] == HOST && c[TERMINAL] == true))
            || !terminal()?
        {
            return Err(Error::new(
                4302,
                "SSH with a saved password requires your own chat and access to this computer's terminal.",
            ));
        }
        let epoch =
            admitted_epoch.unwrap_or_else(|| crate::computers::vault_item_epoch(&self.home, id));
        let check_stop = self.vault_stop_check(
            s,
            "SSH was stopped. If the command started, it may still be running on the server. Check before running it again.",
        );
        let (home, owner, item, bot) = (
            self.home.clone(),
            s.owner.clone(),
            id.to_owned(),
            s.bot.clone(),
        );
        let shown = vault_blocking(move || ssh::target(&home, &owner, &item, &bot)).await?;
        check_stop()?;
        let card = json!({
            "tool": NAME,
            "toolCall": {"title": command},
            "reason": format!("Run this command as {} on {} over SSH (port {}) using the password from “{}”.", shown.username, shown.host, shown.port, shown.title),
        });
        if !self.ask_approval(s, card, true).await? {
            return Err(Error::new(4302, "The user declined the SSH command."));
        }
        // Re-read the login and its grant after the card. Keep the slow
        // provider and keyring reads out of the dispatch gate.
        check_stop()?;
        let stamp = vault::fill_stamp(&self.home, &s.owner)?;
        let (home, owner, item, bot) = (
            self.home.clone(),
            s.owner.clone(),
            id.to_owned(),
            s.bot.clone(),
        );
        let (mut ssh, _helper, password) = vault_blocking({
            let command = command.to_owned();
            move || {
                let password = ssh::password(&home, &owner, &item, &bot, &shown)?;
                let (ssh, helper) = ssh::prepare(&home, &owner, &shown, &command, &password)?;
                Ok((ssh, helper, password))
            }
        })
        .await?;
        let child = {
            let gate = crate::computers::dispatch_gate(&self.home);
            let _guard = gate.lock().await;
            if !terminal()?
                || crate::computers::vault_item_epoch(&self.home, id) != epoch
                || vault::fill_stamp(&self.home, &s.owner)? != stamp
            {
                return Err(Error::new(
                    4302,
                    "The login or access changed after approval. Request SSH again.",
                ));
            }
            let _critical = crate::computers::dispatch_critical(&self.home);
            check_stop()?;
            ssh.spawn()
                .map_err(|_| Error::new(5300, "Hexbot couldn't start OpenSSH on this computer."))?
        };
        drop(ssh); // Release the daemon's copy of the password pipe.
        let notify = crate::computers::stop_notify(&self.home);
        let stopped = async {
            loop {
                let changed = notify.notified();
                check_stop()?;
                let _ = tokio::time::timeout(Duration::from_millis(200), changed).await;
            }
        };
        tokio::select! {
            result = stopped => result,
            result = tokio::time::timeout(Duration::from_secs(120), ssh::run(child, &password)) => {
                result.map_err(|_| Error::new(5201, "SSH stopped after 120 seconds. The command may still be running on the server. Check before running it again."))?
            }
        }
    }

    fn vault_primary(&self, s: &Live, job: bool) -> Result<bool> {
        Ok(
            crate::catalog::primary_bot(&self.home, &s.owner)?.as_deref() == Some(s.bot.as_str())
                && !job
                && shows_visuals(&self.home, &s.stored)?,
        )
    }

    /// A replacement saves only onto the item the card showed, its secret
    /// included, and, for a bot asking with its own grant, only while it
    /// still has it. Read before the card shows, and the card is made from
    /// this read: a bot other than the primary one must have the item in it.
    async fn as_seen(&self, owner: &str, item: &Value, bot: &str, primary: bool) -> Result<Value> {
        let id = item["id"].as_str().unwrap_or("").to_owned();
        let (home, owner_owned) = (self.home.clone(), owner.to_owned());
        let seen = vault_blocking(move || vault::as_card_saw(&home, &owner_owned, &id)).await?;
        let allowed = vault::allowed(&seen, bot);
        if !primary && !allowed {
            return Err(Error::new(
                4302,
                "That item isn't shared with you. Use one from list, or ask the user.",
            ));
        }
        let mut out = json!({"seen": seen});
        if !primary || allowed {
            out["for_bot"] = json!(bot);
        }
        Ok(out)
    }

    async fn vault_ask_login(
        &self,
        s: &Live,
        args: &Value,
        existing: Option<Value>,
        primary: bool,
    ) -> Result<Value> {
        let owner = s.owner.as_str();
        // The card is made from the same read it saves against.
        let seen = match existing.as_ref() {
            Some(item) => Some(self.as_seen(owner, item, &s.bot, primary).await?),
            None => None,
        };
        let existing = seen.as_ref().map(|seen| seen["seen"].clone()).or(existing);
        let url = text_or(args, "url", existing.as_ref()).unwrap_or_default();
        let provider = vault::provider(&self.home, owner)?;
        let site = vault::host(&url).ok_or_else(|| {
            Error::new(4202, "url must be the sign-in page's http or https address")
        })?;
        let title = text_or(args, "title", existing.as_ref()).unwrap_or_else(|| site.clone());
        let username = text_or(args, "username", existing.as_ref()).unwrap_or_default();
        let request = json!({
            "tool": NAME,
            "toolCall": {"title": format!("Sign in to {title}")},
            "reason": "What you type is saved in your vault. The bot never sees it.",
            "form": {
                "kind": "sign_in",
                "title": title,
                "site": site,
                "url": url,
                "username": username,
                "update": existing.is_some(),
            },
        });
        // The apps show the closed card again from these first words (settled-cards.ts in apps/web).
        let Some(answer) = self.ask_native(s, request, true).await? else {
            return Err(Error::new(
                4302,
                "The user closed the sign-in card. Ask what they would like to do instead.",
            ));
        };
        let typed: Value = serde_json::from_str(&answer)
            .map_err(|_| after_agreeing(Error::new(5201, "The sign-in card sent no login.")))?;
        let mut fields = json!({
            "type": "login",
            "title": title,
            "url": url,
            "username": typed["username"].as_str().unwrap_or(""),
            "password": typed["password"].as_str().unwrap_or(""),
        });
        if let Some(login) = &existing {
            fields["id"] = login["id"].clone();
            if let Some(Value::Object(seen)) = &seen {
                fields.as_object_mut().unwrap().extend(seen.clone());
            }
        }
        fields["provider"] = json!(provider);
        let login = vault::save_async(&self.home, owner, &fields)
            .await
            .map_err(after_agreeing)?;
        self.vault_changed(owner);
        Ok(json!({
            "type": "login",
            "id": login["id"],
            "title": login["title"],
            "site": login["site"],
            "username": login["username"],
            "note": if existing.is_some() {
                "Saved; the bots that had it keep it. Now fill it into the sign-in form with fill."
            } else {
                "Saved for all the user's bots. Now fill it into the sign-in form with fill."
            },
        }))
    }

    /// The key card: the user pastes an API key or an SSH private key.
    async fn vault_ask_key(
        &self,
        s: &Live,
        args: &Value,
        kind: &str,
        existing: Option<Value>,
        primary: bool,
    ) -> Result<Value> {
        let owner = s.owner.as_str();
        // The card is made from the same read it saves against.
        let seen = match existing.as_ref() {
            Some(item) => Some(self.as_seen(owner, item, &s.bot, primary).await?),
            None => None,
        };
        let existing = seen.as_ref().map(|seen| seen["seen"].clone()).or(existing);
        let api = kind == "api_key";
        let url = text_or(args, "url", existing.as_ref()).unwrap_or_default();
        if api && !url.is_empty() && vault::host(&url).is_none() {
            return Err(Error::new(
                4202,
                "url must be the service's http or https address",
            ));
        }
        let site = vault::host(&url).unwrap_or_default();
        let title = text_or(args, "title", existing.as_ref())
            .or_else(|| (!site.is_empty()).then(|| site.clone()))
            .ok_or_else(|| Error::new(4200, "missing parameter: title"))?;
        let variable = if api {
            // Checked before the card, so the user never types a key for nothing.
            vault::variable(
                &text_or(args, "variable", existing.as_ref())
                    .unwrap_or_else(|| vault::default_variable(&title)),
            )?
        } else {
            String::new()
        };
        let host = text_or(args, "host", existing.as_ref()).unwrap_or_default();
        // So is an SSH key KeePassXC keeps where it can't be replaced here.
        if let Some(id) = existing.as_ref().and_then(|item| item["id"].as_str())
            && !api
        {
            let (home, owner_owned, id_owned) = (self.home.clone(), s.owner.clone(), id.to_owned());
            vault_blocking(move || vault::replaceable(&home, &owner_owned, &id_owned)).await?;
        }
        let provider = vault::provider(&self.home, owner)?;
        let noun = if api { "API key" } else { "SSH key" };
        let request = json!({
            "tool": NAME,
            "toolCall": {"title": format!("Add your {title} {noun}")},
            "reason": "What you paste is saved in your vault. The bot never sees it.",
            "form": {
                "kind": "vault_secret",
                "type": kind,
                "title": title,
                "site": site,
                "url": url,
                "variable": variable,
                "host": host,
                "update": existing.is_some(),
            },
        });
        // The apps show the closed card again from these first words (settled-cards.ts in apps/web).
        let Some(answer) = self.ask_native(s, request, true).await? else {
            return Err(Error::new(
                4302,
                if api {
                    "The user closed the API key card. Ask what they would like to do instead."
                } else {
                    "The user closed the SSH key card. Ask what they would like to do instead."
                },
            ));
        };
        let typed: Value = serde_json::from_str(&answer)
            .map_err(|_| after_agreeing(Error::new(5201, format!("The card sent no {noun}."))))?;
        // Checked trimmed on the card, saved trimmed here: the same value.
        let secret = typed["secret"].as_str().unwrap_or("").trim();
        let mut fields = if api {
            json!({"type": "api_key", "title": title, "url": url, "variable": variable, "key": secret})
        } else {
            json!({
                "type": "ssh_key",
                "title": title,
                "host": host,
                "private_key": secret,
                "passphrase": typed["passphrase"].as_str().unwrap_or(""),
            })
        };
        if let Some(item) = &existing {
            fields["id"] = item["id"].clone();
            fields.as_object_mut().unwrap().remove("type");
            if let Some(Value::Object(seen)) = &seen {
                fields.as_object_mut().unwrap().extend(seen.clone());
            }
        }
        // The failure names the key, so the apps bring back this card, not a sign-in card.
        fields["provider"] = json!(provider);
        let item = vault::save_async(&self.home, owner, &fields)
            .await
            .map_err(|mut error| {
                error.message = format!("{noun}: {}", error.message);
                after_agreeing(error)
            })?;
        self.vault_changed(owner);
        let mut out = listed(&item, false);
        out["note"] = json!(if existing.is_some() {
            "Saved; the bots that had it keep it. Run your command with the bash tool's vault set to this id."
        } else {
            "Saved for all the user's bots. Run your command with the bash tool's vault set to this id."
        });
        Ok(out)
    }

    #[allow(clippy::too_many_arguments)]
    async fn vault_fill(
        &self,
        s: &Arc<Live>,
        args: &Value,
        item: Value,
        bot: Option<&str>,
        start_approval_epoch: (u64, u64),
        start_desktop_epoch: (u64, u64),
        start_item_epoch: u64,
    ) -> Result<Value> {
        let id = item["id"].as_str().unwrap_or("");
        // Typing runs on past this call when Stop drops it, so what Stop
        // changes is noted at admission and checked lock-free before each
        // action, as a lease is.
        let (epoch, intent_epoch, dialog_cancelled) = TOOL_CALL
            .try_with(|call| {
                (
                    call.stop_epoch,
                    call.stop_intent_epoch,
                    Some(call.dialog_cancelled.clone()),
                )
            })
            .unwrap_or_else(|_| {
                (
                    s.stop_epoch_atomic.load(Ordering::Acquire),
                    s.stop_intent_epoch_atomic.load(Ordering::Acquire),
                    None,
                )
            });
        let identity = item["type"] == "identity"
            || (item["details"].is_array()
                && !matches!(item["type"].as_str(), Some("login" | "ssh_key" | "api_key")));
        if !identity && item["type"] != "login" {
            return Err(Error::new(
                4202,
                "Only logins and identities are typed into pages. Give API keys and SSH keys to a command with the bash tool's vault.",
            ));
        }
        let fields = args["fields"]
            .as_array()
            .filter(|f| !f.is_empty() && f.len() <= 12)
            .ok_or_else(|| Error::new(4202, "fields must list one to twelve fields"))?;
        // Typed on the bots' computer only: its browser was retired.
        // [x, y] in whole pixels, checked before anyone is asked.
        let point = |f: &Value| {
            f["coordinate"].as_array().is_some_and(|c| {
                c.len() == 2 && c.iter().all(|n| n.as_i64().is_some_and(|n| n >= 0))
            })
        };
        if !fields.iter().all(point) {
            return Err(Error::new(
                4202,
                "Give each field's coordinate from the latest screenshot of the bots' computer.",
            ));
        }
        if cfg!(not(unix)) {
            return Err(Error::new(
                4302,
                crate::connectors::WINDOWS_CHECKED_MCP_UNAVAILABLE,
            ));
        }
        // Read when typed: a one-time code read before a wait expires.
        // Each read checks again, in the same read, that the item is still
        // this bot's: the user may take it away while the card waits.
        let names = fields
            .iter()
            .map(|f| required(f, "field").map(str::to_owned))
            .collect::<Result<Vec<_>>>()?;
        // A field the item lacks fails before anyone is asked. The card is
        // made from this read, and the item must be the same when typed.
        let shown = {
            let (home, owner_owned, id_owned, bot_owned, names_owned) = (
                self.home.clone(),
                s.owner.clone(),
                id.to_owned(),
                bot.map(str::to_owned),
                names.clone(),
            );
            vault_blocking(move || {
                let refs = names_owned.iter().map(String::as_str).collect::<Vec<_>>();
                vault::fill_values(&home, &owner_owned, &id_owned, bot_owned.as_deref(), &refs)
            })
            .await?
        };
        let (asked_about, title) = (shown.revision, shown.title);
        let typed = fields
            .iter()
            .filter_map(|f| f["field"].as_str())
            .map(|f| f.replace('_', " "))
            .collect::<Vec<_>>()
            .join(" and ");
        // Only on a bots' computer this conversation started with, as
        // computer_use (a grant given mid-turn waits), and one the bot still
        // has now, before anyone is asked.
        let frozen = self.frozen_computers(s)?;
        if !frozen.as_array().is_some_and(|list| {
            list.iter()
                .any(|c| c["id"] == crate::machines::VM && c[crate::machines::DESKTOP] == true)
        }) || !crate::machines::has(
            &self.home,
            &s.bot,
            crate::machines::VM,
            crate::machines::DESKTOP,
        )? {
            return Err(Error::new(
                4302,
                "You can't use the bots' computer's desktop in this conversation. Your Computers list says what you may use.",
            ));
        }
        // The daemon can't see which site the computer shows.
        let request = if identity {
            json!({
                "tool": NAME,
                "toolCall": {"title": format!("Type your {typed} from {title}")},
                // The field shows what was typed, so a later screenshot can.
                "reason": "Hexbot can't check which site the computer shows. Look at it before you allow this. What is typed stays visible there, so the bot can see it in a later screenshot.",
            })
        } else {
            json!({
                "tool": NAME,
                "toolCall": {"title": format!("Type your {title} {typed} on the bots' computer")},
                "reason": "Hexbot can't check which site the computer shows. Look at it before you allow this.",
            })
        };
        // One read decides: in Auto and Bypass no card (so scheduled jobs
        // can fill too), and the mode is checked again before each field is
        // typed; in Manual the card always shows.
        let unprompted = matches!(
            self.session_settings(s)?["approvalMode"].as_str(),
            Some("smart" | "off")
        );
        let inherits_global = db::open(&self.home)?
            .query_row(
                "SELECT approval_mode FROM bots WHERE name=?",
                [&s.bot],
                |r| r.get::<_, Option<String>>(0),
            )
            .optional()?
            .flatten()
            .is_none_or(|m| m == "inherit");
        if !unprompted && !self.ask_approval(s, request, true).await? {
            return Err(Error::new(
                4302,
                "The user said no. Ask what they would like instead.",
            ));
        }
        // Read again once the computer is free to type: the grant is checked
        // then, and a one-time code is current.
        let points = fields
            .iter()
            .map(|f| f["coordinate"].clone())
            .collect::<Vec<_>>();
        // Slow vault read (OS keyring lookup + KDBX decrypt) runs outside
        // dispatch_gate before each click/type so it never delays Stop for
        // unrelated bots, while recording the vault file's metadata stamp so
        // `still_allowed` can recheck for external KeePassXC saves under
        // dispatch_gate in microseconds without touching the OS keyring.
        let verified_stamp: Arc<Mutex<(Option<vault::FileStamp>, Option<vault::FileStamp>)>> =
            Arc::default();
        let before_gate: crate::computers::Check = {
            let (home, owner) = (self.home.clone(), s.owner.clone());
            let (id, bot, asked_about) =
                (id.to_owned(), bot.map(str::to_owned), asked_about.clone());
            let verified_stamp = verified_stamp.clone();
            Arc::new(move || {
                // Capture metadata before reading so a concurrent KeePassXC
                // write during decryption leaves a mismatch at dispatch_gate.
                let stamp = vault::fill_stamp(&home, &owner)?;
                let now = vault::fill_values(&home, &owner, &id, bot.as_deref(), &[])?;
                if now.revision != asked_about {
                    return Err(Error::new(
                        4209,
                        "The item changed before this was typed. Call fill again.",
                    ));
                }
                *verified_stamp.lock().unwrap() = stamp;
                Ok(())
            })
        };
        // Policy/grant/stamp check under `dispatch_gate` (outside
        // `dispatch_critical` so SQLite/filesystem reads never delay Stop in
        // unrelated conversations). File stamp runs last, immediately before
        // entering the write loop.
        let still_policy: crate::computers::Check = {
            let (home, owner, stored) = (self.home.clone(), s.owner.clone(), s.stored.clone());
            let id = id.to_owned();
            let bot_name = s.bot.clone();
            let verified_stamp = verified_stamp.clone();
            Arc::new(move || {
                if crate::computers::desktop_epoch(&home, &bot_name) != start_desktop_epoch {
                    return Err(Error::new(
                        4302,
                        "Access to the bots' computer changed before this was typed. Call fill again.",
                    ));
                }
                if unprompted {
                    if !matches!(
                        crate::runtime::approval_mode_at(&home, &owner, &stored)?.as_str(),
                        "smart" | "off"
                    ) {
                        return Err(Error::new(
                            4302,
                            "The user switched to Manual mode before this was typed. Call fill again so they can allow it.",
                        ));
                    }
                    let (now_global, now_bot) = crate::computers::approval_epoch(&home, &bot_name);
                    if now_bot != start_approval_epoch.1
                        || (inherits_global && now_global != start_approval_epoch.0)
                    {
                        return Err(Error::new(
                            4302,
                            "The approval mode changed before this was typed. Call fill again.",
                        ));
                    }
                }
                // Check the Vault file stamp and item epoch last, immediately
                // before the write loop, so an external KeePassXC save during
                // the policy reads above prevents typing the old value.
                let expected = *verified_stamp.lock().unwrap();
                if (expected.0.is_none() && expected.1.is_none())
                    || vault::fill_stamp(&home, &owner)? != expected
                    || crate::computers::vault_item_epoch(&home, &id) != start_item_epoch
                {
                    return Err(Error::new(
                        4209,
                        "The item changed before this was typed. Call fill again.",
                    ));
                }
                Ok(())
            })
        };
        // Pure lock-free Stop check reserved for `dispatch_critical` right
        // before every write chunk until the complete JSON-RPC line is sent:
        // never acquires `Live::state` (which SQLite prompt staging may hold).
        let still_stop: crate::computers::Check = {
            let live = s.clone();
            let dialog_cancelled = dialog_cancelled.clone();
            Arc::new(move || {
                if live.is_stopped_lockfree(epoch, intent_epoch, dialog_cancelled.as_deref()) {
                    return Err(Error::new(5201, "The fill was stopped."));
                }
                Ok(())
            })
        };
        let fresh = {
            let (home, owner_owned, stored, id_owned, bot_owned, names_owned) = (
                self.home.clone(),
                s.owner.clone(),
                s.stored.clone(),
                id.to_owned(),
                bot.map(str::to_owned),
                names,
            );
            let live = s.clone();
            let dialog_cancelled = dialog_cancelled.clone();
            move || {
                let refs = names_owned.iter().map(String::as_str).collect::<Vec<_>>();
                let now = vault::fill_values(
                    &home,
                    &owner_owned,
                    &id_owned,
                    bot_owned.as_deref(),
                    &refs,
                )?;
                if now.revision != asked_about
                    || crate::computers::vault_item_epoch(&home, &id_owned) != start_item_epoch
                {
                    return Err(Error::new(
                        4209,
                        "The item changed before this was typed. Call fill again.",
                    ));
                }
                if crate::computers::desktop_epoch(&home, &live.bot) != start_desktop_epoch {
                    return Err(Error::new(
                        4302,
                        "Access to the bots' computer changed before this was typed. Call fill again.",
                    ));
                }
                if unprompted {
                    if !matches!(
                        crate::runtime::approval_mode_at(&home, &owner_owned, &stored)?.as_str(),
                        "smart" | "off"
                    ) {
                        return Err(Error::new(
                            4302,
                            "The user switched to Manual mode before this was typed. Call fill again so they can allow it.",
                        ));
                    }
                    let (now_global, now_bot) = crate::computers::approval_epoch(&home, &live.bot);
                    if now_bot != start_approval_epoch.1
                        || (inherits_global && now_global != start_approval_epoch.0)
                    {
                        return Err(Error::new(
                            4302,
                            "The approval mode changed before this was typed. Call fill again.",
                        ));
                    }
                }
                if live.is_stopped_lockfree(epoch, intent_epoch, dialog_cancelled.as_deref()) {
                    return Err(Error::new(5201, "The fill was stopped."));
                }
                Ok(now.values)
            }
        };
        crate::native_tools::computer_fill(
            &self.home,
            &s.bot,
            &points,
            fresh,
            before_gate,
            still_policy,
            still_stop,
        )
        .await?;
        Ok(json!({"filled": typed, "item": title}))
    }

    /// The keys a command the bot runs on this computer gets. With `check`,
    /// only whether it may, the items as the approval names them, and their
    /// revisions; without, the keys, only if nothing changed since.
    pub(super) async fn vault_lease(&self, s: &Arc<Live>, args: &Value) -> Result<Value> {
        if !s.tools.iter().any(|t| t["name"] == NAME) {
            return Err(Error::new(
                4302,
                "You can't use the vault in this conversation.",
            ));
        }
        let computer = args["computer"].as_str().unwrap_or(crate::machines::HOST);
        if computer != crate::machines::HOST {
            return Err(Error::new(
                4302,
                "Saved keys can be given only to commands on this computer (host) for now. Run the command there.",
            ));
        }
        let ids = args["ids"]
            .as_array()
            .filter(|ids| !ids.is_empty() && ids.len() <= 8)
            .ok_or_else(|| Error::new(4202, "vault must list one to eight item ids"))?
            .iter()
            .map(|id| {
                id.as_str()
                    .ok_or_else(|| Error::new(4202, "vault must list item ids"))
            })
            .collect::<Result<Vec<_>>>()?;
        // Using a key takes its grant, the primary bot's too: managing the
        // vault is not using what is in it.
        let bot = Some(s.bot.as_str());
        let check = args["check"] == true;
        // Stop or close from admission on ends what this would hand over.
        let epoch = TOOL_CALL
            .try_with(|call| call.stop_epoch)
            .unwrap_or_else(|_| s.state.lock().unwrap().stop_epoch);
        // Opening an SSH key can take a moment: off the async workers.
        let read = |secrets: bool| {
            let (home, owner) = (self.home.clone(), s.owner.clone());
            let (ids, bot) = (
                ids.iter().map(|id| (*id).to_owned()).collect::<Vec<_>>(),
                bot.map(str::to_owned),
            );
            tokio::task::spawn_blocking(move || {
                let ids = ids.iter().map(String::as_str).collect::<Vec<_>>();
                vault::command_items(&home, &owner, &ids, bot.as_deref(), secrets)
            })
        };
        let items = read(!check)
            .await
            .map_err(|e| Error::new(5200, e.to_string()))??;
        if check {
            return Ok(json!({
                "titles": items.iter().map(|i| i.label.clone()).collect::<Vec<_>>(),
                "revisions": ids
                    .iter()
                    .zip(&items)
                    .map(|(id, i)| ((*id).to_owned(), json!(i.revision)))
                    .collect::<serde_json::Map<_, _>>(),
            }));
        }
        let mut env = serde_json::Map::new();
        let mut blank = vec![];
        let mut keys = vec![];
        for (id, item) in ids.iter().zip(items) {
            // A key replaced since the approval is not the one that was allowed.
            if args["revisions"].get(*id).and_then(Value::as_str) != Some(item.revision.as_str()) {
                return Err(Error::new(
                    4302,
                    format!(
                        "{} changed after the command was allowed. Run it again.",
                        item.title
                    ),
                ));
            }
            match item.secret {
                Some(CommandSecret::Env { variable, value }) => {
                    blank.push(json!(value.as_str()));
                    env.insert(variable, json!(value.as_str()));
                }
                Some(CommandSecret::Ssh { private_key }) => keys.push(private_key),
                None => {}
            }
        }
        let agent = if keys.is_empty() {
            None
        } else {
            let (socket, agent) = agent(&keys).await?;
            // Starting the agent takes a moment: a key taken away or
            // replaced meanwhile is not handed over.
            let now = read(false)
                .await
                .map_err(|e| Error::new(5200, e.to_string()))??;
            if ids.iter().zip(&now).any(|(id, item)| {
                args["revisions"].get(*id).and_then(Value::as_str) != Some(item.revision.as_str())
            }) {
                return Err(Error::new(
                    4302,
                    "A key changed after the command was allowed. Run it again.",
                ));
            }
            env.insert("SSH_AUTH_SOCK".into(), json!(socket));
            Some(agent)
        };
        let lease = common::id();
        {
            // Registered under the conversation's state, so a Stop or close
            // that came while the agent started finds nothing to miss: the
            // agent is dropped, and killed, here instead.
            // So does a request the extension no longer waits for: Stop
            // cancels it, even one admitted before this read the epoch.
            let dialog = TOOL_CALL.try_with(|call| call.dialog.clone()).ok();
            let state = s.state.lock().unwrap();
            if state.stop_epoch != epoch
                || state.dialogs_cancelled()
                || dialog.is_some_and(|dialog| !state.tool_dialogs.contains(&dialog))
                || self.stopping.load(Ordering::Acquire)
            {
                return Err(Error::new(5201, "The command was stopped."));
            }
            leases().lock().unwrap().insert(
                lease.clone(),
                Lease {
                    home: self.home.clone(),
                    owner: s.owner.clone(),
                    stored: s.stored.clone(),
                    _agent: agent,
                },
            );
        }
        // However the conversation ends (Stop, close, its process exiting or
        // the daemon stopping), the lease goes with it, and after four hours
        // whatever happens.
        let watched = Arc::downgrade(s);
        let held = lease.clone();
        tokio::spawn(async move {
            let deadline = tokio::time::Instant::now() + LEASE_MAX;
            loop {
                tokio::time::sleep(Duration::from_millis(250)).await;
                let ended = match watched.upgrade() {
                    Some(s) => {
                        let state = s.state.lock().unwrap();
                        state.closed || state.stop_epoch != epoch
                    }
                    None => true,
                };
                let mut leases = leases().lock().unwrap();
                if !leases.contains_key(&held) {
                    break;
                }
                if ended || tokio::time::Instant::now() >= deadline {
                    leases.remove(&held);
                    break;
                }
            }
        });
        Ok(json!({"lease": lease, "env": env, "blank": blank}))
    }

    pub(super) fn vault_release(&self, s: &Live, args: &Value) -> Result<Value> {
        let lease = required(args, "lease")?;
        let mut leases = leases().lock().unwrap();
        if leases.get(lease).is_some_and(|l| l.owner == s.owner) {
            leases.remove(lease);
        }
        Ok(json!({"released": true}))
    }

    fn vault_stop_check(&self, s: &Arc<Live>, message: &'static str) -> crate::computers::Check {
        let (epoch, intent_epoch, dialog_cancelled) = TOOL_CALL
            .try_with(|call| {
                (
                    call.stop_epoch,
                    call.stop_intent_epoch,
                    Some(call.dialog_cancelled.clone()),
                )
            })
            .unwrap_or_else(|_| {
                (
                    s.stop_epoch_atomic.load(Ordering::Acquire),
                    s.stop_intent_epoch_atomic.load(Ordering::Acquire),
                    None,
                )
            });
        let live = s.clone();
        Arc::new(move || {
            if live.is_stopped_lockfree(epoch, intent_epoch, dialog_cancelled.as_deref()) {
                return Err(Error::new(5201, message));
            }
            Ok(())
        })
    }

    fn vault_commit_notify(&self, owner: &str) -> impl FnOnce() + Send + 'static {
        let events = self.events.clone();
        let who = owner.to_owned();
        move || vault::changed(&events, &who)
    }

    fn vault_icons_refresh(&self, owner: &str) {
        let (events, who) = (self.events.clone(), owner.to_owned());
        crate::vault_icons::look_for(
            &self.home,
            owner,
            Arc::new(move || vault::changed(&events, &who)),
        );
    }

    fn vault_changed(&self, owner: &str) {
        vault::changed(&self.events, owner);
        self.vault_icons_refresh(owner);
    }
}

/// A trimmed text argument, or the saved item's.
fn text_or(args: &Value, key: &str, existing: Option<&Value>) -> Option<String> {
    args[key]
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            existing
                .and_then(|l| l[key].as_str())
                .filter(|t| !t.is_empty())
                .map(str::to_owned)
        })
}

#[cfg(test)]
pub(super) fn lease_held(lease: &str) -> bool {
    leases().lock().unwrap().contains_key(lease)
}

#[cfg(test)]
mod agent_tests {
    use super::*;

    #[tokio::test]
    async fn an_agent_ends_when_the_daemon_side_of_its_pipe_closes() {
        if std::process::Command::new("ssh-agent")
            .arg("-h")
            .stderr(Stdio::null())
            .status()
            .is_err()
        {
            eprintln!("skipped: no ssh-agent here");
            return;
        }
        let key = vault::new_private_key("crash").unwrap();
        let (socket, agent) = agent(&[key]).await.unwrap();
        let Agent {
            _pipe,
            mut _supervisor,
            _dir,
        } = agent;
        // As when the daemon dies without running any of its own cleanup.
        drop(_pipe);
        let status = tokio::time::timeout(Duration::from_secs(10), _supervisor.wait())
            .await
            .expect("the supervisor ends")
            .unwrap();
        assert!(status.success() || status.code().is_some());
        let listed = std::process::Command::new("ssh-add")
            .arg("-L")
            .env("SSH_AUTH_SOCK", &socket)
            .output()
            .unwrap();
        assert!(!listed.status.success(), "nothing answers on the socket");
    }
}
