//! Vault: a dedicated 1Password vault when connected, otherwise one KeePass (KDBX 4) file per user, `users/<id>/vault/vault.kdbx`,
//! holding logins, API keys, SSH keys and identities. Its key is a random
//! 256-bit secret kept in the OS keychain (the macOS Keychain, or the Secret
//! Service on Linux), or, where there is none, in `users/<id>/vault/vault.key`,
//! readable by its owner only. Both, and the temporary files written on the
//! way, stay in that one folder, which bots' shells can't read. The key is the
//! vault's KeePass password, so KeePassXC and other KeePass apps open it too.
//!
//! Items keep to KeePass conventions so those apps show them as they are: a
//! login's fields are the standard ones, an API key is the entry's password,
//! an SSH key is an attachment with KeePassXC's `KeeAgent.settings` beside it
//! and its passphrase as the password, an identity's fields are named string
//! fields, and a site's icon is the entry's custom icon (`vault_icons.rs`).
//! The item's type is `hexbot.type` in the entry's custom data; an entry
//! without one is a login, or an SSH key when KeePassXC's settings are there.
//!
//! Bots never read a secret. They list items (title, site, username, a key's
//! variable, an SSH key's public half, the names of an identity's fields),
//! ask the user for a new login or key through a card, have the daemon type
//! a login's or an identity's fields into a page, and run a command with an
//! API key in its environment or an SSH key in an agent (`runtime_vault.rs`).
//! Each item names the bots that may use it in its custom data; no list
//! means every bot.
//!
//! Vaults made before the rename live in `users/<id>/passwords/` with their
//! key in the `hexbot-passwords` keychain item; the first use moves both.
mod onepassword;
#[cfg(unix)]
pub(crate) mod ssh;
use crate::{Error, Result, common, db};
use keepass::{
    Database, DatabaseKey,
    config::{DatabaseConfig, KdfConfig},
    db::{CustomDataItem, CustomDataValue, EntryId, Icon, fields},
};
use onepassword::Remote;
pub(crate) use onepassword::provider;
pub(crate) use onepassword::types as remote_types;
use serde_json::{Value, json};
use std::{
    io::Write,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{Mutex, MutexGuard, OnceLock},
    time::{Duration, Instant},
};
use zeroize::Zeroizing;

/// Entry custom data: the bots that may use an item, as a JSON array.
const BOTS: &str = "hexbot.bots";
/// Entry custom data: the item's type.
const TYPE: &str = "hexbot.type";
/// Entry custom data: the site an icon was last looked for, and when.
const ICON_CHECK: &str = "hexbot.icon";
/// The keychain item's service name, and the one vaults had before.
const SERVICE: &str = "hexbot-vault";
const LEGACY_SERVICE: &str = "hexbot-passwords";
const LABEL: &str = "Hexbot vault";
pub(crate) const MAX_FIELD: usize = 4096;
/// A private key in OpenSSH's format: RSA 16384 is about 12 KB.
pub(crate) const MAX_KEY: usize = 32 * 1024;
/// The most bcrypt rounds a passphrase-protected key may take to open.
const MAX_KDF_ROUNDS: u32 = 128;

/// KeePassXC's SSH agent settings, an attachment beside the key.
const KEEAGENT: &str = "KeeAgent.settings";
/// An API key's environment variable, a string field KeePass apps show.
const VARIABLE: &str = "Variable";
/// An SSH key's host and public half.
const HOST: &str = "Host";
const PUBLIC_KEY: &str = "Public key";

/// An identity's fields: key, the KeePass field it is kept in, and whether
/// it is kept protected.
pub const IDENTITY: &[(&str, &str, bool)] = &[
    ("name", "Full name", false),
    ("email", "Email", false),
    ("phone", "Phone", false),
    ("company", "Company", false),
    ("address1", "Address", false),
    ("address2", "Address line 2", false),
    ("city", "City", false),
    ("region", "State or region", false),
    ("postcode", "Postal code", false),
    ("country", "Country", false),
    ("birthday", "Birthday", true),
    ("passport", "Passport number", true),
    ("license", "Driver's license number", true),
    ("national_id", "ID number", true),
];

/// What an item is.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum Kind {
    Login,
    ApiKey,
    SshKey,
    Identity,
}
impl Kind {
    pub fn name(self) -> &'static str {
        match self {
            Kind::Login => "login",
            Kind::ApiKey => "api_key",
            Kind::SshKey => "ssh_key",
            Kind::Identity => "identity",
        }
    }
    pub fn parse(name: &str) -> Result<Kind> {
        Ok(match name {
            "login" => Kind::Login,
            "api_key" => Kind::ApiKey,
            "ssh_key" => Kind::SshKey,
            "identity" => Kind::Identity,
            other => {
                return Err(Error::new(
                    4202,
                    format!("unknown type: {other}. Use login, api_key, ssh_key or identity."),
                ));
            }
        })
    }
    /// The type as a sentence names it mid-way: "login", "API key".
    fn named(self) -> &'static str {
        match self {
            Kind::Login => "login",
            Kind::ApiKey => "API key",
            Kind::SshKey => "SSH key",
            Kind::Identity => "identity",
        }
    }
    fn noun(self) -> &'static str {
        match self {
            Kind::Login => "Login",
            Kind::ApiKey => "API key",
            Kind::SshKey => "SSH key",
            Kind::Identity => "Identity",
        }
    }
}

/// Where a vault's key lives.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Store {
    Keychain,
    SecretService,
    File,
}
impl Store {
    fn name(self) -> &'static str {
        match self {
            Store::Keychain => "keychain",
            Store::SecretService => "secret_service",
            Store::File => "file",
        }
    }
}

/// The OS store this platform tries first. `HEXBOT_PASSWORD_KEY_STORE=file`
/// skips it (the name is from when the vault was Passwords, kept so existing
/// setups keep working); tests never touch the user's keychain.
fn os_store() -> Option<Store> {
    if cfg!(test) || std::env::var("HEXBOT_PASSWORD_KEY_STORE").as_deref() == Ok("file") {
        return None;
    }
    if cfg!(target_os = "macos") {
        Some(Store::Keychain)
    } else if cfg!(target_os = "linux") {
        Some(Store::SecretService)
    } else {
        None
    }
}

fn dir(home: &Path, owner: &str) -> Result<PathBuf> {
    common::identifier(owner)?;
    Ok(home.join("users").join(owner).join("vault"))
}
fn legacy_dir(home: &Path, owner: &str) -> Result<PathBuf> {
    common::identifier(owner)?;
    Ok(home.join("users").join(owner).join("passwords"))
}
/// The folder for the vault, its key and their temporary files, owner only.
fn private_dir(home: &Path, owner: &str) -> Result<()> {
    let dir = dir(home, owner)?;
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
fn vault_path(home: &Path, owner: &str) -> Result<PathBuf> {
    Ok(dir(home, owner)?.join("vault.kdbx"))
}
/// Fast filesystem fingerprint of the user's vault file (`len`, `modified`,
/// and Unix `dev`/`ino`/`ctime`) checked under `dispatch_gate` to detect
/// out-of-process edits (such as KeePassXC) without touching the OS keyring or
/// decrypting KDBX.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct FileStamp {
    len: u64,
    modified: Option<std::time::SystemTime>,
    #[cfg(unix)]
    dev: u64,
    #[cfg(unix)]
    ino: u64,
    #[cfg(unix)]
    ctime: i64,
    #[cfg(unix)]
    ctime_nsec: i64,
}
pub fn file_stamp(home: &Path, owner: &str) -> Result<Option<FileStamp>> {
    stamp(&vault_path(home, owner)?)
}
pub(crate) fn fill_stamp(
    home: &Path,
    owner: &str,
) -> Result<(Option<FileStamp>, Option<FileStamp>)> {
    Ok((
        file_stamp(home, owner)?,
        stamp(&onepassword::path(home, owner)?)?,
    ))
}
fn stamp(path: &Path) -> Result<Option<FileStamp>> {
    match std::fs::metadata(path) {
        Ok(meta) => {
            #[cfg(unix)]
            let (dev, ino, ctime, ctime_nsec) = {
                use std::os::unix::fs::MetadataExt;
                (meta.dev(), meta.ino(), meta.ctime(), meta.ctime_nsec())
            };
            Ok(Some(FileStamp {
                len: meta.len(),
                modified: meta.modified().ok(),
                #[cfg(unix)]
                dev,
                #[cfg(unix)]
                ino,
                #[cfg(unix)]
                ctime,
                #[cfg(unix)]
                ctime_nsec,
            }))
        }
        Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(err) => Err(err.into()),
    }
}
fn key_path(home: &Path, owner: &str) -> Result<PathBuf> {
    Ok(dir(home, owner)?.join("vault.key"))
}

/// Whether a vault from before the rename may move now. Not while a daemon
/// update is on trial: a build rolled back after the move would no longer
/// find its vault.
static MOVE_HELD: Mutex<Vec<PathBuf>> = Mutex::new(Vec::new());

/// The home as the hold names it, however it was spelled.
fn held_name(home: &Path) -> PathBuf {
    std::fs::canonicalize(home).unwrap_or_else(|_| home.to_owned())
}

/// Holds the move for this daemon home until [allow_move], for an update
/// on trial.
pub fn hold_move(home: &Path) {
    let name = held_name(home);
    let mut held = MOVE_HELD.lock().unwrap_or_else(|e| e.into_inner());
    if !held.contains(&name) {
        held.push(name);
    }
}
/// The update was kept: a vault from before the rename moves on first use.
pub fn allow_move(home: &Path) {
    let name = held_name(home);
    MOVE_HELD
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .retain(|held| *held != name);
}

/// Moves a vault from before the rename into `vault/`: the old folder moves
/// aside to `vault/.moving` in one rename, then the key and the vault move
/// into place, so a stop part way is finished next time and nothing that
/// differs is ever deleted.
fn migrate(home: &Path, owner: &str) -> Result<()> {
    let old = legacy_dir(home, owner)?;
    // Where the old folder waits while it moves: a fixed name, so a move
    // stopped part way (a crash, a full disk) is found and finished.
    let staged = dir(home, owner)?.join(".moving");
    if !old.exists() && !staged.exists() {
        return Ok(());
    }
    // Refused, not skipped: an empty vault here would hide the saved one,
    // and a deleted bot's name stays reserved until this works.
    if MOVE_HELD
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .contains(&held_name(home))
    {
        return Err(Error::new(
            5300,
            "Your vault moves once this update has started. Try again in a moment.",
        ));
    }
    private_dir(home, owner)?;
    let keep = |folder: &Path| -> Result<()> {
        let kept = dir(home, owner)?.join(format!(
            "passwords-{}-{}",
            chrono::Utc::now().format("%Y%m%d%H%M%S"),
            &uuid::Uuid::new_v4().simple().to_string()[..8]
        ));
        std::fs::rename(folder, kept)?;
        Ok(())
    };
    if old.exists() {
        // A folder from a move stopped before, and an old one again (an
        // older daemon ran meanwhile): the stopped one is kept as it is.
        if staged.exists() {
            keep(&staged)?;
        }
        // The whole old folder moves aside in one rename: a KeePass app
        // saving to the old path from then on fails where the user sees it,
        // instead of writing a file this would delete.
        std::fs::rename(&old, &staged)?;
    }
    let pairs = [
        (staged.join("passwords.key"), key_path(home, owner)?),
        (staged.join("passwords.kdbx"), vault_path(home, owner)?),
    ];
    // Anything else in it, such as a backup, is the user's: it is kept.
    // Only a temporary file a save left (".tmp" and six letters or digits,
    // as `atomic_write` names them) is not; a `.tmp-recovery.kdbx` or a
    // folder is the user's.
    let known = |entry: &std::fs::DirEntry| {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        entry.file_type().is_ok_and(|kind| kind.is_file())
            && (name == "passwords.key"
                || name == "passwords.kdbx"
                || (name.len() == 10
                    && name.starts_with(".tmp")
                    && name[4..].chars().all(|c| c.is_ascii_alphanumeric())))
    };
    let mut other = false;
    for entry in std::fs::read_dir(&staged)? {
        other |= !known(&entry?);
    }
    let is_file = |path: &Path| std::fs::symlink_metadata(path).is_ok_and(|m| m.is_file());
    let same = |from: &Path, to: &Path| -> Result<bool> {
        Ok(!from.exists()
            || (is_file(from)
                && is_file(to)
                && Zeroizing::new(std::fs::read(from)?).as_slice()
                    == Zeroizing::new(std::fs::read(to)?).as_slice()))
    };
    // Once a vault is here, nothing is ever copied in: a key copied in could
    // replace the one the current vault opens with. Otherwise both move in,
    // renamed, the key first so a vault never arrives without it.
    // A key already in place must open this vault: it is this vault's key
    // moved before a stop, not one a failed first save left, which would
    // pair the vault with a key that can't open it.
    // Only regular files move in; anything else under their names stays
    // with the rest of the staged folder.
    let files = pairs
        .iter()
        .all(|(from, _)| std::fs::symlink_metadata(from).is_err() || is_file(from));
    // A key file in place with no vault beside it, and not this vault's own
    // (moved before a stop), is set aside, kept, so the vault moves in with
    // the key that opens it: the staged key file, or the OS store's.
    let stray = files
        && is_file(&pairs[1].0)
        && !pairs[1].1.exists()
        && std::fs::symlink_metadata(&pairs[0].1).is_ok()
        && if is_file(&pairs[0].0) {
            !same(&pairs[0].0, &pairs[0].1)?
        } else {
            stray_key(&pairs[0].1, &pairs[1].0, || {
                let account = account(home, owner);
                // As `os_key` chooses, moving nothing yet.
                os_store().map(|store| match os_read(store, SERVICE, &account) {
                    Ok(None) => os_read(store, LEGACY_SERVICE, &account),
                    found => found,
                })
            })?
        };
    if stray {
        std::fs::rename(
            &pairs[0].1,
            dir(home, owner)?.join(format!(
                "vault.key.before-move-{}",
                &uuid::Uuid::new_v4().simple().to_string()[..8]
            )),
        )?;
    }
    let fits = || {
        staged_fits(&pairs[0].0, &pairs[0].1, &pairs[1].0, || {
            os_store().map(|store| os_read(store, SERVICE, &account(home, owner)))
        })
    };
    if files && !pairs[1].1.exists() && fits()? {
        for (from, to) in &pairs {
            if from.exists() && !to.exists() {
                std::fs::rename(from, to)?;
            }
        }
    }
    if files && !other && same(&pairs[0].0, &pairs[0].1)? && same(&pairs[1].0, &pairs[1].1)? {
        // Nothing different is left, only temporaries.
        std::fs::remove_dir_all(&staged)?;
        Ok(())
    } else {
        // Kept whole, with its own key, where bots can't read it, for the
        // user to open in KeePassXC.
        keep(&staged)
    }
}

/// Whether the key file in place is a stray one, for an old vault whose key
/// is in the OS store: it doesn't open that vault and the store's key does.
/// Anything but a file there is never a key. A file or a store that can't be
/// read now is an error, so the move is tried again.
fn stray_key(
    key_in_place: &Path,
    staged_vault: &Path,
    os: impl FnOnce() -> Option<Result<Option<String>>>,
) -> Result<bool> {
    if !std::fs::symlink_metadata(key_in_place)?.is_file() {
        return Ok(true);
    }
    let vault = Zeroizing::new(std::fs::read(staged_vault)?);
    let opens = |key: &str| Database::parse(&vault, database_key(key.trim())).is_ok();
    let in_place = Zeroizing::new(std::fs::read(key_in_place)?);
    if std::str::from_utf8(&in_place).is_ok_and(|key| !key.trim().is_empty() && opens(key)) {
        return Ok(false);
    }
    match os() {
        Some(Ok(Some(key))) => Ok(opens(&Zeroizing::new(key))),
        Some(Err(error)) => Err(error),
        _ => Ok(false),
    }
}

/// Whether the staged vault may move in: whether the key `load` will pick
/// once it has moved opens it. That is the key file already in place, else
/// the staged key file (it moves in with the vault), else the OS store's
/// item for the new vault (the old item is the old vault's own). A store
/// that can't answer now is an error, so the move waits and is tried again
/// rather than setting the vault aside.
fn staged_fits(
    staged_key: &Path,
    key_in_place: &Path,
    staged_vault: &Path,
    os: impl FnOnce() -> Option<Result<Option<String>>>,
) -> Result<bool> {
    if !staged_vault.exists() {
        return Ok(true);
    }
    // A key file `key()` would pass over (empty, or not text) counts as
    // none, as it does there; one that can't be read now is tried again.
    let in_place = match std::fs::read(key_in_place) {
        Ok(bytes) => String::from_utf8(bytes)
            .ok()
            .map(Zeroizing::new)
            .filter(|key| !key.trim().is_empty()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => None,
        Err(error) => return Err(error.into()),
    };
    let key = if let Some(key) = in_place {
        key
    } else if staged_key.exists() && key_in_place.exists() {
        // The staged key couldn't move in beside its vault.
        return Ok(false);
    } else if staged_key.exists() {
        // The pair as it was saved together; moved as it is.
        return Ok(true);
    } else {
        match os() {
            Some(Ok(Some(key))) => Zeroizing::new(key),
            Some(Err(error)) => return Err(error),
            _ => return Ok(true),
        }
    };
    let bytes = Zeroizing::new(std::fs::read(staged_vault)?);
    Ok(Database::parse(&bytes, database_key(key.trim())).is_ok())
}

/// One keychain item per daemon home and user, so dev daemons never share
/// the installed one's key.
fn account(home: &Path, owner: &str) -> String {
    use sha2::Digest;
    let home = std::fs::canonicalize(home).unwrap_or_else(|_| home.to_owned());
    let digest = sha2::Sha256::digest(home.to_string_lossy().as_bytes());
    let short = digest[..8]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<String>();
    format!("{owner}-{short}")
}

/// Runs a helper with `input` on stdin, never on its command line: its exit
/// code (-1 when a signal ended it), what it printed, and what it reported.
fn helper(program: &str, args: &[&str], input: &[u8]) -> Option<(i32, String, String)> {
    let mut child = Command::new(program)
        .args(args)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .ok()?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(input);
    }
    // A keyring that wants a GUI unlock nobody sees must not hang the daemon.
    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) if Instant::now() < deadline => std::thread::sleep(Duration::from_millis(20)),
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
    let output = child.wait_with_output().ok()?;
    Some((
        output.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&output.stdout).trim().to_owned(),
        String::from_utf8_lossy(&output.stderr).trim().to_owned(),
    ))
}

/// The key from the OS store: `Ok(None)` when it holds none, `Err` when the
/// store could not be asked.
fn os_read(store: Store, service: &str, account: &str) -> Result<Option<String>> {
    let answer = match store {
        Store::Keychain => helper(
            "/usr/bin/security",
            &["find-generic-password", "-s", service, "-a", account, "-w"],
            b"",
        ),
        Store::SecretService => helper(
            "secret-tool",
            &["lookup", "service", service, "account", account],
            b"",
        ),
        Store::File => return Ok(None),
    };
    os_answer(store, answer)
}

/// What a store's lookup said. Only a plain "no such item" is `Ok(None)`:
/// anything else (a store that isn't running, a helper ended by a signal,
/// one that never started) is an error, so a vault waits rather than
/// pairing with a key that isn't the one it needs.
fn os_answer(store: Store, answer: Option<(i32, String, String)>) -> Result<Option<String>> {
    match answer {
        Some((0, key, _)) if !key.is_empty() => Ok(Some(key)),
        // The Keychain says 44 for no such item.
        Some((44, _, _)) if store == Store::Keychain => Ok(None),
        // secret-tool exits 1 and says nothing for no such item, and
        // reports why on stderr when it couldn't look.
        Some((1, key, err))
            if store == Store::SecretService && key.is_empty() && err.is_empty() =>
        {
            Ok(None)
        }
        _ => Err(locked()),
    }
}

fn os_write(store: Store, account: &str, key: &str) -> bool {
    let done = match store {
        // `security -i` reads its command from stdin, so the key never shows in `ps`.
        Store::Keychain => helper(
            "/usr/bin/security",
            &["-i"],
            format!("add-generic-password -U -s {SERVICE} -a {account} -l \"{LABEL}\" -w {key}\n")
                .as_bytes(),
        ),
        Store::SecretService => helper(
            "secret-tool",
            &[
                "store",
                &format!("--label={LABEL}"),
                "service",
                SERVICE,
                "account",
                account,
            ],
            key.as_bytes(),
        ),
        Store::File => return false,
    };
    matches!(done, Some((0, _, _)))
        && os_read(store, SERVICE, account).ok().flatten().as_deref() == Some(key)
}

/// Removes the keychain item vaults had before the rename, once its key is
/// safely in the new one.
fn os_forget_legacy(store: Store, account: &str) {
    let _ = match store {
        Store::Keychain => helper(
            "/usr/bin/security",
            &[
                "delete-generic-password",
                "-s",
                LEGACY_SERVICE,
                "-a",
                account,
            ],
            b"",
        ),
        Store::SecretService => helper(
            "secret-tool",
            &["clear", "service", LEGACY_SERVICE, "account", account],
            b"",
        ),
        Store::File => None,
    };
}

fn locked() -> Error {
    Error::new(
        5300,
        "Hexbot can't unlock your vault: its key is not in this computer's keychain. Unlock the keychain and try again.",
    )
}

/// The key in the OS store, moving it from the item vaults had before the
/// rename. A store that can't take the new item keeps the old one in use.
fn os_key(store: Store, account: &str) -> Result<Option<String>> {
    if let Some(key) = os_read(store, SERVICE, account)? {
        return Ok(Some(key));
    }
    let Some(key) = os_read(store, LEGACY_SERVICE, account)? else {
        return Ok(None);
    };
    if os_write(store, account, &key) {
        os_forget_legacy(store, account);
    }
    Ok(Some(key))
}

/// The vault key and where it lives, or None when there is none yet.
fn key(home: &Path, owner: &str) -> Result<Option<(String, Store)>> {
    let file = key_path(home, owner)?;
    if let Ok(text) = std::fs::read_to_string(&file) {
        let text = text.trim().to_owned();
        if !text.is_empty() {
            return Ok(Some((text, Store::File)));
        }
    }
    let account = account(home, owner);
    let os = os_store();
    let found = match os {
        Some(store) => match os_key(store, &account) {
            Ok(found) => found.map(|key| (key, store)),
            // A vault whose store can't answer stays locked; without one, a
            // store that can't answer is no store.
            Err(error) if vault_path(home, owner)?.exists() => return Err(error),
            Err(_) => None,
        },
        None => None,
    };
    Ok(found)
}

/// Keeps a new vault's key, made when its first item is saved: in the OS
/// store, or in the key file when that store can't keep it. Only then, so a
/// first save that is refused leaves no key behind.
fn store_key(home: &Path, owner: &str, key: &str) -> Result<()> {
    if let Some(store) = os_store()
        && os_write(store, &account(home, owner), key)
    {
        return Ok(());
    }
    private_dir(home, owner)?;
    common::atomic_write(&key_path(home, owner)?, key.as_bytes())
}

/// Read-modify-write of any vault runs one at a time, after its move from
/// before the rename.
fn lock(home: &Path, owner: &str) -> Result<MutexGuard<'static, ()>> {
    static LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    #[cfg(test)]
    crate::computers::signal_vault_lock_wait(home);
    let guard = LOCK
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    migrate(home, owner)?;
    Ok(guard)
}

/// The key is 256 random bits, so the KDF only has to be one every KeePass
/// app reads, not slow: the default Argon2 settings take a gigabyte.
fn config() -> DatabaseConfig {
    let mut config = DatabaseConfig::default();
    config.kdf_config = KdfConfig::Aes { rounds: 10_000 };
    config
}

struct Vault {
    db: Database,
    key: String,
    /// A new vault's key, kept by its first write.
    unsaved_key: bool,
    /// The file as it was read, so a write can tell it changed meanwhile.
    read: Option<[u8; 32]>,
}

fn digest(bytes: &[u8]) -> [u8; 32] {
    use sha2::Digest;
    sha2::Sha256::digest(bytes).into()
}

fn database_key(key: &str) -> DatabaseKey {
    DatabaseKey::new().with_password(key)
}

/// The user's vault, or None before anything was saved.
fn load(home: &Path, owner: &str) -> Result<Option<Vault>> {
    let path = vault_path(home, owner)?;
    let bytes = match std::fs::read(&path) {
        Ok(bytes) => bytes,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let (key, _) = key(home, owner)?.ok_or_else(locked)?;
    let mut db = Database::parse(&bytes, database_key(&key))
        .map_err(|e| Error::new(5300, format!("Hexbot can't open your vault: {e}")))?;
    // KeePass apps store an attachment once for every entry and version that
    // has it; the reader doesn't note who uses each. Noted here, so removing
    // one entry's use never drops a copy another entry or version still has.
    db.remove_unused_attachments();
    Ok(Some(Vault {
        db,
        key,
        unsaved_key: false,
        read: Some(digest(&bytes)),
    }))
}

fn load_or_new(home: &Path, owner: &str) -> Result<Vault> {
    if let Some(vault) = load(home, owner)? {
        return Ok(vault);
    }
    // A key already kept (one a KeePass app's vault used before) serves;
    // otherwise a new one, kept only when the first item is written.
    let (key, unsaved_key) = match key(home, owner)? {
        Some((key, _)) => (key, false),
        None => {
            let mut bytes = [0u8; 32];
            rand::Rng::fill(&mut rand::thread_rng(), &mut bytes);
            (bytes.iter().map(|b| format!("{b:02x}")).collect(), true)
        }
    };
    let mut db = Database::with_config(config());
    db.root_mut().name = "Hexbot".into();
    Ok(Vault {
        db,
        key,
        unsaved_key,
        read: None,
    })
}

struct StagedPersist {
    owner: String,
    path: PathBuf,
    parent: PathBuf,
    tmp: tempfile::NamedTempFile,
    expected_stamp: Option<FileStamp>,
    digest: [u8; 32],
}

/// Encrypt the vault, check for concurrent external writes, store any new
/// keyring entry, and write + fsync the replacement temp file completely
/// outside `dispatch_gate` so slow keyring/KDBX work never delays Stop.
fn stage_persist(home: &Path, owner: &str, vault: &mut Vault) -> Result<StagedPersist> {
    private_dir(home, owner)?;
    let mut bytes = Vec::new();
    vault
        .db
        .save(&mut bytes, database_key(&vault.key))
        .map_err(|e| Error::new(5300, format!("Hexbot can't save your vault: {e}")))?;
    // A KeePass app may have saved the file since it was read: writing this
    // copy would undo that, so the change is refused and read again. Capture
    // the file stamp before checking the digest so `finish_staged` can recheck
    // under `dispatch_gate` right before the atomic rename.
    let path = vault_path(home, owner)?;
    let expected_stamp = file_stamp(home, owner)?;
    match vault.read {
        Some(read) => {
            let now = std::fs::read(&path).map(|now| digest(&now)).ok();
            if now != Some(read) {
                return Err(changed_elsewhere());
            }
        }
        // A new vault never replaces one that appeared meanwhile.
        None if path.exists() || expected_stamp.is_some() => return Err(changed_elsewhere()),
        None => {}
    }
    // The key first, so a vault never lands without the key that opens it.
    if vault.unsaved_key {
        store_key(home, owner, &vault.key)?;
        vault.unsaved_key = false;
    }
    let parent = path
        .parent()
        .ok_or_else(|| Error::new(4202, "invalid path"))?
        .to_owned();
    let mut tmp = tempfile::NamedTempFile::new_in(&parent)?;
    std::io::Write::write_all(&mut tmp, &bytes)?;
    tmp.as_file().sync_all()?;
    Ok(StagedPersist {
        owner: owner.to_owned(),
        path,
        parent,
        tmp,
        expected_stamp,
        digest: digest(&bytes),
    })
}

/// Recheck the file stamp and any explicitly granted bots, atomically rename
/// the prepared temp file into place, and bump the item epoch while holding
/// `gate` (when supplied), releasing `gate` immediately before syncing the
/// parent directory.
fn finish_staged(
    home: &Path,
    vault: &mut Vault,
    staged: StagedPersist,
    bump_id: Option<&str>,
    granted_bots: &[(String, u64)],
    gate: Option<&tokio::sync::Mutex<()>>,
    check_stop: Option<crate::computers::Check>,
) -> Result<()> {
    #[cfg(test)]
    if gate.is_some() {
        crate::computers::signal_dispatch_wait(home);
    }
    {
        let _guard = gate.map(|gate| gate.blocking_lock());
        for (bot, delete_epoch) in granted_bots {
            if crate::computers::bot_delete_epoch(home, bot) != *delete_epoch {
                return Err(Error::new(4204, format!("Bot not found: {bot}")));
            }
            common::bot_owner(home, &staged.owner, bot)?;
        }
        // Recheck the Vault file stamp last, immediately before the atomic
        // rename, so an external KeePassXC save during bot validation cannot
        // be overwritten.
        if file_stamp(home, &staged.owner)? != staged.expected_stamp {
            return Err(changed_elsewhere());
        }
        // When invoked by a bot tool that Stop can cancel, order the final
        // Stop check atomically with the rename under `dispatch_critical` so
        // an aborted worker never commits after Stop returns.
        let _crit = check_stop
            .is_some()
            .then(|| crate::computers::dispatch_critical(home));
        if let Some(check) = check_stop {
            check()?;
        }
        staged
            .tmp
            .persist(&staged.path)
            .map_err(|e| Error::from(e.error))?;
        if let Some(id) = bump_id {
            crate::computers::bump_vault_item_epoch(home, id);
        }
    }
    #[cfg(unix)]
    std::fs::File::open(&staged.parent)?.sync_all()?;
    vault.read = Some(staged.digest);
    Ok(())
}

fn persist(home: &Path, owner: &str, vault: &mut Vault) -> Result<()> {
    let staged = stage_persist(home, owner, vault)?;
    finish_staged(home, vault, staged, None, &[], None, None)
}

/// The vault changed in another app between reading and writing it.
const CHANGED_ELSEWHERE: i64 = 5301;
fn changed_elsewhere() -> Error {
    Error::new(
        CHANGED_ELSEWHERE,
        "Your vault changed in another app just now. Try again.",
    )
}

/// The icon Hexbot set on this item, if it still shows it, and whether
/// Hexbot made that icon (rather than reusing one a KeePass app imported,
/// which stays in the file whatever happens to this item).
fn hexbot_icon(entry: &keepass::db::EntryRef<'_>) -> Option<(keepass::db::CustomIconId, bool)> {
    let check =
        custom_text(entry, ICON_CHECK).and_then(|t| serde_json::from_str::<Value>(&t).ok())?;
    match entry.icon() {
        Some(Icon::Custom(icon)) if check["icon"].as_str() == Some(&icon.uuid().to_string()) => {
            Some((*icon, check["kept"] != true))
        }
        _ => None,
    }
}

/// Whether an item shows KeePass's default icon, or none, so its site's icon
/// may take its place. One the user chose in a KeePass app stays.
fn wants_icon(entry: &keepass::db::EntryRef<'_>) -> bool {
    matches!(entry.icon(), None | Some(Icon::BuiltIn(0)))
}

/// Whether some item records `uuid` as an icon Hexbot fetched and made.
fn hexbot_made(db: &Database, uuid: &str) -> bool {
    db.iter_all_entries().any(|entry| {
        custom_text(&entry, ICON_CHECK)
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .is_some_and(|check| check["icon"].as_str() == Some(uuid) && check["kept"] != true)
    })
}

/// Whether any entry, earlier version or group shows an icon. Read from the
/// items themselves: the KeePass reader doesn't note who uses an icon.
fn icon_in_use(db: &Database, icon: keepass::db::CustomIconId) -> bool {
    let shows = |shown: Option<&Icon>| matches!(shown, Some(Icon::Custom(id)) if *id == icon);
    db.iter_all_entries().any(|entry| {
        shows(entry.icon())
            || entry
                .history
                .as_ref()
                .is_some_and(|h| h.get_entries().iter().any(|version| shows(version.icon())))
    }) || db.iter_all_groups().any(|group| shows(group.icon()))
}

/// Whether an entry is in KeePass's recycle bin, or a group inside it:
/// deleted in KeePassXC, so it is gone for Hexbot and its bots too.
fn binned(db: &Database, entry: &keepass::db::EntryRef<'_>) -> bool {
    let Some(bin) = db.recycle_bin().map(|g| g.id()) else {
        return false;
    };
    let mut group = Some(entry.parent().id());
    while let Some(id) = group {
        if id == bin {
            return true;
        }
        group = db
            .group(id)
            .and_then(|g| g.parent().map(|parent| parent.id()));
    }
    false
}

/// An item's id, refused when there is no such entry or it is deleted:
/// every lookup by id goes through here, as every list leaves them out.
fn active_id(db: &Database, id: &str) -> Result<EntryId> {
    let id = entry_id(id)?;
    match db.entry(id) {
        Some(entry) if !binned(db, &entry) => Ok(id),
        _ => Err(not_found()),
    }
}

fn entry_id(id: &str) -> Result<EntryId> {
    uuid::Uuid::parse_str(id)
        .map(EntryId::from_uuid)
        .map_err(|_| not_found())
}
fn not_found() -> Error {
    Error::new(4204, "No vault item has that id. Use one from the list.")
}

/// The host a login or page belongs to, without `www.`.
pub fn host(url: &str) -> Option<String> {
    let url = url::Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    let host = url.host_str()?.to_ascii_lowercase();
    Some(host.strip_prefix("www.").unwrap_or(&host).to_owned())
}

/// Whether a login saved for `saved` may be typed into `page`: the same
/// host or one inside the other, as browsers autofill, and never from an
/// https login into a plain http page.
pub fn same_site(saved: &str, page: &str) -> bool {
    let (Ok(s), Ok(p)) = (url::Url::parse(saved), url::Url::parse(page)) else {
        return false;
    };
    if s.scheme() == "https" && p.scheme() != "https" {
        return false;
    }
    let (Some(a), Some(b)) = (host(saved), host(page)) else {
        return false;
    };
    a == b || a.ends_with(&format!(".{b}")) || b.ends_with(&format!(".{a}"))
}

/// A custom data item's text. The KeePass reader takes any text that reads
/// as base64, such as `identity`, for binary; it was text, so it reads back.
fn custom_text(entry: &keepass::db::Entry, key: &str) -> Option<String> {
    use base64::Engine;
    match entry.custom_data.get(key)?.value.as_ref()? {
        CustomDataValue::String(text) => Some(text.clone()),
        CustomDataValue::Binary(bytes) => {
            Some(base64::engine::general_purpose::STANDARD.encode(bytes))
        }
    }
}

fn set_custom(entry: &mut keepass::db::Entry, key: &str, value: Option<String>) {
    match value {
        None => {
            entry.custom_data.remove(key);
        }
        Some(value) => {
            entry.custom_data.insert(
                key.into(),
                CustomDataItem {
                    value: Some(CustomDataValue::String(value)),
                    last_modification_time: Some(keepass::db::Times::now()),
                },
            );
        }
    }
}

fn bots_of(entry: &keepass::db::Entry) -> Option<Vec<String>> {
    serde_json::from_str(&custom_text(entry, BOTS)?).ok()
}

fn set_bots_of(entry: &mut keepass::db::Entry, bots: Option<&[String]>) {
    set_custom(entry, BOTS, bots.map(|bots| json!(bots).to_string()));
}

fn kind_of(entry: &keepass::db::EntryRef<'_>) -> Kind {
    match custom_text(entry, TYPE).as_deref().map(Kind::parse) {
        Some(Ok(kind)) => kind,
        _ if entry.attachment_by_name(KEEAGENT).is_some() => Kind::SshKey,
        _ => Kind::Login,
    }
}

fn field<'a>(entry: &'a keepass::db::Entry, name: &str) -> &'a str {
    entry.get(name).unwrap_or("")
}

/// What replacing a key KeePassXC reads from a file on disk says.
const FROM_FILE: &str = "KeePassXC reads this SSH key from a file. Replace it there, or add the new one here as a new SSH key.";

fn reads_from_file(entry: &keepass::db::EntryRef<'_>) -> bool {
    settings_field(entry, "SelectedType").as_deref() == Some("file")
}

/// Why this SSH key can't be replaced here, if it can't. A key KeePassXC
/// reads from a file is changed there. So is one it stores once for this
/// item under another name, or for an earlier version: here it would change
/// for those too. Another item sharing a stored file keeps it (removing this
/// item's use leaves theirs).
fn replace_refusal(entry: &keepass::db::EntryRef<'_>) -> Option<Error> {
    if reads_from_file(entry) {
        return Some(Error::new(4202, FROM_FILE));
    }
    let versions = entry.history.as_ref().map_or(0, |h| h.get_entries().len());
    let shared = |name: &str| {
        let Some(file) = entry.attachment_by_name(name).map(|a| a.id()) else {
            return false;
        };
        entry
            .attachments_named()
            .filter(|(_, a)| a.id() == file)
            .count()
            > 1
            || (0..versions).any(|i| {
                entry
                    .historical(i)
                    .is_some_and(|version| version.attachments_named().any(|(_, a)| a.id() == file))
            })
    };
    let old = key_attachment(entry);
    (shared(KEEAGENT) || old.as_deref().is_some_and(shared)).then(|| {
        Error::new(
            4202,
            "This SSH key is kept with an earlier version or under another name in KeePassXC. Replace it there, or add the new one here as a new SSH key.",
        )
    })
}

/// An item as a card shows it, with a digest of its secret (salted for this
/// daemon process, never sent anywhere), so answering the card after the
/// secret changed elsewhere is refused rather than undoing that change.
pub fn as_card_saw(home: &Path, owner: &str, id: &str) -> Result<Value> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return Ok(remote.get(id, false)?["item"].take());
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let id = active_id(&vault.db, id)?;
    let entry = vault.db.entry(id).ok_or_else(not_found)?;
    let mut seen = row(&entry, id);
    seen["revision"] = json!(revision_of(&entry));
    Ok(seen)
}

/// Refuses before the key card shows: an SSH key that can't be replaced
/// here would make the user paste a key for nothing.
pub fn replaceable(home: &Path, owner: &str, id: &str) -> Result<()> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        remote.get(id, false)?;
        return Ok(());
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let id = active_id(&vault.db, id)?;
    let entry = vault.db.entry(id).ok_or_else(not_found)?;
    match kind_of(&entry) {
        Kind::SshKey => replace_refusal(&entry).map_or(Ok(()), Err),
        _ => Ok(()),
    }
}

/// The attachment an SSH key is in: the one KeePassXC's settings name, or,
/// with no settings, the entry's only attachment. Settings that name none
/// (or a file on disk) give none: a guess could hand over another key.
fn key_attachment(entry: &keepass::db::EntryRef<'_>) -> Option<String> {
    if entry.attachment_by_name(KEEAGENT).is_some() {
        return named_key_attachment(entry);
    }
    let mut names = entry.attachments_named().map(|(name, _)| name);
    match (names.next(), names.next()) {
        (Some(only), None) => Some(only.to_owned()),
        _ => None,
    }
}

/// The attachment KeePassXC's settings name, as they name it, when they
/// read the key from an attachment (not a file on disk).
fn settings_attachment(entry: &keepass::db::EntryRef<'_>) -> Option<String> {
    if settings_field(entry, "SelectedType").as_deref() == Some("file") {
        return None;
    }
    settings_field(entry, "AttachmentName")
}

/// One field of KeePassXC's agent settings, as XML text decoded.
fn settings_field(entry: &keepass::db::EntryRef<'_>, field: &str) -> Option<String> {
    if let Some(settings) = entry.attachment_by_name(KEEAGENT) {
        // KeePassXC writes UTF-16 (little-endian, usually with a mark);
        // Hexbot writes UTF-8. Read it whichever it is.
        let bytes = settings.data.get();
        let text = if bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0) {
            let units = bytes
                .strip_prefix(&[0xff, 0xfe])
                .unwrap_or(bytes)
                .chunks_exact(2)
                .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
                .collect::<Vec<_>>();
            String::from_utf16_lossy(&units)
        } else {
            String::from_utf8_lossy(bytes).into_owned()
        };
        let (open, close) = (format!("<{field}>"), format!("</{field}>"));
        if let Some(start) = text.find(&open) {
            let rest = &text[start + open.len()..];
            if let Some(end) = rest.find(&close) {
                // XML text: KeePassXC escapes a name such as R&D.key.
                let name = rest[..end]
                    .trim()
                    .replace("&lt;", "<")
                    .replace("&gt;", ">")
                    .replace("&quot;", "\"")
                    .replace("&apos;", "'")
                    .replace("&amp;", "&");
                if !name.is_empty() {
                    return Some(name);
                }
            }
        }
    }
    None
}

/// The attachment KeePassXC's settings name as the key, and only that.
fn named_key_attachment(entry: &keepass::db::EntryRef<'_>) -> Option<String> {
    settings_attachment(entry).filter(|name| entry.attachment_by_name(name).is_some())
}

fn private_key_text(entry: &keepass::db::EntryRef<'_>) -> Option<Zeroizing<String>> {
    let name = key_attachment(entry)?;
    let attachment = entry.attachment_by_name(&name)?;
    String::from_utf8(attachment.data.get().clone())
        .ok()
        .map(Zeroizing::new)
}

fn xml_text(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

/// The entry's KeePassXC agent settings naming `name` as the key: its own,
/// with every option kept and written back as it was (UTF-16 or UTF-8), or
/// new ones when it has none.
fn settings_naming(entry: &keepass::db::EntryRef<'_>, name: &str) -> Vec<u8> {
    let Some(settings) = entry.attachment_by_name(KEEAGENT) else {
        return keeagent_settings(name).into_bytes();
    };
    let bytes = settings.data.get();
    let utf16 = bytes.starts_with(&[0xff, 0xfe]) || bytes.contains(&0);
    let text = if utf16 {
        let units = bytes
            .strip_prefix(&[0xff, 0xfe])
            .unwrap_or(bytes)
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect::<Vec<_>>();
        String::from_utf16_lossy(&units)
    } else {
        String::from_utf8_lossy(bytes).into_owned()
    };
    // An empty name KeePassXC writes as one tag gets the pair it needs.
    let text = text
        .replace("<AttachmentName />", "<AttachmentName></AttachmentName>")
        .replace("<AttachmentName/>", "<AttachmentName></AttachmentName>");
    let (Some(start), Some(end)) = (
        text.find("<AttachmentName>"),
        text.find("</AttachmentName>"),
    ) else {
        return keeagent_settings(name).into_bytes();
    };
    let start = start + "<AttachmentName>".len();
    if end < start {
        return keeagent_settings(name).into_bytes();
    }
    let text = format!("{}{}{}", &text[..start], xml_text(name), &text[end..]);
    if utf16 {
        let mut out = vec![0xff, 0xfe];
        for unit in text.encode_utf16() {
            out.extend_from_slice(&unit.to_le_bytes());
        }
        out
    } else {
        text.into_bytes()
    }
}

/// KeePassXC's agent settings for a key: it may use the key, never adds it
/// when the vault opens, and reads it from the attachment.
fn keeagent_settings(attachment: &str) -> String {
    let name = xml_text(attachment);
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?>
<EntrySettings xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">
  <AllowUseOfSshKey>true</AllowUseOfSshKey>
  <AddAtDatabaseOpen>false</AddAtDatabaseOpen>
  <RemoveAtDatabaseClose>true</RemoveAtDatabaseClose>
  <UseConfirmConstraintWhenAdding>false</UseConfirmConstraintWhenAdding>
  <UseLifetimeConstraintWhenAdding>false</UseLifetimeConstraintWhenAdding>
  <LifetimeConstraintDuration>600</LifetimeConstraintDuration>
  <Location>
    <SelectedType>attachment</SelectedType>
    <AttachmentName>{name}</AttachmentName>
    <SaveAttachmentToTempFile>false</SaveAttachmentToTempFile>
  </Location>
</EntrySettings>
"#
    )
}

/// The name an item goes by everywhere: its title, else its site, else
/// what it is.
fn display_title(entry: &keepass::db::EntryRef<'_>) -> String {
    entry
        .get_title()
        .filter(|t| !t.is_empty())
        .map(str::to_owned)
        .or_else(|| host(entry.get_url().unwrap_or("")))
        .unwrap_or_else(|| kind_of(entry).noun().into())
}

/// An item as clients and bots read it: never a password, key or code key,
/// and never an identity's fields beyond which are filled and the name.
fn row(entry: &keepass::db::EntryRef<'_>, id: EntryId) -> Value {
    let kind = kind_of(entry);
    let url = entry.get_url().unwrap_or("");
    let title = display_title(entry);
    let icon = match entry.icon() {
        Some(Icon::Custom(icon)) => Some(icon.uuid().to_string()),
        _ => None,
    };
    let mut row = json!({
        "id": id.uuid().to_string(),
        "type": kind.name(),
        "title": title,
        "url": url,
        "site": host(url),
        "username": entry.get_username().unwrap_or(""),
        "bots": bots_of(entry),
        "notes": entry.get(fields::NOTES).unwrap_or(""),
        "icon": icon,
        "updated_at": entry.times.last_modification.map(|t| t.and_utc().timestamp()),
    });
    let secret = entry.get_password().is_some_and(|p| !p.is_empty());
    match kind {
        Kind::Login => {
            row["has_password"] = json!(secret);
            row["has_code"] = json!(entry.get_raw_otp_value().is_some_and(|v| !v.is_empty()));
        }
        Kind::ApiKey => {
            row["variable"] = json!(field(entry, VARIABLE));
            row["has_key"] = json!(secret);
        }
        Kind::SshKey => {
            row["host"] = json!(field(entry, HOST));
            row["has_passphrase"] = json!(secret);
            // From the key the agent gets, which a KeePass app may have
            // replaced; the saved field only when the key can't be read.
            let public = private_key_text(entry)
                .and_then(|text| ssh_key::PrivateKey::from_openssh(text.as_bytes()).ok())
                .and_then(|key| key.public_key().to_openssh().ok())
                .unwrap_or_else(|| field(entry, PUBLIC_KEY).to_owned());
            let parsed = ssh_key::PublicKey::from_openssh(&public).ok();
            row["public_key"] = json!(public);
            row["algorithm"] = json!(parsed.as_ref().map(|k| k.algorithm().as_str().to_owned()));
            row["fingerprint"] = json!(
                parsed
                    .as_ref()
                    .map(|k| k.fingerprint(ssh_key::HashAlg::Sha256).to_string())
            );
        }
        Kind::Identity => {
            row["fields"] = json!(
                IDENTITY
                    .iter()
                    // Blank lines alone, as a KeePass app may leave, are nothing to type.
                    .filter(|(_, name, _)| !field(entry, name).trim().is_empty())
                    .map(|(key, _, _)| *key)
                    .collect::<Vec<_>>()
            );
            row["name"] = json!(field(entry, "Full name"));
        }
    }
    row
}

/// Items outside the recycle bin, sorted by title.
fn rows(db: &Database, bot: Option<&str>) -> Vec<Value> {
    let mut rows = db
        .iter_all_entries()
        .filter(|e| !binned(db, e))
        .filter(|e| match (bot, bots_of(e)) {
            (Some(bot), Some(bots)) => bots.iter().any(|b| b == bot),
            _ => true,
        })
        .map(|e| row(&e, e.id()))
        .collect::<Vec<_>>();
    rows.sort_by_key(|r| r["title"].as_str().unwrap_or("").to_lowercase());
    rows
}

/// Every item the user saved, or those a bot may use.
pub fn list(home: &Path, owner: &str, bot: Option<&str>) -> Result<Vec<Value>> {
    let _lock = lock(home, owner)?;
    list_locked(home, owner, bot)
}

fn list_locked(home: &Path, owner: &str, bot: Option<&str>) -> Result<Vec<Value>> {
    if let Some(remote) = Remote::open(home, owner)? {
        return remote.list(bot);
    }
    Ok(load(home, owner)?
        .map(|vault| rows(&vault.db, bot))
        .unwrap_or_default())
}

pub fn find(home: &Path, owner: &str, id: &str) -> Result<Value> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return Ok(remote.get(id, false)?["item"].take());
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let id = active_id(&vault.db, id)?;
    let entry = vault.db.entry(id).ok_or_else(not_found)?;
    Ok(row(&entry, id))
}

/// What a card for an item shows or writes back besides the secret: an
/// answer to a card whose item no longer looks like this is refused.
const CARD_FIELDS: &[&str] = &[
    "type", "title", "url", "username", "variable", "host", "bots",
];

/// Whether `bot` may use the item.
pub fn allowed(item: &Value, bot: &str) -> bool {
    item["bots"]
        .as_array()
        .is_none_or(|bots| bots.iter().any(|b| b == bot))
}

fn text<'a>(p: &'a Value, key: &str) -> Result<Option<&'a str>> {
    text_up_to(p, key, MAX_FIELD)
}
fn text_up_to<'a>(p: &'a Value, key: &str, max: usize) -> Result<Option<&'a str>> {
    match p.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) if s.len() <= max => Ok(Some(s)),
        Some(Value::String(_)) => Err(Error::new(4202, format!("{key} is too long"))),
        Some(_) => Err(Error::new(4202, format!("{key} must be text"))),
    }
}

/// `bots`: absent leaves it, null means every bot, a list names them.
type BotsParam = (Option<Option<Vec<String>>>, Vec<(String, u64)>);

fn bots_param(home: &Path, owner: &str, p: &Value) -> Result<BotsParam> {
    match p.get("bots") {
        None => Ok((None, vec![])),
        Some(Value::Null) => Ok((Some(None), vec![])),
        Some(Value::Array(items)) => {
            let mut bots = vec![];
            let mut epochs = vec![];
            for item in items {
                let bot = item
                    .as_str()
                    .ok_or_else(|| Error::new(4202, "bots must be bot names"))?;
                let delete_epoch = crate::computers::bot_delete_epoch(home, bot);
                common::bot_owner(home, owner, bot)?;
                if !bots.iter().any(|b| b == bot) {
                    bots.push(bot.to_owned());
                    epochs.push((bot.to_owned(), delete_epoch));
                }
            }
            Ok((Some(Some(bots)), epochs))
        }
        Some(_) => Err(Error::new(4202, "bots must be a list or null")),
    }
}

/// A one-time code key: an `otpauth://` URI or a bare base32 secret.
fn otp_uri(code: &str, title: &str) -> Result<String> {
    let invalid = || Error::new(4202, "That one-time code key isn't valid.");
    let code = code.trim();
    let mut uri = if code.starts_with("otpauth://") {
        url::Url::parse(code).map_err(|_| invalid())?
    } else {
        let mut uri = url::Url::parse("otpauth://totp/").map_err(|_| invalid())?;
        uri.set_path(title);
        uri.query_pairs_mut().append_pair("secret", code);
        uri
    };
    // Authenticator apps assume six digits and unpadded, spaced base32;
    // the KeePass reader assumes neither.
    let mut pairs = uri
        .query_pairs()
        .map(|(k, v)| (k.into_owned(), v.into_owned()))
        .collect::<Vec<_>>();
    for (key, value) in &mut pairs {
        if key == "secret" {
            let mut secret = value.replace([' ', '-', '='], "").to_uppercase();
            while secret.len() % 8 != 0 {
                secret.push('=');
            }
            *value = secret;
        }
    }
    if !pairs.iter().any(|(k, _)| k == "digits") {
        pairs.push(("digits".into(), "6".into()));
    }
    uri.query_pairs_mut().clear().extend_pairs(&pairs);
    let uri = uri.to_string();
    uri.parse::<keepass::db::TOTP>().map_err(|_| invalid())?;
    Ok(uri)
}

/// Variables a saved key must never replace: what a shell, a sandbox, the
/// dynamic loader or Hexbot itself reads.
fn reserved_variable(name: &str) -> bool {
    const EXACT: &[&str] = &[
        "PATH",
        "HOME",
        "USER",
        "LOGNAME",
        "SHELL",
        "PWD",
        "OLDPWD",
        "TMPDIR",
        "TERM",
        "LANG",
        "IFS",
        "ENV",
        "BASH_ENV",
        "PS4",
        "PROMPT_COMMAND",
        "SSH_AUTH_SOCK",
        "SSH_AGENT_PID",
        "NODE_OPTIONS",
        "PYTHONPATH",
        "PYTHONSTARTUP",
        "PERL5OPT",
        "RUBYOPT",
        "GIT_SSH",
        "GIT_SSH_COMMAND",
        "GIT_ASKPASS",
        "SSH_ASKPASS",
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "NO_PROXY",
        "JAVA_TOOL_OPTIONS",
        "PYTHONHOME",
        "PERL5LIB",
        "RUBYLIB",
        "ZDOTDIR",
    ];
    let upper = name.to_ascii_uppercase();
    EXACT.contains(&upper.as_str())
        || [
            "LD_",
            "DYLD_",
            "HEXBOT_",
            "HERMES_",
            "LC_",
            "BASH_FUNC_",
            "GIT_CONFIG",
        ]
        .iter()
        .any(|prefix| upper.starts_with(prefix))
}

/// The environment variable an API key is given as.
pub fn variable(name: &str) -> Result<String> {
    let name = name.trim();
    let valid = !name.is_empty()
        && name.len() <= 64
        && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
        && !name.starts_with(|c: char| c.is_ascii_digit());
    if !valid {
        return Err(Error::new(
            4202,
            "The variable must be letters, digits and _, such as OPENAI_API_KEY.",
        ));
    }
    if reserved_variable(name) {
        return Err(Error::new(
            4202,
            format!("{name} is used by the shell or Hexbot. Choose another name."),
        ));
    }
    Ok(name.to_owned())
}

/// A variable for a key nobody named: `OpenAI` gives `OPENAI_API_KEY`.
pub fn default_variable(title: &str) -> String {
    let mut name = String::new();
    for c in title.chars() {
        if c.is_ascii_alphanumeric() {
            name.push(c.to_ascii_uppercase());
        } else if !name.ends_with('_') && !name.is_empty() {
            name.push('_');
        }
    }
    let name = name.trim_end_matches('_').to_owned();
    let name = if name.is_empty() || name.starts_with(|c: char| c.is_ascii_digit()) {
        format!("API{}", if name.is_empty() { "" } else { "_" }) + &name
    } else {
        name
    };
    let name = if ["KEY", "TOKEN", "SECRET"]
        .iter()
        .any(|end| name.ends_with(end))
    {
        name
    } else {
        format!("{name}_API_KEY")
    };
    // Always one saving accepts: never a name the shell, the loader or
    // Hexbot reads (HEXBOT_..., LD_...), and never longer than 64.
    let name = if reserved_variable(&name) {
        format!("API_{name}")
    } else {
        name
    };
    name.chars().take(64).collect()
}

/// A private key in OpenSSH's format that its passphrase opens: the key,
/// opened, and whether it had a passphrase.
fn check_private_key(text: &str, passphrase: Option<&str>) -> Result<(ssh_key::PrivateKey, bool)> {
    let key = ssh_key::PrivateKey::from_openssh(text.trim().as_bytes()).map_err(|_| {
        Error::new(
            4202,
            if text.contains("BEGIN RSA PRIVATE KEY") || text.contains("BEGIN EC PRIVATE KEY") || text.contains("BEGIN PRIVATE KEY") {
                "That key is in an older format. Convert it first with ssh-keygen -p -f <key file>, then paste it again."
            } else {
                "That isn't an OpenSSH private key. Paste the whole file, from -----BEGIN OPENSSH PRIVATE KEY----- to the end."
            },
        )
    })?;
    if key.is_encrypted() {
        // The file sets how long opening it takes. ssh-keygen uses 16 rounds
        // and hardening guides 100; far more would hold up a card or a
        // command while the vault waits.
        if let ssh_key::Kdf::Bcrypt { rounds, .. } = key.kdf()
            && *rounds > MAX_KDF_ROUNDS
        {
            return Err(Error::new(
                4202,
                format!(
                    "This key takes too long to open ({rounds} rounds). Save it again with ssh-keygen -p -a 100 -f <key file>."
                ),
            ));
        }
        let passphrase = passphrase
            .filter(|p| !p.is_empty())
            .ok_or_else(|| Error::new(4202, "This key has a passphrase. Enter it too."))?;
        let opened = key
            .decrypt(passphrase)
            .map_err(|_| Error::new(4202, "That passphrase doesn't open the key."))?;
        return Ok((opened, true));
    }
    Ok((key, false))
}

pub(crate) fn card_type(kind: &str) -> bool {
    !matches!(kind, "ssh_key" | "api_key" | "login" | "document")
        && remote_types().get(kind).is_some()
}
pub(crate) fn card_fields(kind: &str, secret: &str) -> Result<Value> {
    let invalid = || Error::new(4202, "Fill in at least one field.");
    let values: Value = serde_json::from_str(secret).map_err(|_| invalid())?;
    let fields = values.as_object().ok_or_else(invalid)?;
    if !fields
        .values()
        .any(|v| v.as_str().is_some_and(|s| !s.trim().is_empty()))
    {
        return Err(invalid());
    }
    for key in fields.keys() {
        if key != "notes"
            && !(if kind == "identity" {
                IDENTITY.iter().any(|(id, _, _)| key == id)
            } else {
                remote_types()[kind][3]
                    .as_array()
                    .is_some_and(|fs| fs.iter().any(|f| f[0] == *key))
            })
        {
            return Err(invalid());
        }
        text_up_to(
            &values,
            key,
            if key == "notes" { MAX_KEY } else { MAX_FIELD },
        )?;
    }
    if kind == "password" && text(&values, "password")?.is_none_or(str::is_empty) {
        return Err(invalid());
    }
    Ok(values)
}

/// What a key card sends, checked before the card settles, so a wrong key
/// or passphrase keeps the card open for another try.
pub fn check_card_secret(kind: &str, secret: &str, passphrase: &str) -> Result<()> {
    if passphrase.len() > MAX_FIELD {
        return Err(Error::new(4202, "That passphrase is too long."));
    }
    if secret.len() > MAX_KEY {
        return Err(Error::new(4202, "That key is too long."));
    }
    match kind {
        kind if card_type(kind) => card_fields(kind, secret).map(|_| ()),
        "ssh_key" => match check_private_key(secret, Some(passphrase))? {
            // A passphrase given for a key that has none would be dropped.
            (_, false) if !passphrase.is_empty() => Err(Error::new(
                4202,
                "This key has no passphrase. Leave it empty.",
            )),
            _ => Ok(()),
        },
        _ if secret.contains('\0') => Err(Error::new(4202, "A key can't contain a NUL character.")),
        _ if secret.trim().chars().count() < 8 => {
            Err(Error::new(4202, "That key is too short to be an API key."))
        }
        _ if secret.trim().len() > MAX_FIELD => Err(Error::new(4202, "That key is too long.")),
        _ => Ok(()),
    }
}

/// A new Ed25519 key in OpenSSH's format.
pub fn new_private_key(comment: &str) -> Result<Zeroizing<String>> {
    let mut key =
        ssh_key::PrivateKey::random(&mut ssh_key::rand_core::OsRng, ssh_key::Algorithm::Ed25519)
            .map_err(|e| Error::new(5300, format!("Hexbot couldn't make a key: {e}")))?;
    // One line, as an OpenSSH public key's comment must be.
    key.set_comment(comment.replace(|c: char| c.is_control(), " ").trim());
    key.to_openssh(ssh_key::LineEnding::LF)
        .map_err(|e| Error::new(5300, format!("Hexbot couldn't make a key: {e}")))
}

/// How long a new password is unless asked otherwise, and what may be asked.
pub const PASSWORD_LENGTH: usize = 24;
pub const PASSWORD_LENGTHS: std::ops::RangeInclusive<usize> = 8..=128;

/// A new random password with at least one lowercase letter, capital, digit
/// and symbol, as sites' rules ask. The symbols are ones most sites take.
pub fn new_password(length: usize) -> Zeroizing<String> {
    use rand::seq::SliceRandom;
    const KINDS: [&[u8]; 4] = [
        b"abcdefghijklmnopqrstuvwxyz",
        b"ABCDEFGHIJKLMNOPQRSTUVWXYZ",
        b"0123456789",
        b"-_.!@#*",
    ];
    let mut rng = rand::rngs::OsRng;
    let all = KINDS.concat();
    let mut picked = Zeroizing::new(
        KINDS
            .into_iter()
            .chain(std::iter::repeat(all.as_slice()))
            .take(length)
            .map(|set| *set.choose(&mut rng).expect("a set of characters"))
            .collect::<Vec<u8>>(),
    );
    picked.shuffle(&mut rng);
    Zeroizing::new(picked.iter().map(|byte| *byte as char).collect())
}

/// Creates an item (no `id`) or changes one. Fields left out stay; an empty
/// `code` removes the one-time code key. New items go to every bot unless
/// `bots` says otherwise. An item's type is chosen when it is created.
///
/// Secrets by type: a login's `password` and `code`, an API key's `key`, an
/// SSH key's `private_key` and `passphrase`, and an identity's `fields`, an
/// object of the keys in [IDENTITY] where an empty value clears one.
pub fn save(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    save_inner(home, owner, p, None, None)
}

/// Async variant of [save] that prepares the encrypted temp file on a
/// blocking thread outside `dispatch_gate` and serializes only the final
/// atomic rename and epoch update with `dispatch_gate`.
pub async fn save_async(home: &Path, owner: &str, p: &Value) -> Result<Value> {
    let home = home.to_owned();
    let owner = owner.to_owned();
    let p = p.clone();
    tokio::task::spawn_blocking(move || {
        let gate = crate::computers::dispatch_gate(&home);
        save_inner(&home, &owner, &p, Some(&gate), None)
    })
    .await
    .map_err(|e| Error::new(5200, format!("vault save failed: {e}")))?
}

/// Cancellation-aware [save_async] for bot tool mutations: checks `check_stop`
/// atomically under `dispatch_critical` right before renaming `vault.kdbx` so
/// an aborted worker cannot commit after Stop returns, and runs `on_commit`
/// inside the worker immediately after a successful rename so clients still
/// observe the refresh even if the awaiting tool task is cancelled right after.
pub async fn save_async_checked(
    home: &Path,
    owner: &str,
    p: &Value,
    check_stop: crate::computers::Check,
    on_commit: impl FnOnce() + Send + 'static,
) -> Result<Value> {
    let home = home.to_owned();
    let owner = owner.to_owned();
    let p = p.clone();
    tokio::task::spawn_blocking(move || {
        check_stop()?;
        let gate = crate::computers::dispatch_gate(&home);
        let saved = save_inner(&home, &owner, &p, Some(&gate), Some(check_stop))?;
        on_commit();
        Ok(saved)
    })
    .await
    .map_err(|e| Error::new(5200, format!("vault save failed: {e}")))?
}

fn save_inner(
    home: &Path,
    owner: &str,
    p: &Value,
    gate: Option<&tokio::sync::Mutex<()>>,
    check_stop: Option<crate::computers::Check>,
) -> Result<Value> {
    let (bots, bot_epochs) = bots_param(home, owner, p)?;
    let url = text(p, "url")?.map(str::trim);
    if let Some(url) = url
        && !url.is_empty()
        && host(url).is_none()
    {
        return Err(Error::new(
            4202,
            "The site must be an http or https address.",
        ));
    }
    let title = text(p, "title")?.map(str::trim);
    let variable_given = text(p, "variable")?
        .map(str::trim)
        .filter(|v| !v.is_empty())
        .map(variable)
        .transpose()?;
    let private_key = text_up_to(p, "private_key", MAX_KEY)?
        .map(str::trim)
        .filter(|k| !k.is_empty());
    let passphrase = text(p, "passphrase")?;
    let _lock = lock(home, owner)?;
    if let Some(expected) = p["provider"].as_str()
        && expected != provider(home, owner)?
    {
        return Err(changed_elsewhere());
    }
    if let Some(mut remote) = Remote::open(home, owner)? {
        return remote.save(p, (bots, bot_epochs), gate, check_stop);
    }
    let mut vault = load_or_new(home, owner)?;
    let (id, kind) = match text(p, "id")? {
        Some(id) => {
            let id = active_id(&vault.db, id)?;
            let entry = vault.db.entry(id).ok_or_else(not_found)?;
            let kind = kind_of(&entry);
            // A change from a list someone else changed meanwhile would
            // give back a bot they took away: refused, to be looked at again.
            if let Some(expected) = p.get("expected_bots") {
                let sorted = |bots: Option<Vec<String>>| {
                    bots.map(|mut bots| {
                        bots.sort();
                        bots.dedup();
                        bots
                    })
                };
                let expected = match expected {
                    Value::Null => None,
                    Value::Array(items) => Some(
                        items
                            .iter()
                            .filter_map(|b| b.as_str().map(str::to_owned))
                            .collect::<Vec<_>>(),
                    ),
                    _ => return Err(Error::new(4202, "expected must be a list or null")),
                };
                if sorted(expected) != sorted(bots_of(&entry)) {
                    return Err(Error::new(
                        4209,
                        "The bots for this item changed elsewhere. Look again, then change them.",
                    ));
                }
            }
            if let Some(asked) = text(p, "type")?
                && Kind::parse(asked)? != kind
            {
                return Err(Error::new(4202, "An item's type can't change."));
            }
            // A card answered after the item changed elsewhere would undo
            // that change, or replace a key for a bot that lost it: refused,
            // to be asked again from the item as it is now.
            if p.get("seen").is_some_and(Value::is_object) || p["for_bot"].is_string() {
                let now = row(&entry, id);
                if let Some(seen) = p.get("seen").filter(|seen| seen.is_object())
                    && (CARD_FIELDS.iter().any(|key| now[*key] != seen[*key])
                        || seen["revision"].as_str() != Some(revision_of(&entry).as_str()))
                {
                    return Err(Error::new(
                        4209,
                        "This item changed while the card was open. Ask again to see it as it is now.",
                    ));
                }
                if let Some(bot) = p["for_bot"].as_str()
                    && !allowed(&now, bot)
                {
                    return Err(Error::new(
                        4302,
                        "That item isn't shared with you any more.",
                    ));
                }
            }
            (id, kind)
        }
        None => {
            let kind = Kind::parse(text(p, "type")?.unwrap_or("login"))?;
            let named = title.is_some_and(|t| !t.is_empty());
            match kind {
                Kind::Login => {
                    if url.is_none_or(str::is_empty) && !named {
                        return Err(Error::new(4202, "A login needs a site or a name."));
                    }
                    if text(p, "password")?.is_none_or(str::is_empty) {
                        return Err(Error::new(4202, "Enter the password."));
                    }
                }
                Kind::ApiKey => {
                    if !named && url.is_none_or(str::is_empty) {
                        return Err(Error::new(4202, "An API key needs a name."));
                    }
                    if text(p, "key")?.is_none_or(|k| k.trim().is_empty()) {
                        return Err(Error::new(4202, "Enter the key."));
                    }
                }
                Kind::SshKey => {
                    if private_key.is_none() {
                        return Err(Error::new(4202, "Paste the private key."));
                    }
                }
                Kind::Identity => {
                    if !named {
                        return Err(Error::new(4202, "An identity needs a name."));
                    }
                }
            }
            let id = vault.db.root_mut().add_entry().id();
            (id, kind)
        }
    };
    let checked_key = match (kind, private_key) {
        (Kind::SshKey, Some(text)) => Some(check_private_key(text, passphrase)?),
        _ => None,
    };
    let code = match (kind, text(p, "code")?) {
        (Kind::Login, Some(code)) if !code.trim().is_empty() => {
            let name = title
                .filter(|t| !t.is_empty())
                .map(str::to_owned)
                .or_else(|| url.and_then(host))
                .unwrap_or_else(|| "Hexbot".into());
            Some(Some(otp_uri(code, &name)?))
        }
        (Kind::Login, Some(_)) => Some(None),
        _ => None,
    };
    let identity = match (kind, p.get("fields")) {
        (Kind::Identity, Some(Value::Object(given))) => {
            let mut out = vec![];
            for (key, value) in given {
                let (_, name, protect) = IDENTITY
                    .iter()
                    .find(|(k, _, _)| k == key)
                    .ok_or_else(|| Error::new(4202, format!("unknown identity field: {key}")))?;
                let value = match value {
                    Value::Null => "",
                    Value::String(s) if s.len() <= MAX_FIELD => s.as_str(),
                    Value::String(_) => {
                        return Err(Error::new(4202, format!("{key} is too long")));
                    }
                    _ => return Err(Error::new(4202, format!("{key} must be text"))),
                };
                out.push((*name, value.trim().to_owned(), *protect));
            }
            out
        }
        (Kind::Identity, Some(Value::Null) | None) => vec![],
        (Kind::Identity, Some(_)) => {
            return Err(Error::new(4202, "fields must be an object"));
        }
        _ => vec![],
    };
    let mut fetched = None;
    let mut entry = vault.db.entry_mut(id).ok_or_else(not_found)?;
    if kind != Kind::Login {
        set_custom(&mut entry, TYPE, Some(kind.name().into()));
    }
    if let Some(title) = title {
        entry.set_unprotected(fields::TITLE, title);
    }
    if let Some(url) = url {
        if url != entry.get_url().unwrap_or("") {
            // Another site wants its own icon, when Hexbot fetched this one;
            // an icon the user chose in a KeePass app stays.
            // Hexbot's only if it is still the very icon Hexbot set.
            let set = hexbot_icon(&entry.as_ref());
            set_custom(&mut entry, ICON_CHECK, None);
            if let Some((icon, made)) = set {
                entry.set_icon_none();
                if made {
                    fetched = Some(icon);
                }
            }
        }
        entry.set_unprotected(fields::URL, url);
    }
    if let Some(username) = text(p, "username")? {
        entry.set_unprotected(fields::USERNAME, username);
    }
    if let Some(notes) = text(p, "notes")? {
        entry.set_unprotected(fields::NOTES, notes);
    }
    match kind {
        Kind::Login => {
            if let Some(password) = text(p, "password")?.filter(|p| !p.is_empty()) {
                entry.set_protected(fields::PASSWORD, password);
            }
            match code {
                Some(Some(uri)) => entry.set_protected(fields::OTP, uri),
                Some(None) => {
                    entry.fields.remove(fields::OTP);
                }
                None => {}
            }
        }
        Kind::ApiKey => {
            if let Some(key) = text(p, "key")?.map(str::trim).filter(|k| !k.is_empty()) {
                // A command's environment can't hold one with a NUL in it.
                if key.contains('\0') {
                    return Err(Error::new(4202, "A key can't contain a NUL character."));
                }
                // A shorter one would hide ordinary words in what commands print.
                if key.chars().count() < 8 {
                    return Err(Error::new(4202, "That key is too short to be an API key."));
                }
                entry.set_protected(fields::PASSWORD, key);
            }
            let current = field(&entry, VARIABLE).to_owned();
            let name = match variable_given {
                Some(name) => name,
                None if current.is_empty() => default_variable(
                    entry
                        .get_title()
                        .filter(|t| !t.is_empty())
                        .or(url.and_then(host).as_deref())
                        .unwrap_or("API"),
                ),
                None => current,
            };
            entry.set_unprotected(VARIABLE, name);
        }
        Kind::SshKey => {
            if let Some(host) = text(p, "host")? {
                entry.set_unprotected(HOST, host.trim());
            }
            if let Some((key, encrypted)) = &checked_key {
                let text = Zeroizing::new(format!("{}\n", private_key.unwrap_or("").trim()));
                let name = match key.algorithm() {
                    ssh_key::Algorithm::Ed25519 => "id_ed25519".to_owned(),
                    ssh_key::Algorithm::Rsa { .. } => "id_rsa".to_owned(),
                    ssh_key::Algorithm::Ecdsa { .. } => "id_ecdsa".to_owned(),
                    _ => "id_key".to_owned(),
                };
                if let Some(refused) = replace_refusal(&entry.as_ref()) {
                    return Err(refused);
                }
                let old = key_attachment(&entry.as_ref());
                // This item's alone: the old key goes, the new one comes under
                // a name no attachment has, and KeePassXC's settings keep the
                // user's agent options with only the key's name changed.
                if let Some(old) = &old {
                    entry.remove_attachment_by_name(old);
                }
                let taken =
                    |candidate: &str| entry.as_ref().attachment_by_name(candidate).is_some();
                let name = (1..)
                    .map(|n| {
                        if n == 1 {
                            name.clone()
                        } else {
                            format!("{name}-{n}")
                        }
                    })
                    .find(|candidate| !taken(candidate))
                    .unwrap_or(name);
                entry.add_attachment(
                    name.clone(),
                    keepass::db::Value::protected(text.as_bytes().to_vec()),
                );
                let settings = settings_naming(&entry.as_ref(), &name);
                entry.add_attachment(KEEAGENT, keepass::db::Value::unprotected(settings));
                if let Ok(public) = key.public_key().to_openssh() {
                    entry.set_unprotected(PUBLIC_KEY, public);
                }
                if entry.get_title().is_none_or(str::is_empty) {
                    let comment = key.comment().trim();
                    entry.set_unprotected(
                        fields::TITLE,
                        if comment.is_empty() {
                            "SSH key"
                        } else {
                            comment
                        },
                    );
                }
                // A key without a passphrase has none: one given would be dropped.
                match passphrase.filter(|p| !p.is_empty()) {
                    Some(passphrase) if *encrypted => {
                        entry.set_protected(fields::PASSWORD, passphrase);
                    }
                    Some(_) => {
                        return Err(Error::new(
                            4202,
                            "This key has no passphrase. Leave it empty.",
                        ));
                    }
                    None => {
                        entry.fields.remove(fields::PASSWORD);
                    }
                }
            } else if let Some(passphrase) = passphrase.filter(|p| !p.is_empty()) {
                // A new passphrase alone must still open the saved key.
                if reads_from_file(&entry.as_ref()) {
                    return Err(Error::new(4202, FROM_FILE));
                }
                let saved = private_key_text(&entry.as_ref()).unwrap_or_default();
                let (_, encrypted) = check_private_key(&saved, Some(passphrase))?;
                if !encrypted {
                    return Err(Error::new(4202, "This key has no passphrase."));
                }
                entry.set_protected(fields::PASSWORD, passphrase);
            }
        }
        Kind::Identity => {
            for (name, value, protect) in identity {
                if value.is_empty() {
                    entry.fields.remove(name);
                } else if protect {
                    entry.set_protected(name, value);
                } else {
                    entry.set_unprotected(name, value);
                }
            }
        }
    }
    if let Some(bots) = &bots {
        set_bots_of(&mut entry, bots.as_deref());
    }
    let now = keepass::db::Times::now();
    entry.times.last_modification = Some(now);
    if entry.times.creation.is_none() {
        entry.times.creation = Some(now);
    }
    let item = row(&entry.as_ref(), id);
    // The fetched icon goes with its last item; other icons are the user's.
    if let Some(icon) = fetched
        && !icon_in_use(&vault.db, icon)
        && let Some(icon) = vault.db.custom_icon_mut(icon)
    {
        icon.remove();
    }
    let staged = stage_persist(home, owner, &mut vault)?;
    finish_staged(
        home,
        &mut vault,
        staged,
        item["id"].as_str(),
        &bot_epochs,
        gate,
        check_stop,
    )?;
    Ok(item)
}

pub fn delete(home: &Path, owner: &str, id: &str) -> Result<()> {
    delete_inner(home, owner, id, None, None)
}

/// Async variant of [delete] that prepares the encrypted temp file on a
/// blocking thread outside `dispatch_gate` and serializes only the final
/// atomic rename and epoch update with `dispatch_gate`.
pub async fn delete_async(home: &Path, owner: &str, id: &str) -> Result<()> {
    let home = home.to_owned();
    let owner = owner.to_owned();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        let gate = crate::computers::dispatch_gate(&home);
        delete_inner(&home, &owner, &id, Some(&gate), None)
    })
    .await
    .map_err(|e| Error::new(5200, format!("vault delete failed: {e}")))?
}

/// Cancellation-aware [delete_async] for bot tool mutations.
pub async fn delete_async_checked(
    home: &Path,
    owner: &str,
    id: &str,
    check_stop: crate::computers::Check,
    on_commit: impl FnOnce() + Send + 'static,
) -> Result<()> {
    let home = home.to_owned();
    let owner = owner.to_owned();
    let id = id.to_owned();
    tokio::task::spawn_blocking(move || {
        check_stop()?;
        let gate = crate::computers::dispatch_gate(&home);
        delete_inner(&home, &owner, &id, Some(&gate), Some(check_stop))?;
        on_commit();
        Ok(())
    })
    .await
    .map_err(|e| Error::new(5200, format!("vault delete failed: {e}")))?
}

fn delete_inner(
    home: &Path,
    owner: &str,
    id: &str,
    gate: Option<&tokio::sync::Mutex<()>>,
    check_stop: Option<crate::computers::Check>,
) -> Result<()> {
    let raw_id = id;
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return remote.delete(id, gate, check_stop);
    }
    let mut vault = load(home, owner)?.ok_or_else(not_found)?;
    let id = active_id(&vault.db, id)?;
    // An icon Hexbot fetched for it goes with its last item.
    let fetched = vault
        .db
        .entry(id)
        .and_then(|entry| hexbot_icon(&entry))
        .and_then(|(icon, made)| made.then_some(icon));
    vault.db.entry_mut(id).ok_or_else(not_found)?.remove();
    vault
        .db
        .deleted_objects
        .insert(id.uuid(), Some(keepass::db::Times::now()));
    if let Some(icon) = fetched
        && !icon_in_use(&vault.db, icon)
        && let Some(icon) = vault.db.custom_icon_mut(icon)
    {
        icon.remove();
    }
    let staged = stage_persist(home, owner, &mut vault)?;
    finish_staged(
        home,
        &mut vault,
        staged,
        Some(raw_id),
        &[],
        gate,
        check_stop,
    )?;
    Ok(())
}

/// A deleted bot leaves every item's list in every vault, so a later bot
/// with its name gets nothing it was not given. Bot deletion keeps the name
/// reserved until this succeeds; a locked vault fails it.
pub fn forget_bot(home: &Path, bot: &str) -> Result<()> {
    let users = match std::fs::read_dir(home.join("users")) {
        Ok(users) => users,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e.into()),
    };
    for user in users {
        if let Some(owner) = user?.file_name().to_str() {
            forget_in(home, owner, bot)?;
        }
    }
    Ok(())
}
fn lock_dispatch_gate_sync(home: &Path) -> tokio::sync::OwnedMutexGuard<()> {
    let gate = crate::computers::dispatch_gate(home);
    match gate.clone().try_lock_owned() {
        Ok(guard) => guard,
        Err(_) => std::thread::spawn(move || gate.blocking_lock_owned())
            .join()
            .unwrap_or_else(|e| std::panic::resume_unwind(e)),
    }
}
fn forget_in(home: &Path, owner: &str, bot: &str) -> Result<()> {
    let _lock = lock(home, owner)?;
    onepassword::forget(home, owner, bot)?;
    let Some(mut vault) = load(home, owner)? else {
        return Ok(());
    };
    let mut changed_ids = Vec::new();
    vault.db.foreach_entry_mut(|mut entry| {
        if let Some(bots) = bots_of(&entry)
            && bots.iter().any(|b| b == bot)
        {
            let kept = bots.into_iter().filter(|b| b != bot).collect::<Vec<_>>();
            set_bots_of(&mut entry, Some(&kept));
            changed_ids.push(entry.id().uuid().to_string());
        }
    });
    if !changed_ids.is_empty() {
        let staged = stage_persist(home, owner, &mut vault)?;
        #[cfg(test)]
        crate::computers::signal_dispatch_wait(home);
        {
            let _guard = lock_dispatch_gate_sync(home);
            if file_stamp(home, owner)? != staged.expected_stamp {
                return Err(changed_elsewhere());
            }
            staged
                .tmp
                .persist(&staged.path)
                .map_err(|e| Error::from(e.error))?;
            for id in &changed_ids {
                crate::computers::bump_vault_item_epoch(home, id);
            }
        }
        #[cfg(unix)]
        std::fs::File::open(&staged.parent)?.sync_all()?;
        vault.read = Some(staged.digest);
    }
    Ok(())
}

/// A field for the daemon to type: a login's `username`, `password` or
/// `code` (the one-time code for now), or an identity's field by its key.
fn field_value(entry: &keepass::db::EntryRef<'_>, name: &str) -> Result<String> {
    let kind = kind_of(entry);
    let value = match (kind, name) {
        (Kind::Login, "username") => entry.get_username().map(str::to_owned),
        (Kind::Login, "password") => entry.get_password().map(str::to_owned),
        (Kind::Login, "code") => match entry.get_otp() {
            Ok(otp) => Some(
                otp.value_now()
                    .map_err(|_| Error::new(5300, "The clock is wrong."))?
                    .code,
            ),
            Err(_) => None,
        },
        (Kind::Login, other) => {
            return Err(Error::new(
                4202,
                format!("unknown field: {other}. Use username, password or code."),
            ));
        }
        (Kind::Identity, key) => {
            let (_, label, _) = IDENTITY.iter().find(|(k, _, _)| *k == key).ok_or_else(|| {
                Error::new(
                    4202,
                    format!(
                        "unknown field: {key}. Use one of {}.",
                        IDENTITY
                            .iter()
                            .map(|(k, _, _)| *k)
                            .collect::<Vec<_>>()
                            .join(", ")
                    ),
                )
            })?;
            entry.get(label).map(str::to_owned)
        }
        (_, _) => {
            return Err(Error::new(
                4202,
                format!(
                    "An {} isn't typed into pages. Give it to a command with the bash tool's vault instead.",
                    kind.noun()
                ),
            ));
        }
    };
    value.filter(|v| !v.is_empty()).ok_or_else(|| {
        Error::new(
            4204,
            format!(
                "This {} has no saved {name}. Ask the user to add it in Settings, Vault.",
                kind.named()
            ),
        )
    })
}

/// Refused when `bot` may not use the entry; `None` is the primary bot.
fn usable_by(entry: &keepass::db::EntryRef<'_>, bot: Option<&str>) -> Result<()> {
    match (bot, bots_of(entry)) {
        (Some(bot), Some(bots)) if !bots.iter().any(|b| b == bot) => Err(Error::new(
            4302,
            "That item isn't shared with you. Use one from list, or ask the user.",
        )),
        _ => Ok(()),
    }
}

/// A field for the daemon to type, read with the check that `bot` may still
/// use the item, in one read of the vault.
pub fn secret(home: &Path, owner: &str, id: &str, name: &str) -> Result<String> {
    fill_values(home, owner, id, None, &[name]).map(|read| read.values[0].clone())
}
pub fn fill_values(
    home: &Path,
    owner: &str,
    id: &str,
    bot: Option<&str>,
    names: &[&str],
) -> Result<FillRead> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return remote.fill(id, bot, names);
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let entry = vault
        .db
        .entry(active_id(&vault.db, id)?)
        .ok_or_else(not_found)?;
    usable_by(&entry, bot)?;
    // An identity's address typed with its line breaks would press Enter
    // and could send a form half filled: its lines are joined instead.
    let identity = kind_of(&entry) == Kind::Identity;
    let values = names
        .iter()
        .map(|name| {
            let value = field_value(&entry, name)?;
            if !identity {
                return Ok(value);
            }
            let value = one_line(&value);
            if value.is_empty() {
                return Err(Error::new(
                    4204,
                    format!("This identity has no saved {}.", name.replace('_', " ")),
                ));
            }
            Ok(value)
        })
        .collect::<Result<_>>()?;
    // From the same read: the card names this title, and a fill typed later
    // checks the item is still the one the user allowed.
    Ok(FillRead {
        revision: fill_revision(&entry),
        title: display_title(&entry),
        values,
    })
}

/// One read of what a fill types: the values, the title its card shows,
/// and the item's revision, all from the same read of the vault.
pub struct FillRead {
    pub revision: String,
    pub title: String,
    pub values: Vec<String>,
}

/// What a fill's approval saw of an item: its site and everything a fill
/// could type (a one-time code's key, not the code, so a code that rolls
/// over is no change), salted for this daemon process.
fn fill_revision(entry: &keepass::db::EntryRef<'_>) -> String {
    let mut parts = vec![
        kind_of(entry).name(),
        entry.get_title().unwrap_or(""),
        entry.get_url().unwrap_or(""),
        entry.get_username().unwrap_or(""),
        entry.get_password().unwrap_or(""),
        entry.get_raw_otp_value().unwrap_or(""),
    ];
    parts.extend(
        IDENTITY
            .iter()
            .map(|(_, label, _)| entry.get(label).unwrap_or("")),
    );
    salted(&parts)
}

/// Lines joined with ", ", blank ones dropped: "1 Queen St\nAuckland" is
/// typed as "1 Queen St, Auckland".
fn one_line(value: &str) -> String {
    value
        .lines()
        .map(str::trim)
        .filter(|line| !line.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

/// What a command gets from an item: an API key's variable and value, or
/// an SSH key with its passphrase taken off, in OpenSSH's format.
pub enum CommandSecret {
    Env {
        variable: String,
        value: Zeroizing<String>,
    },
    Ssh {
        private_key: Zeroizing<String>,
    },
}

/// A command's item as its approval shows it and, when leased, what the
/// command gets.
pub struct CommandItem {
    /// "OpenAI API key (as $OPENAI_API_KEY)", "Deploy SSH key (for git@github.com)".
    pub label: String,
    pub title: String,
    pub revision: String,
    pub secret: Option<CommandSecret>,
}

fn command_item_required() -> Error {
    Error::new(
        4202,
        "Bash accepts only API keys and SSH keys. Use hexbot_vault ssh with a Login for SSH password authentication, or fill for web forms.",
    )
}

/// One read of the vault for a command's items: that `bot` may use each
/// (`None` is the primary bot), that each is an API key or an SSH key, what
/// the approval shows, a digest of its secrets, and with `secrets` what the
/// command gets. One read, so nothing changes between the check and the key.
pub fn command_items(
    home: &Path,
    owner: &str,
    ids: &[&str],
    bot: Option<&str>,
    secrets: bool,
) -> Result<Vec<CommandItem>> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return remote.commands(ids, bot, secrets);
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let mut variables = std::collections::HashSet::new();
    ids.iter()
        .map(|id| {
            let entry = vault
                .db
                .entry(active_id(&vault.db, id)?)
                .ok_or_else(not_found)?;
            usable_by(&entry, bot)?;
            let title = display_title(&entry);
            let label = match kind_of(&entry) {
                Kind::ApiKey => {
                    // Two keys in one variable: the command would get one of them.
                    let variable = variable_of(&entry)?;
                    if !variables.insert(variable.clone()) {
                        return Err(Error::new(
                            4202,
                            format!(
                                "Two of these keys use ${variable}. Give the command one of them."
                            ),
                        ));
                    }
                    format!("{title} API key (as ${variable})")
                }
                Kind::SshKey => match field(&entry, HOST) {
                    "" => format!("{title} SSH key"),
                    host => format!("{title} SSH key (for {host})"),
                },
                _ => return Err(command_item_required()),
            };
            Ok(CommandItem {
                label,
                revision: revision_of(&entry),
                secret: if secrets {
                    Some(command_secret(&entry)?)
                } else {
                    None
                },
                title,
            })
        })
        .collect()
}

/// The variable a command gets an API key in, checked as saving checks it:
/// a KeePass app can set one, such as PATH, that Settings never would.
fn variable_of(entry: &keepass::db::EntryRef<'_>) -> Result<String> {
    let name = match field(entry, VARIABLE) {
        "" => default_variable(entry.get_title().unwrap_or("API")),
        name => name.to_owned(),
    };
    variable(&name).map_err(|e| {
        Error::new(
            4202,
            format!("{} Ask the user to fix it in Settings, Vault.", e.message),
        )
    })
}

fn command_secret(entry: &keepass::db::EntryRef<'_>) -> Result<CommandSecret> {
    match kind_of(entry) {
        Kind::ApiKey => {
            let value = entry
                .get_password()
                .filter(|v| !v.is_empty())
                .ok_or_else(|| {
                    Error::new(
                        4204,
                        "This API key has no saved key. Ask the user to add it in Settings, Vault.",
                    )
                })?;
            // As saving requires: a shorter one, set in a KeePass app, couldn't
            // be hidden from what the command prints.
            if value.contains('\0') {
                return Err(Error::new(
                    4202,
                    "This API key contains a NUL character, which a command can't be given. Ask the user to fix it in Settings, Vault.",
                ));
            }
            if value.chars().count() < 8 {
                return Err(Error::new(
                    4202,
                    "This API key is too short to be hidden from the command's output. Ask the user to fix it in Settings, Vault.",
                ));
            }
            Ok(CommandSecret::Env {
                variable: variable_of(entry)?,
                value: Zeroizing::new(value.to_owned()),
            })
        }
        _ => {
            if reads_from_file(entry) {
                return Err(Error::new(
                    4204,
                    "KeePassXC reads this SSH key from a file on the user's computer, so Hexbot can't give it to a command. Ask the user to add it to the vault as a new SSH key.",
                ));
            }
            let text = private_key_text(entry).ok_or_else(|| {
                Error::new(
                    4204,
                    "This SSH key has no saved private key, or KeePassXC's settings for it name none. Ask the user to add it in Settings, Vault.",
                )
            })?;
            let (key, _) = check_private_key(&text, entry.get_password())?;
            let private_key = key
                .to_openssh(ssh_key::LineEnding::LF)
                .map_err(|e| Error::new(5300, format!("Hexbot couldn't read the key: {e}")))?;
            Ok(CommandSecret::Ssh { private_key })
        }
    }
}

/// What a command's approval saw of an item: a digest of its secrets, salted
/// for this daemon process, so a key changed after the approval is refused
/// and the digest says nothing outside it.
fn revision_of(entry: &keepass::db::EntryRef<'_>) -> String {
    let key = private_key_text(entry).unwrap_or_default();
    salted(&[
        kind_of(entry).name(),
        // What the approval named the item by: the title it shows (its site
        // when it has none) and an SSH key's host.
        &display_title(entry),
        field(entry, HOST),
        entry.get_password().unwrap_or(""),
        // The variable the command would get, as the approval named it, so
        // a rename that changes a derived one is a change.
        &variable_of(entry).unwrap_or_default(),
        key.as_str(),
    ])
}

/// A digest of `parts`, salted for this daemon process, so it says nothing
/// outside it.
fn salted(parts: &[&str]) -> String {
    use sha2::Digest;
    static SALT: OnceLock<[u8; 32]> = OnceLock::new();
    let salt = SALT.get_or_init(|| {
        let mut bytes = [0u8; 32];
        rand::Rng::fill(&mut rand::thread_rng(), &mut bytes);
        bytes
    });
    let mut digest = sha2::Sha256::new();
    digest.update(salt);
    for part in parts {
        digest.update((part.len() as u64).to_le_bytes());
        digest.update(part.as_bytes());
    }
    digest.finalize()[..16]
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect()
}

/// Everything about one item, for its owner in Settings.
fn reveal(home: &Path, owner: &str, id: &str) -> Result<Value> {
    let _lock = lock(home, owner)?;
    if let Some(remote) = Remote::open(home, owner)? {
        return remote.get(id, true);
    }
    let vault = load(home, owner)?.ok_or_else(not_found)?;
    let id = active_id(&vault.db, id)?;
    let entry = vault.db.entry(id).ok_or_else(not_found)?;
    let item = row(&entry, id);
    Ok(match kind_of(&entry) {
        Kind::Login => {
            let code = entry
                .get_otp()
                .ok()
                .and_then(|otp| otp.value_now().ok())
                .map(|c| json!({"code":c.code,"valid_for":c.valid_for.as_secs()}));
            json!({
                "item": item,
                "password": entry.get_password().unwrap_or(""),
                "code": code,
            })
        }
        Kind::ApiKey => json!({"item": item, "key": entry.get_password().unwrap_or("")}),
        Kind::SshKey => json!({
            "item": item,
            "private_key": private_key_text(&entry).map(|t| t.to_string()).unwrap_or_default(),
            "passphrase": entry.get_password().unwrap_or(""),
        }),
        Kind::Identity => json!({
            "item": item,
            "fields": IDENTITY
                .iter()
                .filter_map(|(key, name, _)| entry.get(name).filter(|v| !v.is_empty()).map(|v| (key.to_string(), json!(v))))
                .collect::<serde_json::Map<_, _>>(),
        }),
    })
}

/// Where the vault's key is kept, for Settings: keychain, secret_service,
/// file, or null before the first item.
fn local_store(home: &Path, owner: &str) -> Result<Value> {
    if !vault_path(home, owner)?.exists() {
        return Ok(Value::Null);
    }
    Ok(match key(home, owner) {
        Ok(Some((_, store))) => json!(store.name()),
        _ => json!("locked"),
    })
}

// ------------------------------------------------------------------ icons

/// Every custom icon an item shows, as `data:` URLs by id.
pub fn icons(home: &Path, owner: &str) -> Result<serde_json::Map<String, Value>> {
    use base64::Engine;
    let _lock = lock(home, owner)?;
    if provider(home, owner)? != "local" {
        return Ok(Default::default());
    }
    let Some(vault) = load(home, owner)? else {
        return Ok(Default::default());
    };
    Ok(vault
        .db
        .iter_all_custom_icons()
        .filter(|icon| icon_in_use(&vault.db, icon.id()))
        .map(|icon| {
            let mime = if icon.data.starts_with(b"\x89PNG") {
                "image/png"
            } else if icon.data.starts_with(&[0, 0, 1, 0]) {
                "image/x-icon"
            } else if icon.data.starts_with(b"\xff\xd8") {
                "image/jpeg"
            } else if icon.data.starts_with(b"GIF8") {
                "image/gif"
            } else {
                "image/png"
            };
            let data = base64::engine::general_purpose::STANDARD.encode(&icon.data);
            (
                icon.id().uuid().to_string(),
                json!(format!("data:{mime};base64,{data}")),
            )
        })
        .collect())
}

/// Items whose site has no icon yet and wasn't looked for lately: `(id,
/// url)`. An icon set in a KeePass app stays.
pub fn icons_wanted(home: &Path, owner: &str, retry_after: i64) -> Result<Vec<(String, String)>> {
    let _lock = lock(home, owner)?;
    if provider(home, owner)? != "local" {
        return Ok(vec![]);
    }
    let Some(vault) = load(home, owner)? else {
        return Ok(vec![]);
    };
    let now = chrono::Utc::now().timestamp();
    // A site the network check may have blocked is asked again as soon as
    // the user allows private addresses, not after the wait.
    let private = common::daemon_allows_private_urls(home).unwrap_or(false);
    Ok(vault
        .db
        .iter_all_entries()
        .filter(|e| !binned(&vault.db, e))
        .filter(|e| wants_icon(e))
        .filter(|e| matches!(kind_of(e), Kind::Login | Kind::ApiKey))
        .filter_map(|e| {
            let url = e.get_url()?.trim().to_owned();
            let site = host(&url)?;
            let checked: Value = custom_text(&e, ICON_CHECK)
                .and_then(|t| serde_json::from_str(&t).ok())
                .unwrap_or(Value::Null);
            let fresh = checked["site"] == site.as_str()
                && (!private || checked["private"] == true)
                && checked["at"]
                    .as_i64()
                    .is_some_and(|at| now - at < retry_after);
            (!fresh).then(|| (e.id().uuid().to_string(), url))
        })
        .collect())
}

/// Sets an item's icon from its site, or notes that the site has none, as
/// long as the item still points at `url` and has no icon of its own.
pub fn set_icon(
    home: &Path,
    owner: &str,
    id: &str,
    url: &str,
    png: Option<Vec<u8>>,
) -> Result<bool> {
    // Nobody asked for this one: a vault another app saved meanwhile is read
    // again rather than overwritten, a few times before giving up.
    let mut tries = 0;
    loop {
        match set_icon_once(home, owner, id, url, png.clone()) {
            Err(error) if error.code == CHANGED_ELSEWHERE && tries < 3 => tries += 1,
            other => return other,
        }
    }
}
fn set_icon_once(
    home: &Path,
    owner: &str,
    id: &str,
    url: &str,
    png: Option<Vec<u8>>,
) -> Result<bool> {
    let _lock = lock(home, owner)?;
    let Some(mut vault) = load(home, owner)? else {
        return Ok(false);
    };
    let Ok(id) = active_id(&vault.db, id) else {
        return Ok(false);
    };
    let Some(mut entry) = vault.db.entry_mut(id) else {
        return Ok(false);
    };
    if entry.get_url().unwrap_or("").trim() != url || !wants_icon(&entry.as_ref()) {
        return Ok(false);
    }
    let site = host(url).unwrap_or_default();
    let changed = png.is_some();
    // Which icon Hexbot set, so a site change later takes only that one off,
    // and whether Hexbot made it: a delete removes only an icon Hexbot made.
    // One imported in a KeePass app is reused but kept.
    let mut icon = None;
    let mut kept = false;
    if let Some(png) = png {
        // One icon for every item on a site, as KeePassXC shares them.
        let existing = entry
            .database_mut()
            .iter_all_custom_icons()
            .find(|icon| icon.data == png)
            .map(|icon| icon.id());
        match existing {
            Some(existing) => {
                let _ = entry.set_icon_custom(existing);
                let uuid = existing.uuid().to_string();
                kept = !hexbot_made(entry.database_mut(), &uuid);
                icon = Some(uuid);
            }
            None => {
                let mut made = entry.set_icon_custom_new(png);
                made.name = Some(site.clone());
                icon = Some(made.id().uuid().to_string());
            }
        }
    }
    set_custom(
        &mut entry,
        ICON_CHECK,
        Some({
            let mut note =
                json!({"site": site, "at": chrono::Utc::now().timestamp(), "icon": icon});
            if kept {
                note["kept"] = json!(true);
            }
            if common::daemon_allows_private_urls(home).unwrap_or(false) {
                note["private"] = json!(true);
            }
            note.to_string()
        }),
    );
    persist(home, owner, &mut vault)?;
    Ok(changed)
}

// -------------------------------------------------------------------- rpc

/// Tells every app the vault changed, apps from before the rename too.
pub fn changed(events: &crate::events::EventHub, owner: &str) {
    events.emit(owner, None, "hexbot.vault.changed", json!({}));
    events.emit(owner, None, "hexbot.passwords.changed", json!({}));
}

pub const CHANGES: &[&str] = &[
    "hexbot.vault.onepassword",
    "hexbot.vault.save",
    "hexbot.vault.generate",
    "hexbot.vault.delete",
    "hexbot.vault.set_bots",
    // Apps from before the rename.
    "hexbot.passwords.save",
    "hexbot.passwords.delete",
    "hexbot.passwords.set_bots",
];

/// Calls that may leave items without icons: the daemon looks for them after.
pub const LOOKS_FOR_ICONS: &[&str] = &[
    "hexbot.vault.list",
    "hexbot.vault.save",
    "hexbot.passwords.list",
    "hexbot.passwords.save",
];

/// The item an app from before the rename shows: a login, as a login.
fn legacy_login(mut item: Value) -> Value {
    item["has_password"] = json!(item["has_password"].as_bool().unwrap_or(false));
    item["has_code"] = json!(item["has_code"].as_bool().unwrap_or(false));
    item
}

pub fn call(home: &Path, owner: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    call_inner(home, owner, method, p, None)
}

/// Async RPC entrypoint for the daemon: runs blocking keyring/KDBX work on
/// Tokio's blocking pool outside `dispatch_gate` and serializes only the final
/// atomic rename and epoch update with `dispatch_gate`.
pub async fn call_async(
    home: &Path,
    owner: &str,
    method: &str,
    p: &Value,
) -> Option<Result<Value>> {
    call_async_inner(home, None, owner, method, p).await
}
/// Like `call_async`, emitting `hexbot.vault.changed` and triggering icon
/// lookups inside the same blocking worker as the commit so a WebSocket
/// disconnect while waiting on `dispatch_gate` never commits without notifying
/// open clients.
pub async fn call_async_notifying(
    home: &Path,
    events: &crate::events::EventHub,
    owner: &str,
    method: &str,
    p: &Value,
) -> Option<Result<Value>> {
    call_async_inner(home, Some(events.clone()), owner, method, p).await
}
async fn call_async_inner(
    home: &Path,
    events: Option<crate::events::EventHub>,
    owner: &str,
    method: &str,
    p: &Value,
) -> Option<Result<Value>> {
    if !method.starts_with("hexbot.vault.") && !method.starts_with("hexbot.passwords.") {
        return None;
    }
    let home = home.to_owned();
    let owner = owner.to_owned();
    let method = method.to_owned();
    let p = p.clone();
    Some(
        tokio::task::spawn_blocking(move || {
            let gate = crate::computers::dispatch_gate(&home);
            let res = call_inner(&home, &owner, &method, &p, Some(&gate))
                .expect("prefix checked before spawn_blocking");
            if res.is_ok()
                && let Some(events) = events
            {
                if method == "hexbot.vault.onepassword" {
                    events.emit(&owner, None, "hexbot.connectors.changed", json!({}));
                }
                if CHANGES.contains(&method.as_str()) {
                    changed(&events, &owner);
                }
                if LOOKS_FOR_ICONS.contains(&method.as_str()) {
                    let (events, who) = (events.clone(), owner.clone());
                    crate::vault_icons::look_for(
                        &home,
                        &owner,
                        std::sync::Arc::new(move || changed(&events, &who)),
                    );
                }
            }
            res
        })
        .await
        .map_err(|e| Error::new(5200, format!("vault call failed: {e}")))
        .and_then(|res| res),
    )
}

fn call_inner(
    home: &Path,
    owner: &str,
    method: &str,
    p: &Value,
    gate: Option<&tokio::sync::Mutex<()>>,
) -> Option<Result<Value>> {
    let method = method
        .strip_prefix("hexbot.vault.")
        .map(|m| (m, false))
        .or_else(|| method.strip_prefix("hexbot.passwords.").map(|m| (m, true)))?;
    Some((|| {
        common::user(home, owner)?;
        match method {
            ("onepassword", false) => onepassword::configure(home, owner, p, gate),
            ("file", false) => {
                let _lock = lock(home, owner)?;
                Remote::open(home, owner)?.ok_or_else(not_found)?.file(p)
            }
            ("list", legacy) => {
                let bots = common::rows(
                    &db::open(home)?,
                    "SELECT name FROM bots WHERE owner_id=? ORDER BY name",
                    &[&owner],
                )?
                .into_iter()
                .filter_map(|r| r["name"].as_str().map(str::to_owned))
                .collect::<Vec<_>>();
                // One snapshot even if a paired app switches the provider.
                let _lock = lock(home, owner)?;
                let active = provider(home, owner)?;
                let items = list_locked(home, owner, None)?;
                let store = if active == "local" {
                    local_store(home, owner)?
                } else {
                    json!("onepassword")
                };
                if legacy {
                    let logins = items
                        .into_iter()
                        .filter(|i| i["type"] == "login")
                        .map(legacy_login)
                        .collect::<Vec<_>>();
                    return Ok(json!({"logins": logins, "bots": bots, "store": store}));
                }
                Ok(json!({"items": items, "bots": bots, "store": store, "provider":active}))
            }
            ("save", legacy) => {
                if legacy {
                    // An app from before the rename changes logins only.
                    if let Some(id) = text(p, "id")?
                        && find(home, owner, id)?["type"] != "login"
                    {
                        return Err(not_found());
                    }
                    let mut p = p.clone();
                    p["type"] = json!("login");
                    return Ok(
                        json!({"login": legacy_login(save_inner(home, owner, &p, gate, None)?)}),
                    );
                }
                Ok(json!({"item": save_inner(home, owner, p, gate, None)?}))
            }
            ("generate", false) => {
                let title = text(p, "title")?
                    .map(str::trim)
                    .filter(|t| !t.is_empty())
                    .unwrap_or("SSH key");
                let private_key = new_private_key(title)?;
                let mut fields = json!({
                    "type": "ssh_key",
                    "title": title,
                    "private_key": private_key.as_str(),
                    "host": text(p, "host")?.unwrap_or(""),
                    "notes": text(p, "notes")?.unwrap_or(""),
                });
                if let Some(provider) = p.get("provider") {
                    fields["provider"] = provider.clone();
                }
                if let Some(bots) = p.get("bots") {
                    fields["bots"] = bots.clone();
                }
                Ok(json!({"item": save_inner(home, owner, &fields, gate, None)?}))
            }
            ("set_bots", legacy) => {
                let id = common::required(p, "id")?;
                if legacy && find(home, owner, id)?["type"] != "login" {
                    return Err(not_found());
                }
                if p.get("bots").is_none() {
                    return Err(Error::new(4200, "missing parameter: bots"));
                }
                let mut change = json!({"id":id,"bots":p["bots"]});
                if let Some(expected) = p.get("expected") {
                    change["expected_bots"] = expected.clone();
                }
                let item = save_inner(home, owner, &change, gate, None)?;
                if legacy {
                    return Ok(json!({"login": legacy_login(item)}));
                }
                Ok(json!({"item": item}))
            }
            ("delete", legacy) => {
                let id = common::required(p, "id")?;
                // An app from before the rename changes logins only.
                if legacy && find(home, owner, id)?["type"] != "login" {
                    return Err(not_found());
                }
                delete_inner(home, owner, id, gate, None)?;
                Ok(json!({"deleted": id}))
            }
            ("reveal", legacy) => {
                let shown = reveal(home, owner, common::required(p, "id")?)?;
                if legacy {
                    if shown["item"]["type"] != "login" {
                        return Err(not_found());
                    }
                    return Ok(json!({
                        "login": legacy_login(shown["item"].clone()),
                        "password": shown["password"],
                        "code": shown["code"],
                    }));
                }
                Ok(shown)
            }
            ("icons", false) => Ok(json!({"icons": icons(home, owner)?})),
            (other, legacy) => Err(Error::new(
                -32601,
                format!(
                    "unknown method: hexbot.{}.{other}",
                    if legacy { "passwords" } else { "vault" }
                ),
            )),
        }
    })())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn leased(h: &Path, id: &str) -> CommandSecret {
        command_items(h, "alice", &[id], None, true)
            .unwrap()
            .remove(0)
            .secret
            .unwrap()
    }

    pub(super) fn home() -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        crate::db::open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0);
                 INSERT INTO bots(name,owner_id) VALUES('owl','alice'),('fox','alice');",
            )
            .unwrap();
        home
    }

    #[test]
    fn saved_logins_list_without_secrets_and_open_in_keepass() {
        let home = home();
        let h = home.path();
        assert!(list(h, "alice", None).unwrap().is_empty());
        let login = save(
            h,
            "alice",
            &json!({"title":"Schoology","url":"https://app.schoology.com/login","username":"alex","password":"hunter2"}),
        )
        .unwrap();
        assert_eq!(login["type"], "login");
        assert_eq!(login["site"], "app.schoology.com");
        assert_eq!(login["bots"], Value::Null);
        assert!(!login.to_string().contains("hunter2"));
        let id = login["id"].as_str().unwrap();
        assert_eq!(secret(h, "alice", id, "password").unwrap(), "hunter2");
        assert_eq!(secret(h, "alice", id, "username").unwrap(), "alex");
        assert_eq!(
            secret(h, "alice", id, "code").unwrap_err().code,
            4204,
            "no one-time code key yet"
        );
        // The file is a KeePass vault its key file opens.
        let key = std::fs::read_to_string(key_path(h, "alice").unwrap()).unwrap();
        let bytes = std::fs::read(vault_path(h, "alice").unwrap()).unwrap();
        assert!(!String::from_utf8_lossy(&bytes).contains("hunter2"));
        let db = Database::parse(&bytes, DatabaseKey::new().with_password(&key)).unwrap();
        assert_eq!(db.iter_all_entries().count(), 1);
        assert!(Database::parse(&bytes, DatabaseKey::new().with_password("wrong")).is_err());
        // Bots' shells and file tools can read neither file.
        for path in [
            key_path(h, "alice").unwrap(),
            vault_path(h, "alice").unwrap(),
        ] {
            assert!(crate::credentials::credential_name(h, &path));
        }
        assert!(!crate::credentials::credential_name(
            h,
            &h.join("users/alice/user.md")
        ));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [
                key_path(h, "alice").unwrap(),
                vault_path(h, "alice").unwrap(),
            ] {
                let mode = std::fs::metadata(path).unwrap().permissions().mode();
                assert_eq!(mode & 0o077, 0, "only the owner reads it");
            }
        }
    }

    #[test]
    fn a_vault_from_before_the_rename_moves_into_vault() {
        let home = home();
        let h = home.path();
        let login = save(
            h,
            "alice",
            &json!({"url":"https://example.com","password":"pw"}),
        )
        .unwrap();
        // Put it back where a daemon from before the rename kept it.
        let old = h.join("users/alice/passwords");
        std::fs::rename(dir(h, "alice").unwrap(), &old).unwrap();
        std::fs::rename(old.join("vault.kdbx"), old.join("passwords.kdbx")).unwrap();
        std::fs::rename(old.join("vault.key"), old.join("passwords.key")).unwrap();
        // A save's leftover goes; the user's backup that looks like one stays.
        std::fs::write(old.join(".tmpAb12Cd"), b"half a save").unwrap();
        std::fs::write(old.join(".tmp-recovery.kdbx"), b"a backup").unwrap();
        // A move that stopped after the key leaves nothing lost.
        private_dir(h, "alice").unwrap();
        std::fs::copy(old.join("passwords.key"), key_path(h, "alice").unwrap()).unwrap();
        let id = login["id"].as_str().unwrap();
        // A move stopped after the old folder moved aside is finished.
        {
            let staged = dir(h, "alice").unwrap().join(".moving");
            let restored = old.clone();
            std::fs::rename(&restored, &staged).unwrap();
            assert!(!restored.exists());
        }
        // While an update is on trial nothing moves, and nothing is lost:
        // a deleted bot's name stays reserved until it can.
        hold_move(h);
        assert_eq!(secret(h, "alice", id, "password").unwrap_err().code, 5300);
        assert_eq!(forget_bot(h, "owl").unwrap_err().code, 5300);
        assert!(
            dir(h, "alice")
                .unwrap()
                .join(".moving/passwords.kdbx")
                .exists()
        );
        allow_move(h);
        assert_eq!(secret(h, "alice", id, "password").unwrap(), "pw");
        assert!(!old.exists(), "the old folder goes once both are moved");
        assert!(!dir(h, "alice").unwrap().join(".moving").exists());
        assert!(vault_path(h, "alice").unwrap().exists());
        let backup = std::fs::read_dir(dir(h, "alice").unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.path().join(".tmp-recovery.kdbx"))
            .find(|path| path.exists())
            .expect("the backup is kept");
        assert_eq!(std::fs::read(&backup).unwrap(), b"a backup");
        // Back on an older daemon a login was saved there too: both stay.
        let other = save(
            h,
            "alice",
            &json!({"url":"https://second.test","password":"pw2"}),
        )
        .unwrap();
        let old = h.join("users/alice/passwords");
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("passwords.kdbx"), b"an older daemon's vault").unwrap();
        // Its own key, unlike the current vault's: it must not replace that one.
        std::fs::write(old.join("passwords.key"), b"an older daemon's key").unwrap();
        let current_key = std::fs::read(key_path(h, "alice").unwrap()).unwrap();
        assert_eq!(
            find(h, "alice", other["id"].as_str().unwrap()).unwrap()["site"],
            "second.test"
        );
        assert!(!old.exists());
        assert_eq!(
            std::fs::read(key_path(h, "alice").unwrap()).unwrap(),
            current_key
        );
        let kept = std::fs::read_dir(dir(h, "alice").unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .find(|e| {
                e.file_name().to_string_lossy().starts_with("passwords-")
                    && std::fs::read(e.path().join("passwords.kdbx"))
                        .ok()
                        .as_deref()
                        == Some(b"an older daemon's vault".as_slice())
            })
            .expect("the older vault is kept");
        assert_eq!(
            std::fs::read(kept.path().join("passwords.kdbx")).unwrap(),
            b"an older daemon's vault"
        );
        assert!(crate::credentials::credential_name(
            h,
            &kept.path().join("passwords.kdbx")
        ));
        // A backup beside the old vault is the user's: the folder is kept.
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("passwords-backup.kdbx"), b"a backup").unwrap();
        list(h, "alice", None).unwrap();
        assert!(!old.exists());
        let backups = std::fs::read_dir(dir(h, "alice").unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .filter(|e| e.path().join("passwords-backup.kdbx").exists())
            .count();
        assert_eq!(backups, 1);
        // A key a failed first save left, and an old vault with its own key:
        // the old vault is never paired with the wrong key. The stray key is
        // set aside, kept, and the old vault moves in with its own.
        {
            let elsewhere = tempfile::tempdir().unwrap();
            let e = elsewhere.path();
            crate::db::migrate(e).unwrap();
            crate::db::open(e)
                .unwrap()
                .execute_batch(
                    "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0);",
                )
                .unwrap();
            save(
                e,
                "alice",
                &json!({"url":"https://old.test","password":"pw"}),
            )
            .unwrap();
            let legacy = e.join("users/alice/passwords");
            std::fs::rename(dir(e, "alice").unwrap(), &legacy).unwrap();
            std::fs::rename(legacy.join("vault.kdbx"), legacy.join("passwords.kdbx")).unwrap();
            std::fs::rename(legacy.join("vault.key"), legacy.join("passwords.key")).unwrap();
            private_dir(e, "alice").unwrap();
            std::fs::write(key_path(e, "alice").unwrap(), "a key from a failed save").unwrap();
            let moved = list(e, "alice", None).unwrap();
            assert_eq!(moved.len(), 1);
            assert_eq!(moved[0]["site"], "old.test");
            let stray = std::fs::read_dir(dir(e, "alice").unwrap())
                .unwrap()
                .filter_map(|x| x.ok())
                .find(|x| {
                    x.file_name()
                        .to_string_lossy()
                        .starts_with("vault.key.before-move-")
                })
                .expect("the stray key is kept");
            assert_eq!(
                std::fs::read(stray.path()).unwrap(),
                b"a key from a failed save"
            );
        }
        // A stray key alone, from an older daemon's failed first save, is
        // never copied over the key the current vault opens with.
        std::fs::create_dir_all(&old).unwrap();
        std::fs::write(old.join("passwords.key"), b"a stray key").unwrap();
        assert_eq!(list(h, "alice", None).unwrap().len(), 2);
        assert_eq!(
            std::fs::read(key_path(h, "alice").unwrap()).unwrap(),
            current_key
        );
        assert!(!old.exists());
        // Apps from before the rename still see their logins.
        let legacy = call(h, "alice", "hexbot.passwords.list", &json!({}))
            .unwrap()
            .unwrap();
        assert_eq!(legacy["logins"][0]["id"], id);
        assert!(legacy.get("items").is_none());
    }

    #[test]
    fn api_keys_and_identities_keep_their_secrets_out_of_rows() {
        let home = home();
        let h = home.path();
        let key = save(
            h,
            "alice",
            &json!({"type":"api_key","title":"OpenAI","url":"https://platform.openai.com","key":"sk-secret-1"}),
        )
        .unwrap();
        assert_eq!(key["type"], "api_key");
        assert_eq!(key["variable"], "OPENAI_API_KEY");
        assert_eq!(key["has_key"], true);
        assert!(!key.to_string().contains("sk-secret-1"));
        let id = key["id"].as_str().unwrap();
        match leased(h, id) {
            CommandSecret::Env { variable, value } => {
                assert_eq!(variable, "OPENAI_API_KEY");
                assert_eq!(value.as_str(), "sk-secret-1");
            }
            CommandSecret::Ssh { .. } => panic!("an API key goes in the environment"),
        }
        assert_eq!(secret(h, "alice", id, "password").unwrap_err().code, 4202);
        // A key made short in a KeePass app is never handed to a command.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .set_protected(fields::PASSWORD, "abc");
            persist(h, "alice", &mut vault).unwrap();
        }
        assert_eq!(
            command_items(h, "alice", &[id], None, true)
                .err()
                .unwrap()
                .code,
            4202
        );
        save(h, "alice", &json!({"id":id,"key":"sk-secret-1"})).unwrap();
        // So is a variable a KeePass app set that Settings never would.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .set_unprotected(VARIABLE, "PATH");
            persist(h, "alice", &mut vault).unwrap();
        }
        assert_eq!(
            command_items(h, "alice", &[id], None, false)
                .err()
                .unwrap()
                .code,
            4202
        );
        save(h, "alice", &json!({"id":id,"variable":"OPENAI_API_KEY"})).unwrap();
        // A save never undoes what another app wrote since Hexbot read it.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut stale = load(h, "alice").unwrap().unwrap();
            let mut fresh = load(h, "alice").unwrap().unwrap();
            persist(h, "alice", &mut fresh).unwrap();
            let before = std::fs::read(vault_path(h, "alice").unwrap()).unwrap();
            assert_eq!(
                persist(h, "alice", &mut stale).unwrap_err().code,
                CHANGED_ELSEWHERE
            );
            assert_eq!(
                std::fs::read(vault_path(h, "alice").unwrap()).unwrap(),
                before
            );
        }
        for bad in ["PATH", "LD_PRELOAD", "1KEY", "A B", "HEXBOT_HOME"] {
            assert_eq!(
                save(h, "alice", &json!({"id":id,"variable":bad}))
                    .unwrap_err()
                    .code,
                4202,
                "{bad}"
            );
        }
        // Two keys in one variable can't go to one command.
        let twin = save(
            h,
            "alice",
            &json!({"type":"api_key","title":"OpenAI 2","variable":"OPENAI_API_KEY","key":"sk-secret-2"}),
        )
        .unwrap();
        let twin = twin["id"].as_str().unwrap();
        assert_eq!(
            command_items(h, "alice", &[id, twin], None, false)
                .err()
                .unwrap()
                .code,
            4202
        );
        delete(h, "alice", twin).unwrap();
        let renamed = save(h, "alice", &json!({"id":id,"variable":"OPENAI_KEY"})).unwrap();
        assert_eq!(renamed["variable"], "OPENAI_KEY");
        assert_eq!(
            save(h, "alice", &json!({"id":id,"type":"login"}))
                .unwrap_err()
                .code,
            4202,
            "a type is chosen once"
        );

        let me = save(
            h,
            "alice",
            &json!({"type":"identity","title":"Me","fields":{"name":"Alex Liu","passport":"LA123456","city":"Auckland"}}),
        )
        .unwrap();
        assert_eq!(me["fields"], json!(["name", "city", "passport"]));
        assert!(!me.to_string().contains("LA123456"));
        let me_id = me["id"].as_str().unwrap();
        assert_eq!(secret(h, "alice", me_id, "passport").unwrap(), "LA123456");
        // Typed on one line, so a line break never presses Enter.
        save(
            h,
            "alice",
            &json!({"id":me_id,"fields":{"city":"Auckland\r\n\n Central "}}),
        )
        .unwrap();
        assert_eq!(
            secret(h, "alice", me_id, "city").unwrap(),
            "Auckland, Central"
        );
        save(
            h,
            "alice",
            &json!({"id":me_id,"fields":{"city":"Auckland"}}),
        )
        .unwrap();
        assert_eq!(secret(h, "alice", me_id, "phone").unwrap_err().code, 4204);
        let cleared = save(h, "alice", &json!({"id":me_id,"fields":{"passport":""}})).unwrap();
        assert_eq!(cleared["fields"], json!(["name", "city"]));
        assert_eq!(
            save(h, "alice", &json!({"id":me_id,"fields":{"shoe":"9"}}))
                .unwrap_err()
                .code,
            4202
        );
        let shown = reveal(h, "alice", me_id).unwrap();
        assert_eq!(shown["fields"]["city"], "Auckland");
        // An app from before the rename never sees them.
        let legacy = call(h, "alice", "hexbot.passwords.list", &json!({}))
            .unwrap()
            .unwrap();
        assert_eq!(legacy["logins"], json!([]));
        assert_eq!(
            call(h, "alice", "hexbot.passwords.reveal", &json!({"id":id}))
                .unwrap()
                .unwrap_err()
                .code,
            4204
        );
    }

    #[test]
    fn ssh_keys_are_kept_as_keepassxc_keeps_them() {
        let home = home();
        let h = home.path();
        let made = call(
            h,
            "alice",
            "hexbot.vault.generate",
            &json!({"title":"Deploy","host":"git@github.com"}),
        )
        .unwrap()
        .unwrap()["item"]
            .clone();
        assert_eq!(made["type"], "ssh_key");
        assert_eq!(made["algorithm"], "ssh-ed25519");
        assert!(
            made["public_key"]
                .as_str()
                .unwrap()
                .starts_with("ssh-ed25519 ")
        );
        assert!(made["fingerprint"].as_str().unwrap().starts_with("SHA256:"));
        assert!(!made.to_string().contains("PRIVATE KEY"));
        let id = made["id"].as_str().unwrap();
        // An approval names the key by its title and host: a host changed
        // after the approval is a change the lease refuses.
        let approved = command_items(h, "alice", &[id], None, false).unwrap()[0]
            .revision
            .clone();
        save(h, "alice", &json!({"id":id,"host":"git@gitlab.com"})).unwrap();
        let moved = command_items(h, "alice", &[id], None, false).unwrap()[0]
            .revision
            .clone();
        assert_ne!(moved, approved);
        save(h, "alice", &json!({"id":id,"host":"git@github.com"})).unwrap();
        // KeePassXC finds the key from its agent settings.
        let key = std::fs::read_to_string(key_path(h, "alice").unwrap()).unwrap();
        let bytes = std::fs::read(vault_path(h, "alice").unwrap()).unwrap();
        let db = Database::parse(&bytes, DatabaseKey::new().with_password(&key)).unwrap();
        let entry = db.iter_all_entries().next().unwrap();
        assert!(entry.attachment_by_name(KEEAGENT).is_some());
        assert_eq!(key_attachment(&entry).as_deref(), Some("id_ed25519"));
        let CommandSecret::Ssh { private_key } = leased(h, id) else {
            panic!("an SSH key goes to an agent");
        };
        assert!(private_key.contains("BEGIN OPENSSH PRIVATE KEY"));
        // KeePassXC names an attachment as XML text, escaped.
        {
            let _lock = lock(h, "alice").unwrap();
            let vault = load(h, "alice").unwrap().unwrap();
            let entry = vault.db.entry(entry_id(id).unwrap()).unwrap();
            let mut db = Database::with_config(config());
            let made = db.root_mut().add_entry().id();
            let text = private_key_text(&entry).unwrap();
            {
                let mut copy = db.entry_mut(made).unwrap();
                copy.add_attachment(
                    "R&D.key",
                    keepass::db::Value::protected(text.as_bytes().to_vec()),
                );
                copy.add_attachment(
                    KEEAGENT,
                    keepass::db::Value::unprotected(keeagent_settings("R&D.key").into_bytes()),
                );
            }
            let copy = db.entry(made).unwrap();
            assert!(
                keeagent_settings("R&D.key")
                    .contains("<AttachmentName>R&amp;D.key</AttachmentName>")
            );
            assert_eq!(key_attachment(&copy).as_deref(), Some("R&D.key"));

            assert!(private_key_text(&copy).is_some());
            // As KeePassXC writes it: UTF-16 with a mark, and a name beyond ASCII.
            let mut utf16 = vec![0xff, 0xfe];
            for unit in keeagent_settings("café.key").encode_utf16() {
                utf16.extend_from_slice(&unit.to_le_bytes());
            }
            {
                let mut copy = db.entry_mut(made).unwrap();
                copy.add_attachment(
                    "café.key",
                    keepass::db::Value::protected(text.as_bytes().to_vec()),
                );
                copy.add_attachment(KEEAGENT, keepass::db::Value::unprotected(utf16));
            }
            assert_eq!(
                key_attachment(&db.entry(made).unwrap()).as_deref(),
                Some("café.key")
            );
        }
        // Replacing a key keeps the user's other attachments.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .add_attachment(
                    "recovery.pdf",
                    keepass::db::Value::unprotected(b"codes".to_vec()),
                );
            persist(h, "alice", &mut vault).unwrap();
        }
        let fresh = new_private_key("fresh").unwrap();
        save(h, "alice", &json!({"id":id,"private_key":fresh.as_str()})).unwrap();
        {
            let _lock = lock(h, "alice").unwrap();
            let vault = load(h, "alice").unwrap().unwrap();
            let entry = vault.db.entry(entry_id(id).unwrap()).unwrap();
            assert!(entry.attachment_by_name("recovery.pdf").is_some());
            assert_eq!(private_key_text(&entry).unwrap().trim(), fresh.trim());
        }
        // Replacing keeps KeePassXC's agent options; only the key's name changes.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let mut entry = vault.db.entry_mut(entry_id(id).unwrap()).unwrap();
            let name = settings_attachment(&entry.as_ref()).unwrap();
            let custom = keeagent_settings(&name).replace(
                "<AddAtDatabaseOpen>false</AddAtDatabaseOpen>",
                "<AddAtDatabaseOpen>true</AddAtDatabaseOpen>",
            );
            entry.add_attachment(
                KEEAGENT,
                keepass::db::Value::unprotected(custom.into_bytes()),
            );
            persist(h, "alice", &mut vault).unwrap();
        }
        let rotated = new_private_key("rotated").unwrap();
        save(h, "alice", &json!({"id":id,"private_key":rotated.as_str()})).unwrap();
        {
            let _lock = lock(h, "alice").unwrap();
            let vault = load(h, "alice").unwrap().unwrap();
            let entry = vault.db.entry(entry_id(id).unwrap()).unwrap();
            let settings = String::from_utf8(
                entry
                    .attachment_by_name(KEEAGENT)
                    .unwrap()
                    .data
                    .get()
                    .clone(),
            )
            .unwrap();
            assert!(
                settings.contains("<AddAtDatabaseOpen>true</AddAtDatabaseOpen>"),
                "{settings}"
            );
            assert_eq!(private_key_text(&entry).unwrap().trim(), rotated.trim());
        }
        // A key an earlier version shares, as KeePassXC keeps history, is
        // replaced there: here it would change for that version too.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .edit_tracking(|e| e.set_unprotected(fields::NOTES, "renamed in KeePassXC"));
            persist(h, "alice", &mut vault).unwrap();
        }
        let refused = save(
            h,
            "alice",
            &json!({"id":id,"private_key":new_private_key("again").unwrap().as_str()}),
        )
        .unwrap_err();
        assert!(
            refused.message.contains("earlier version"),
            "{}",
            refused.message
        );
        assert!(replaceable(h, "alice", id).is_err());
        {
            let _lock = lock(h, "alice").unwrap();
            let vault = load(h, "alice").unwrap().unwrap();
            let entry = vault.db.entry(entry_id(id).unwrap()).unwrap();
            assert_eq!(private_key_text(&entry).unwrap().trim(), rotated.trim());
            let earlier = entry.historical(0).unwrap();
            assert_eq!(private_key_text(&earlier).unwrap().trim(), rotated.trim());
        }
        // A key replaced in KeePassXC shows its own public half, not the saved one.
        let other = new_private_key("replaced").unwrap();
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .add_attachment(
                    "id_ed25519",
                    keepass::db::Value::protected(other.as_bytes().to_vec()),
                );
            persist(h, "alice", &mut vault).unwrap();
        }
        let public = ssh_key::PrivateKey::from_openssh(other.as_bytes())
            .unwrap()
            .public_key()
            .to_openssh()
            .unwrap();
        assert_eq!(find(h, "alice", id).unwrap()["public_key"], public);

        // A key with a passphrase needs it, and gives the agent an open key.
        let pem = new_private_key("pp").unwrap();
        let locked = ssh_key::PrivateKey::from_openssh(pem.as_bytes())
            .unwrap()
            .encrypt(&mut ssh_key::rand_core::OsRng, "s3cret")
            .unwrap()
            .to_openssh(ssh_key::LineEnding::LF)
            .unwrap();
        assert_eq!(
            save(
                h,
                "alice",
                &json!({"type":"ssh_key","private_key":locked.as_str()})
            )
            .unwrap_err()
            .code,
            4202
        );
        assert_eq!(
            save(
                h,
                "alice",
                &json!({"type":"ssh_key","private_key":locked.as_str(),"passphrase":"nope"})
            )
            .unwrap_err()
            .code,
            4202
        );
        let saved = save(
            h,
            "alice",
            &json!({"type":"ssh_key","private_key":locked.as_str(),"passphrase":"s3cret"}),
        )
        .unwrap();
        assert_eq!(saved["title"], "pp", "named from the key's comment");
        assert_eq!(saved["has_passphrase"], true);
        let CommandSecret::Ssh { private_key } = leased(h, saved["id"].as_str().unwrap()) else {
            panic!("an SSH key goes to an agent");
        };
        assert!(
            !ssh_key::PrivateKey::from_openssh(private_key.as_bytes())
                .unwrap()
                .is_encrypted()
        );
        assert!(
            save(
                h,
                "alice",
                &json!({"type":"ssh_key","private_key":"-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----"})
            )
            .unwrap_err()
            .message
            .contains("older format")
        );
    }

    #[test]
    fn keys_keepassxc_reads_from_a_file_are_never_replaced_here() {
        let home = home();
        let h = home.path();
        let made = |title: &str| {
            call(
                h,
                "alice",
                "hexbot.vault.generate",
                &json!({"title": title}),
            )
            .unwrap()
            .unwrap()["item"]["id"]
                .as_str()
                .unwrap()
                .to_owned()
        };
        // A key KeePassXC reads from a file on disk.
        let on_disk = made("On disk");
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let mut entry = vault.db.entry_mut(entry_id(&on_disk).unwrap()).unwrap();
            let name = settings_attachment(&entry.as_ref()).unwrap();
            let settings = keeagent_settings(&name)
                .replace(
                    "<SelectedType>attachment</SelectedType>",
                    "<SelectedType>file</SelectedType>",
                )
                .replace(
                    "<AttachmentName>",
                    "<FileName>/home/a/.ssh/id_ed25519</FileName><AttachmentName>",
                );
            entry.add_attachment(
                KEEAGENT,
                keepass::db::Value::unprotected(settings.into_bytes()),
            );
            persist(h, "alice", &mut vault).unwrap();
        }
        let refused = save(
            h,
            "alice",
            &json!({"id": on_disk, "private_key": new_private_key("new").unwrap().as_str()}),
        )
        .unwrap_err();
        assert!(
            refused.message.contains("from a file"),
            "{}",
            refused.message
        );
        // The key card says so before anyone pastes a key.
        assert!(replaceable(h, "alice", &on_disk).is_err());
        // Nor does a command get the attachment KeePassXC doesn't use.
        assert!(command_items(h, "alice", &[&on_disk], None, true).is_err());

        // Which attachment is the key is never guessed between two.
        let mut db = Database::with_config(config());
        let made = db.root_mut().add_entry().id();
        let key = new_private_key("one").unwrap();
        let add = |db: &mut Database, name: &str| {
            db.entry_mut(made)
                .unwrap()
                .add_attachment(name, keepass::db::Value::protected(key.as_bytes().to_vec()));
        };
        add(&mut db, "id_ed25519");
        // No settings and one attachment: that one.
        assert_eq!(
            key_attachment(&db.entry(made).unwrap()).as_deref(),
            Some("id_ed25519")
        );
        add(&mut db, "recovery_ed25519");
        assert_eq!(key_attachment(&db.entry(made).unwrap()), None);
        // Settings naming none: none, even with one other attachment.
        db.entry_mut(made)
            .unwrap()
            .remove_attachment_by_name("recovery_ed25519");
        db.entry_mut(made).unwrap().add_attachment(
            KEEAGENT,
            keepass::db::Value::unprotected(keeagent_settings("").into_bytes()),
        );
        assert_eq!(key_attachment(&db.entry(made).unwrap()), None);
    }

    #[test]
    fn an_icon_imported_in_keepassxc_stays_when_hexbot_reuses_it() {
        let home = home();
        let h = home.path();
        let png = b"\x89PNGimported".to_vec();
        let mine = save(
            h,
            "alice",
            &json!({"url":"https://mine.test","password":"pw"}),
        )
        .unwrap();
        let mine = mine["id"].as_str().unwrap().to_owned();
        // The user set this icon on an item in KeePassXC.
        let imported = {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let mut entry = vault.db.entry_mut(entry_id(&mine).unwrap()).unwrap();
            let id = entry.set_icon_custom_new(png.clone()).id();
            persist(h, "alice", &mut vault).unwrap();
            id
        };
        let other = save(
            h,
            "alice",
            &json!({"url":"https://same.test","password":"pw"}),
        )
        .unwrap();
        let other = other["id"].as_str().unwrap().to_owned();
        assert!(set_icon(h, "alice", &other, "https://same.test", Some(png)).unwrap());
        assert_eq!(
            find(h, "alice", &other).unwrap()["icon"],
            imported.uuid().to_string()
        );
        // The user gives their item another icon, then the reusing item goes.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let mut entry = vault.db.entry_mut(entry_id(&mine).unwrap()).unwrap();
            entry.set_icon_custom_new(b"\x89PNGnewer".to_vec());
            persist(h, "alice", &mut vault).unwrap();
        }
        // A new site takes the icon off the item, but the icon stays.
        save(
            h,
            "alice",
            &json!({"id": other, "url":"https://moved.test"}),
        )
        .unwrap();
        assert_eq!(find(h, "alice", &other).unwrap()["icon"], Value::Null);
        let _lock = lock(h, "alice").unwrap();
        let vault = load(h, "alice").unwrap().unwrap();
        assert!(
            vault
                .db
                .iter_all_custom_icons()
                .any(|icon| icon.id() == imported)
        );
    }

    #[test]
    fn a_moving_vault_waits_for_a_key_store_that_cannot_answer() {
        let home = home();
        let h = home.path();
        save(h, "alice", &json!({"url":"https://a.test","password":"pw"})).unwrap();
        let right = std::fs::read_to_string(key_path(h, "alice").unwrap()).unwrap();
        let vault = vault_path(h, "alice").unwrap();
        let none = h.join("absent.key");
        let staged_key = key_path(h, "alice").unwrap();
        // The staged key file moves in with it: the OS store isn't asked.
        assert!(staged_fits(&staged_key, &none, &vault, || panic!("asked")).unwrap());
        // Only the OS store holds a key: it must open this vault.
        let os =
            |answer: Result<Option<String>>| staged_fits(&none, &none, &vault, || Some(answer));
        assert!(os(Ok(Some(right.clone()))).unwrap());
        assert!(!os(Ok(Some("wrong".into()))).unwrap());
        assert!(os(Ok(None)).unwrap());
        // A store that can't answer now keeps the move waiting.
        assert!(os(Err(locked())).is_err());
        // A key already in place must open it.
        let wrong = h.join("wrong.key");
        std::fs::write(&wrong, "wrong").unwrap();
        assert!(!staged_fits(&none, &wrong, &vault, || panic!("asked")).unwrap());
        assert!(staged_fits(&none, &staged_key, &vault, || panic!("asked")).unwrap());
        // A key file that can't be read now is tried again, not set aside.
        let unreadable = h.join("a-folder.key");
        std::fs::create_dir(&unreadable).unwrap();
        assert!(staged_fits(&none, &unreadable, &vault, || panic!("asked")).is_err());

        // Only "no such item" counts as no key; a store that couldn't look
        // keeps the vault waiting.
        let said = |store, code, out: &str, err: &str| {
            os_answer(store, Some((code, out.to_owned(), err.to_owned())))
        };
        let secret = Store::SecretService;
        assert_eq!(said(secret, 0, "k", "").unwrap().as_deref(), Some("k"));
        assert_eq!(said(secret, 1, "", "").unwrap(), None);
        assert!(said(secret, 1, "", "secret-tool: Cannot autolaunch D-Bus").is_err());
        assert!(said(secret, -1, "", "").is_err());
        assert!(os_answer(secret, None).is_err());
        assert_eq!(said(Store::Keychain, 44, "", "not found").unwrap(), None);
        assert!(said(Store::Keychain, 36, "", "locked").is_err());
    }

    #[test]
    fn a_fill_types_only_the_item_the_user_allowed() {
        let home = home();
        let h = home.path();
        let login = save(
            h,
            "alice",
            &json!({"url":"https://a.test","password":"pw","code":"GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"}),
        )
        .unwrap();
        let id = login["id"].as_str().unwrap();
        let read = || {
            fill_values(h, "alice", id, None, &["password", "code"])
                .unwrap()
                .revision
        };
        let allowed = read();
        // Read again, a code rolling over included: the same item.
        assert_eq!(read(), allowed);
        // Its site or password changed: not the item the user allowed.
        save(h, "alice", &json!({"id":id,"url":"https://b.test"})).unwrap();
        assert_ne!(read(), allowed);
        let moved = read();
        save(h, "alice", &json!({"id":id,"password":"other"})).unwrap();
        assert_ne!(read(), moved);
    }

    #[test]
    fn a_moving_vault_keeps_its_key_beside_an_unusable_one() {
        let home = home();
        let h = home.path();
        let login = save(h, "alice", &json!({"url":"https://a.test","password":"pw"})).unwrap();
        let id = login["id"].as_str().unwrap();
        // Before the rename, with a key file; an empty vault.key is in place.
        let old = h.join("users/alice/passwords");
        std::fs::rename(dir(h, "alice").unwrap(), &old).unwrap();
        std::fs::rename(old.join("vault.kdbx"), old.join("passwords.kdbx")).unwrap();
        std::fs::rename(old.join("vault.key"), old.join("passwords.key")).unwrap();
        private_dir(h, "alice").unwrap();
        std::fs::write(key_path(h, "alice").unwrap(), b"").unwrap();
        // The vault and its key move in together, and the login opens.
        assert_eq!(secret(h, "alice", id, "password").unwrap(), "pw");
        let set_aside = std::fs::read_dir(dir(h, "alice").unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| {
                e.file_name()
                    .to_string_lossy()
                    .starts_with("vault.key.before-move-")
            });
        assert!(set_aside, "the unusable key file is kept");
        // On its own, a staged key whose place is taken never counts as moving in.
        let staged = h.join("staged.key");
        std::fs::write(&staged, b"k").unwrap();
        let taken = h.join("taken.key");
        std::fs::write(&taken, b"").unwrap();
        let vault = vault_path(h, "alice").unwrap();
        assert!(!staged_fits(&staged, &taken, &vault, || panic!("asked")).unwrap());

        // A folder under the vault's old name never moves in: the staged
        // folder is kept whole, and the vault in place is untouched.
        let old = h.join("users/alice/passwords");
        std::fs::create_dir_all(old.join("passwords.kdbx")).unwrap();
        assert_eq!(secret(h, "alice", id, "password").unwrap(), "pw");
        assert!(vault_path(h, "alice").unwrap().is_file());
        let kept = std::fs::read_dir(dir(h, "alice").unwrap())
            .unwrap()
            .filter_map(|e| e.ok())
            .any(|e| e.path().join("passwords.kdbx").is_dir());
        assert!(kept, "the odd folder is kept with the rest");
    }

    #[test]
    fn a_stray_key_never_hides_a_vault_whose_key_is_in_the_os_store() {
        let home = home();
        let h = home.path();
        save(h, "alice", &json!({"url":"https://a.test","password":"pw"})).unwrap();
        let vault = vault_path(h, "alice").unwrap();
        let own = key_path(h, "alice").unwrap();
        let right = std::fs::read_to_string(&own).unwrap();
        let stray = h.join("stray.key");
        std::fs::write(&stray, "from a failed first save").unwrap();
        let with = |path: &Path, answer: Option<Result<Option<String>>>| {
            stray_key(path, &vault, || answer)
        };
        // The store's key opens the old vault and the file doesn't: set aside.
        assert!(with(&stray, Some(Ok(Some(right.clone())))).unwrap());
        // The store's key doesn't open it either, or there is none: left.
        assert!(!with(&stray, Some(Ok(Some("wrong".into())))).unwrap());
        assert!(!with(&stray, Some(Ok(None))).unwrap());
        // A store that can't answer now keeps the move waiting.
        assert!(with(&stray, Some(Err(locked()))).is_err());
        // The vault's own key, moved before a stop, stays; nobody is asked.
        assert!(!stray_key(&own, &vault, || panic!("asked")).unwrap());
        // A folder is never a key.
        let folder = h.join("folder.key");
        std::fs::create_dir(&folder).unwrap();
        assert!(stray_key(&folder, &vault, || panic!("asked")).unwrap());

        // An untitled key is approved by its site: another site is a change.
        let key = save(
            h,
            "alice",
            &json!({"type":"api_key","url":"https://a.test","title":"","key":"sk-12345678"}),
        )
        .unwrap();
        let id = key["id"].as_str().unwrap();
        save(h, "alice", &json!({"id":id,"title":""})).unwrap();
        let revision = || {
            command_items(h, "alice", &[id], None, false).unwrap()[0]
                .revision
                .clone()
        };
        let approved = revision();
        save(h, "alice", &json!({"id":id,"url":"https://b.test"})).unwrap();
        assert_ne!(revision(), approved);
    }

    #[test]
    fn an_item_deleted_in_keepassxc_is_gone_for_bots() {
        let home = home();
        let h = home.path();
        let key = save(
            h,
            "alice",
            &json!({"type":"api_key","title":"OpenAI","key":"sk-secret-1"}),
        )
        .unwrap();
        let id = key["id"].as_str().unwrap();
        // KeePassXC deletes into its recycle bin, here a folder inside it.
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let bin = vault.db.root_mut().add_group().id();
            vault.db.meta.recyclebin_uuid = Some(bin.uuid());
            let mut group = vault.db.group_mut(bin).unwrap();
            let inner = group.add_group().id();
            vault
                .db
                .entry_mut(entry_id(id).unwrap())
                .unwrap()
                .move_to(inner)
                .unwrap();
            persist(h, "alice", &mut vault).unwrap();
        }
        assert!(list(h, "alice", None).unwrap().is_empty());
        assert_eq!(find(h, "alice", id).unwrap_err().code, 4204);
        assert_eq!(
            command_items(h, "alice", &[id], None, true)
                .err()
                .unwrap()
                .code,
            4204
        );
        assert_eq!(reveal(h, "alice", id).unwrap_err().code, 4204);
    }

    #[test]
    fn icons_live_in_the_vault_and_follow_the_site() {
        let home = home();
        let h = home.path();
        let login = save(
            h,
            "alice",
            &json!({"url":"https://example.com/login","password":"pw"}),
        )
        .unwrap();
        let id = login["id"].as_str().unwrap();
        save(h, "alice", &json!({"type":"identity","title":"Me"})).unwrap();
        let wanted = icons_wanted(h, "alice", 3600).unwrap();
        assert_eq!(
            wanted,
            vec![(id.to_owned(), "https://example.com/login".into())]
        );
        let png = b"\x89PNG\r\n\x1a\nfake".to_vec();
        assert!(set_icon(h, "alice", id, "https://example.com/login", Some(png)).unwrap());
        let item = find(h, "alice", id).unwrap();
        let icon = item["icon"].as_str().unwrap().to_owned();
        let all = icons(h, "alice").unwrap();
        assert!(
            all[&icon]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        assert!(icons_wanted(h, "alice", 3600).unwrap().is_empty());
        // A site with none is not asked again soon.
        let other = save(
            h,
            "alice",
            &json!({"url":"https://none.test","password":"pw"}),
        )
        .unwrap();
        let other_id = other["id"].as_str().unwrap();
        assert!(!set_icon(h, "alice", other_id, "https://none.test", None).unwrap());
        assert!(icons_wanted(h, "alice", 3600).unwrap().is_empty());
        assert_eq!(icons_wanted(h, "alice", -1).unwrap().len(), 1);
        // Allowing private addresses asks again at once, then waits as usual.
        common::write_config(h, &json!({"security":{"allow_private_urls":true}})).unwrap();
        assert_eq!(
            icons_wanted(h, "alice", 3600).unwrap(),
            vec![(other_id.to_owned(), "https://none.test".to_owned())]
        );
        assert!(!set_icon(h, "alice", other_id, "https://none.test", None).unwrap());
        assert!(icons_wanted(h, "alice", 3600).unwrap().is_empty());
        // A built-in icon the user chose in KeePassXC stays.
        let chosen = save(
            h,
            "alice",
            &json!({"url":"https://chosen.test","password":"pw"}),
        )
        .unwrap()["id"]
            .as_str()
            .unwrap()
            .to_owned();
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(&chosen).unwrap())
                .unwrap()
                .set_icon_builtin(12);
            persist(h, "alice", &mut vault).unwrap();
        }
        assert!(
            !icons_wanted(h, "alice", -1)
                .unwrap()
                .iter()
                .any(|(id, _)| *id == chosen)
        );
        assert!(
            !set_icon(
                h,
                "alice",
                &chosen,
                "https://chosen.test",
                Some(b"\x89PNGc".to_vec())
            )
            .unwrap()
        );
        // Icons chosen in a KeePass app are the user's: a spare one, and
        // one on an item whose site changes, both stay.
        let mine = save(
            h,
            "alice",
            &json!({"url":"https://mine.test","password":"pw"}),
        )
        .unwrap();
        let mine = mine["id"].as_str().unwrap();
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            let spare = vault.db.root_mut().add_entry().id();
            vault
                .db
                .entry_mut(spare)
                .unwrap()
                .set_icon_custom_new(b"\x89PNGspare".to_vec());
            vault.db.entry_mut(spare).unwrap().set_icon_none();
            vault
                .db
                .entry_mut(entry_id(mine).unwrap())
                .unwrap()
                .set_icon_custom_new(b"\x89PNGmine".to_vec());
            persist(h, "alice", &mut vault).unwrap();
        }
        save(h, "alice", &json!({"id":mine,"url":"https://mine.example"})).unwrap();
        {
            let _lock = lock(h, "alice").unwrap();
            let vault = load(h, "alice").unwrap().unwrap();
            let datas = vault
                .db
                .iter_all_custom_icons()
                .map(|icon| icon.data.clone())
                .collect::<Vec<_>>();
            assert!(datas.contains(&b"\x89PNGspare".to_vec()));
            assert!(datas.contains(&b"\x89PNGmine".to_vec()));
        }
        delete(h, "alice", mine).unwrap();
        // Two items on one site share its icon: one moving on leaves it to
        // the other, even read back from the file.
        let a = save(
            h,
            "alice",
            &json!({"url":"https://pair.test/a","password":"pw"}),
        )
        .unwrap();
        let b = save(
            h,
            "alice",
            &json!({"url":"https://pair.test/b","password":"pw"}),
        )
        .unwrap();
        let (a, b) = (a["id"].as_str().unwrap(), b["id"].as_str().unwrap());
        let png = b"\x89PNGpair".to_vec();
        assert!(set_icon(h, "alice", a, "https://pair.test/a", Some(png.clone())).unwrap());
        assert!(set_icon(h, "alice", b, "https://pair.test/b", Some(png)).unwrap());
        let shared = find(h, "alice", b).unwrap()["icon"]
            .as_str()
            .unwrap()
            .to_owned();
        assert_eq!(find(h, "alice", a).unwrap()["icon"], shared.as_str());
        save(h, "alice", &json!({"id":a,"url":"https://elsewhere.test"})).unwrap();
        assert!(icons(h, "alice").unwrap().contains_key(&shared));
        delete(h, "alice", a).unwrap();
        delete(h, "alice", b).unwrap();
        assert!(!icons(h, "alice").unwrap().contains_key(&shared));
        // A fetched icon the user replaced in KeePassXC is theirs now.
        let swapped = save(
            h,
            "alice",
            &json!({"url":"https://swap.test","password":"pw"}),
        )
        .unwrap();
        let swapped = swapped["id"].as_str().unwrap();
        assert!(
            set_icon(
                h,
                "alice",
                swapped,
                "https://swap.test",
                Some(b"\x89PNGfetched".to_vec())
            )
            .unwrap()
        );
        {
            let _lock = lock(h, "alice").unwrap();
            let mut vault = load(h, "alice").unwrap().unwrap();
            vault
                .db
                .entry_mut(entry_id(swapped).unwrap())
                .unwrap()
                .set_icon_custom_new(b"\x89PNGchosen".to_vec());
            persist(h, "alice", &mut vault).unwrap();
        }
        let moved_on = save(
            h,
            "alice",
            &json!({"id":swapped,"url":"https://swap.example"}),
        )
        .unwrap();
        assert!(
            moved_on["icon"].is_string(),
            "the chosen icon stays on its item"
        );
        delete(h, "alice", swapped).unwrap();
        // Another site drops the icon, and the icon goes with its last item.
        let moved = save(h, "alice", &json!({"id":id,"url":"https://example.org"})).unwrap();
        assert_eq!(moved["icon"], Value::Null);
        assert!(!icons(h, "alice").unwrap().contains_key(&icon));
        assert!(
            !set_icon(
                h,
                "alice",
                id,
                "https://example.com/login",
                Some(b"x".to_vec())
            )
            .unwrap()
        );
    }

    #[test]
    fn bots_see_what_they_are_given_and_a_deleted_bot_leaves() {
        let home = home();
        let h = home.path();
        let login = save(
            h,
            "alice",
            &json!({"url":"https://example.com","password":"pw"}),
        )
        .unwrap();
        let id = login["id"].as_str().unwrap();
        assert_eq!(login["title"], "example.com");
        assert_eq!(list(h, "alice", Some("fox")).unwrap().len(), 1);
        let only = save(h, "alice", &json!({"id":id,"bots":["owl"]})).unwrap();
        assert_eq!(only["bots"], json!(["owl"]));
        assert!(list(h, "alice", Some("fox")).unwrap().is_empty());
        assert!(allowed(&only, "owl") && !allowed(&only, "fox"));
        // A card answered after the item changed elsewhere, its secret
        // alone included, or after the bot lost it, saves nothing.
        let seen = as_card_saw(h, "alice", id).unwrap();
        save(h, "alice", &json!({"id":id,"username":"changed elsewhere"})).unwrap();
        let stale = save(h, "alice", &json!({"id":id,"password":"new","seen":seen}));
        assert_eq!(stale.unwrap_err().code, 4209);
        let seen = as_card_saw(h, "alice", id).unwrap();
        save(
            h,
            "alice",
            &json!({"id":id,"password":"rotated in Settings"}),
        )
        .unwrap();
        let stale = save(
            h,
            "alice",
            &json!({"id":id,"password":"old card","seen":seen}),
        );
        assert_eq!(stale.unwrap_err().code, 4209);
        assert_eq!(
            secret(h, "alice", id, "password").unwrap(),
            "rotated in Settings"
        );
        let seen = as_card_saw(h, "alice", id).unwrap();
        let revoked = save(
            h,
            "alice",
            &json!({"id":id,"password":"new","seen":seen,"for_bot":"fox"}),
        );
        assert_eq!(revoked.unwrap_err().code, 4302);
        save(
            h,
            "alice",
            &json!({"id":id,"password":"pw","seen":seen,"for_bot":"owl"}),
        )
        .unwrap();
        assert_eq!(
            save(h, "alice", &json!({"id":id,"bots":["stranger"]}))
                .unwrap_err()
                .code,
            4205
        );
        // A switch flipped from a list changed elsewhere is refused.
        let stale = call(
            h,
            "alice",
            "hexbot.vault.set_bots",
            &json!({"id":id,"bots":["owl","fox"],"expected":null}),
        )
        .unwrap();
        assert_eq!(stale.unwrap_err().code, 4209);
        call(
            h,
            "alice",
            "hexbot.vault.set_bots",
            &json!({"id":id,"bots":["owl"],"expected":["owl"]}),
        )
        .unwrap()
        .unwrap();
        forget_bot(h, "owl").unwrap();
        assert_eq!(find(h, "alice", id).unwrap()["bots"], json!([]));
        save(h, "alice", &json!({"id":id,"bots":null})).unwrap();
        assert_eq!(list(h, "alice", Some("fox")).unwrap().len(), 1);
        // Changing other fields keeps the password.
        save(
            h,
            "alice",
            &json!({"id":id,"username":"me","title":"Example"}),
        )
        .unwrap();
        assert_eq!(secret(h, "alice", id, "password").unwrap(), "pw");
        delete(h, "alice", id).unwrap();
        assert!(list(h, "alice", None).unwrap().is_empty());
        assert_eq!(find(h, "alice", id).unwrap_err().code, 4204);
    }

    #[test]
    fn one_time_codes_come_from_their_key() {
        let home = home();
        let h = home.path();
        let login = save(
            h,
            "alice",
            &json!({"url":"https://example.com","password":"pw","code":"JBSW Y3DP EHPK 3PXP"}),
        )
        .unwrap();
        assert_eq!(login["has_code"], true);
        let code = secret(h, "alice", login["id"].as_str().unwrap(), "code").unwrap();
        assert_eq!(code.len(), 6);
        // RFC 6238's example key gives its known code at a known time.
        let uri = otp_uri("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ", "x").unwrap();
        let totp = uri.parse::<keepass::db::TOTP>().unwrap();
        assert_eq!(totp.value_at(59).code, "287082");
        let google = otp_uri(
            "otpauth://totp/G:me?secret=jbsw y3dp ehpk 3pxp a&issuer=G",
            "x",
        )
        .unwrap();
        assert!(google.contains("digits=6") && google.contains("issuer=G"));
        assert!(code.chars().all(|c| c.is_ascii_digit()));
        assert_eq!(
            save(
                h,
                "alice",
                &json!({"url":"https://x.com","password":"p","code":"not base32!"})
            )
            .unwrap_err()
            .code,
            4202
        );
        let cleared = save(h, "alice", &json!({"id":login["id"],"code":""})).unwrap();
        assert_eq!(cleared["has_code"], false);
    }

    #[test]
    fn new_items_need_their_secret_and_a_real_site() {
        let home = home();
        let h = home.path();
        for bad in [
            json!({"url":"https://x.com"}),
            json!({"url":"javascript:alert(1)","password":"p"}),
            json!({"password":"p"}),
            json!({"type":"api_key","title":"X"}),
            json!({"type":"api_key","key":"k"}),
            json!({"type":"ssh_key","title":"X"}),
            json!({"type":"identity"}),
            json!({"type":"card","title":"X"}),
            json!({"type":"api_key","title":"X","key":"sk-with\0nul"}),
            json!({"type":"ssh_key","private_key":new_private_key("plain").unwrap().as_str(),"passphrase":"unused"}),
        ] {
            assert_eq!(save(h, "alice", &bad).unwrap_err().code, 4202, "{bad}");
        }
        // Refused first saves leave no key behind to pair a vault with later.
        assert!(!key_path(h, "alice").unwrap().exists());
        assert!(!vault_path(h, "alice").unwrap().exists());
        // The key card checks the same before it settles.
        let plain = new_private_key("plain").unwrap();
        assert_eq!(
            check_card_secret("ssh_key", &plain, "unused")
                .unwrap_err()
                .code,
            4202
        );
        assert!(check_card_secret("ssh_key", &plain, "").is_ok());
        assert_eq!(
            check_card_secret("api_key", "sk-with\0nul", "")
                .unwrap_err()
                .code,
            4202
        );
    }

    #[test]
    fn new_passwords_have_every_kind_of_character() {
        for length in [8, PASSWORD_LENGTH, 128] {
            for _ in 0..200 {
                let password = new_password(length);
                assert_eq!(password.len(), length);
                assert!(password.chars().any(|c| c.is_ascii_lowercase()));
                assert!(password.chars().any(|c| c.is_ascii_uppercase()));
                assert!(password.chars().any(|c| c.is_ascii_digit()));
                assert!(password.chars().any(|c| c.is_ascii_punctuation()));
            }
        }
    }

    #[test]
    fn default_variables_read_like_their_service() {
        assert_eq!(default_variable("OpenAI"), "OPENAI_API_KEY");
        assert_eq!(default_variable("GitHub token"), "GITHUB_TOKEN");
        assert_eq!(default_variable("Fly.io"), "FLY_IO_API_KEY");
        assert_eq!(default_variable("1Password"), "API_1PASSWORD_API_KEY");
        assert_eq!(default_variable("  "), "API_API_KEY");
        assert_eq!(default_variable("Path"), "PATH_API_KEY");
        // A default always passes the checks a saved one does.
        assert_eq!(
            default_variable("Hexbot Connect"),
            "API_HEXBOT_CONNECT_API_KEY"
        );
        for title in [
            "Hexbot Connect",
            "LD preload",
            "x".repeat(80).as_str(),
            "Bash env",
        ] {
            assert!(variable(&default_variable(title)).is_ok(), "{title}");
        }
    }

    #[test]
    fn a_vault_without_its_key_stays_locked() {
        let home = home();
        let h = home.path();
        save(h, "alice", &json!({"url":"https://x.com","password":"p"})).unwrap();
        std::fs::remove_file(key_path(h, "alice").unwrap()).unwrap();
        assert_eq!(list(h, "alice", None).unwrap_err().code, 5300);
        // Deleting a bot must wait for it, keeping the bot's name reserved.
        assert_eq!(forget_bot(h, "owl").unwrap_err().code, 5300);
        // Saving must not replace the vault with a new key.
        assert_eq!(
            save(h, "alice", &json!({"url":"https://y.com","password":"p"}))
                .unwrap_err()
                .code,
            5300
        );
    }

    #[test]
    fn logins_fill_only_on_their_own_site() {
        let saved = "https://app.schoology.com/login";
        assert!(same_site(saved, "https://app.schoology.com/home"));
        assert!(same_site(saved, "https://schoology.com/"));
        assert!(same_site(
            "https://www.example.com",
            "https://example.com/a"
        ));
        assert!(same_site(
            "https://example.com",
            "https://login.example.com/"
        ));
        assert!(!same_site(saved, "https://lms.schoology.com/"));
        assert!(!same_site(saved, "http://app.schoology.com/login"));
        assert!(!same_site(saved, "https://app.schoology.com.evil.io/"));
        assert!(!same_site(saved, "https://evilschoology.com/"));
        assert!(!same_site(saved, "data:text/html,hi"));
        assert!(same_site(
            "http://intranet.local",
            "http://intranet.local/x"
        ));
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn forget_bot_serializes_with_dispatch_gate_and_bumps_affected_item_epochs() {
        let test_home = home();
        let h = test_home.path();
        let shared = save(
            h,
            "alice",
            &json!({"url":"https://shared.example","password":"pw1","bots":["owl","fox"]}),
        )
        .unwrap();
        let shared_id = shared["id"].as_str().unwrap().to_owned();
        let other = save(
            h,
            "alice",
            &json!({"url":"https://other.example","password":"pw2","bots":["fox"]}),
        )
        .unwrap();
        let other_id = other["id"].as_str().unwrap().to_owned();
        let shared_ep_before = crate::computers::vault_item_epoch(h, &shared_id);
        let other_ep_before = crate::computers::vault_item_epoch(h, &other_id);
        let stamp_before = file_stamp(h, "alice").unwrap();
        let probe = crate::computers::dispatch_probe(h);
        let seen_before = probe.count.load(std::sync::atomic::Ordering::Acquire);

        let gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let h_owned = h.to_owned();
        let mut forget_task = tokio::task::spawn_blocking(move || forget_bot(&h_owned, "owl"));
        // Wait until `forget_in` has staged its KDBX write and parked at
        // `dispatch_gate`, bounding the wait and reporting any early error.
        tokio::time::timeout(std::time::Duration::from_secs(5), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_before {
                    break;
                }
                tokio::select! {
                    _ = notified => {}
                    early = &mut forget_task => {
                        panic!("forget_bot finished unexpectedly before reaching dispatch_gate: {early:?}");
                    }
                }
            }
        })
        .await
        .expect("forget_bot did not reach dispatch_gate in time");
        // While `dispatch_gate` is held, the vault file and item epochs must remain untouched.
        assert_eq!(file_stamp(h, "alice").unwrap(), stamp_before);
        assert_eq!(
            crate::computers::vault_item_epoch(h, &shared_id),
            shared_ep_before
        );
        drop(gate);
        tokio::time::timeout(std::time::Duration::from_secs(5), forget_task)
            .await
            .expect("forget_bot did not complete after releasing dispatch_gate")
            .unwrap()
            .unwrap();
        assert_ne!(
            crate::computers::vault_item_epoch(h, &shared_id),
            shared_ep_before,
            "forget_bot must advance vault_item_epoch for modified items"
        );
        assert_eq!(
            crate::computers::vault_item_epoch(h, &other_id),
            other_ep_before,
            "forget_bot must leave unaffected items' epochs unchanged"
        );
        assert_eq!(
            find(h, "alice", &shared_id).unwrap()["bots"],
            json!(["fox"])
        );
    }
}
