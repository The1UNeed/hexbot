//! Provider credentials and model catalogs. The embedded catalog is a snapshot of
//! the Hermes provider profiles in this checkout, with live refresh when requested.
const CATALOG: &str = include_str!("providers.json");

use crate::{Error, Result, common};

#[path = "provider_recovery.rs"]
mod recovery;
#[path = "provider_servers.rs"]
mod servers;
use base64::Engine;
pub use recovery::{
    attach, check_recovery, check_recovery_at, detach, note_provider_recovered,
    note_quota_incident, watch,
};
pub(crate) use recovery::{bot_credential_scope, incident_recovery_model, notify_resolved};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};

fn catalog() -> &'static Value {
    static DATA: OnceLock<Value> = OnceLock::new();
    DATA.get_or_init(|| serde_json::from_str(CATALOG).expect("provider catalog"))
}
fn profiles() -> &'static [Value] {
    catalog()["providers"].as_array().unwrap()
}
fn string<'a>(v: &'a Value, key: &str) -> &'a str {
    v[key].as_str().unwrap_or("")
}
// Providers Pi implements natively retain their own transport and model metadata.
const NATIVE: &[&str] = &[
    "openai",
    "openai-codex",
    "anthropic",
    "google",
    "google-vertex",
    "amazon-bedrock",
    "github-copilot",
    "openrouter",
    "xai",
    "deepseek",
    "fireworks",
    "huggingface",
    "kimi-coding",
    "moonshotai",
    "moonshotai-cn",
    "minimax",
    "minimax-cn",
    "nvidia",
    "opencode",
    "opencode-go",
    "vercel-ai-gateway",
    "xiaomi",
    "zai",
    "groq",
    "cerebras",
    "mistral",
];
/// Snapshot of ids, transports, thinking levels, and context windows from the
/// pinned Pi SDK (`generate-pi-catalog.mjs`); Pi's built-in model metadata stays intact.
fn pi_catalog() -> &'static Value {
    static DATA: OnceLock<Value> = OnceLock::new();
    DATA.get_or_init(|| {
        serde_json::from_str(include_str!("pi_catalog.json")).expect("valid pinned Pi catalog")
    })
}
/// Pi's own catalog entry, for providers Pi drives natively.
fn pi_entry(slug: &str) -> Option<&'static Value> {
    let pi = pi_provider(slug);
    NATIVE
        .contains(&pi.as_str())
        .then(|| &pi_catalog()["providers"][&pi])
        .filter(|entry| entry.is_object())
}
/// The window for a model newer than the pinned Pi on a provider Pi drives
/// natively: the smallest one Pi knows there, never below the default. With
/// the default alone, a 33k-token Codex chat was compacted before every request.
fn catalog_window(slug: &str) -> Option<u64> {
    pi_entry(slug)?["windows"]
        .as_object()?
        .values()
        .filter_map(Value::as_u64)
        .min()
        .filter(|&window| window > DEFAULT_CONTEXT_WINDOW)
}
pub fn canonical_provider(name: &str) -> String {
    let name = name.trim().to_lowercase();
    let alias = match name.as_str() {
        "openai" | "gpt" => "openai-api",
        "chatgpt" | "codex" => "openai-codex",
        "claude" => "anthropic",
        "moonshotai" => "kimi-coding",
        "moonshotai-cn" => "kimi-coding-cn",
        "grok" => "xai",
        "glm" | "z.ai" | "z-ai" => "zai",
        _ => &name,
    };
    profiles()
        .iter()
        .find(|p| {
            p["aliases"]
                .as_array()
                .is_some_and(|a| a.iter().any(|s| s == alias))
        })
        .map(|p| string(p, "name").to_owned())
        .unwrap_or_else(|| alias.to_owned())
}
pub fn pi_provider(name: &str) -> String {
    match canonical_provider(name).as_str() {
        "openai-api" => "openai",
        "gemini" => "google",
        "vertex" => "google-vertex",
        "bedrock" => "amazon-bedrock",
        "copilot" => "github-copilot",
        "kimi-coding" => "moonshotai",
        "kimi-coding-cn" => "moonshotai-cn",
        "xai-oauth" => "xai",
        "opencode-zen" => "opencode",
        "ai-gateway" => "vercel-ai-gateway",
        other => other,
    }
    .to_owned()
}
/// Resolve a Pi-reported provider name back to Hexbot's canonical provider slug,
/// preserving OAuth/API distinctions (such as `xai-oauth` vs `xai`) when Pi's
/// reported provider matches the session's configured provider.
pub fn canonical_from_pi(configured: Option<&str>, pi_reported: Option<&str>) -> Option<String> {
    let configured = configured.map(str::trim).filter(|s| !s.is_empty());
    let reported = pi_reported.map(str::trim).filter(|s| !s.is_empty());
    if let (Some(cfg), Some(rep)) = (configured, reported)
        && (pi_provider(cfg) == rep || canonical_provider(cfg) == canonical_provider(rep))
    {
        return Some(canonical_provider(cfg));
    }
    if let Some(rep) = reported {
        return Some(match rep {
            "google-vertex" => "vertex".to_owned(),
            "amazon-bedrock" => "bedrock".to_owned(),
            "opencode" => "opencode-zen".to_owned(),
            "vercel-ai-gateway" => "ai-gateway".to_owned(),
            other => canonical_provider(other),
        });
    }
    configured.map(canonical_provider)
}
fn profile(name: &str) -> Result<&'static Value> {
    profiles()
        .iter()
        .find(|p| p["name"] == name)
        .ok_or_else(|| Error::new(4206, format!("unknown provider: {name}")))
}
fn read_json(path: &Path) -> Result<Value> {
    match fs::read(path) {
        Ok(bytes) => {
            let value: Value = serde_json::from_slice(&bytes)
                .map_err(|_| Error::new(5200, format!("invalid JSON in {}", path.display())))?;
            if !value.is_object() {
                return Err(Error::new(
                    5200,
                    format!("expected JSON object in {}", path.display()),
                ));
            }
            Ok(value)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(json!({})),
        Err(e) => Err(e.into()),
    }
}
fn write_json(path: &Path, value: &Value) -> Result<()> {
    common::atomic_write(
        path,
        &serde_json::to_vec_pretty(value).map_err(|e| Error::new(5200, e.to_string()))?,
    )
}
fn write_json_if_changed(path: &Path, value: &Value) -> Result<()> {
    common::atomic_write_if_changed(
        path,
        &serde_json::to_vec_pretty(value).map_err(|e| Error::new(5200, e.to_string()))?,
    )
}
fn credentials_lock() -> &'static Mutex<()> {
    common::credentials_lock()
}
/// What Pi holds as a server's key. The daemon replaces it with the real one
/// on each request; a keyless server ignores it.
const SERVER_KEY_PLACEHOLDER: &str = "hexbot-server";
/// Assumed for a model whose window neither the models.dev cache, `model_overrides`,
/// nor `model.context_length` gives. Small enough that a local server does not
/// truncate the prompt unnoticed; compaction scales to it below.
const DEFAULT_CONTEXT_WINDOW: u64 = 32768;
/// Pi's compaction defaults, written explicitly so a Pi upgrade cannot
/// move them. Compaction fires when the context exceeds `window - reserve`.
const COMPACTION_RESERVE_TOKENS: u64 = 16384;
const COMPACTION_KEEP_RECENT_TOKENS: u64 = 20000;
/// Pi 1.5.1 changed its default to "idle", which also re-sends a section's
/// request between runs to keep its cache warm. Those requests cost money the
/// user never asked for, so bots keep warming only while a run streams.
const CACHE_WARMING: &str = "streaming";
/// The custom endpoint uses the same window for every model request, including
/// fallbacks, regardless of the bot's selected provider.
fn custom_context_window(provider: &str, root: &Value, profile: &Value) -> Option<u64> {
    if provider != "custom" {
        return None;
    }
    profile["model"]["context_length"]
        .as_u64()
        .or_else(|| root["model"]["context_length"].as_u64())
}
/// Reserve and keep-recent budgets for one model. Both are capped at a quarter of
/// the window, so compaction never fires below 75% of it and never halves a
/// small window the way the global values would.
fn compaction_budget(context_window: u64) -> (u64, u64) {
    let quarter = context_window / 4;
    (
        COMPACTION_RESERVE_TOKENS.min(quarter),
        COMPACTION_KEEP_RECENT_TOKENS.min(quarter),
    )
}
/// Hexbot owns the `compaction` and `cacheWarming` keys of the bot's Pi
/// `settings.json`; every other key is kept. Models Pi knows natively keep Pi's
/// metadata. Scale their budgets to the windows in the pinned catalog so a
/// small model never reserves its entire window. A running Pi keeps the
/// settings it loaded, so an unchanged file is left alone.
fn write_pi_settings(agent_dir: &Path, providers: &Value) -> Result<()> {
    let mut overrides = json!({});
    // A registry model can use the global budgets and need no override.
    let mut registry_keys = HashSet::new();
    let mut scale = |key: String, window: u64| {
        let (reserve, keep) = compaction_budget(window);
        if (reserve, keep) != (COMPACTION_RESERVE_TOKENS, COMPACTION_KEEP_RECENT_TOKENS)
            && overrides.get(&key).is_none()
        {
            overrides[key] = json!({"reserveTokens":reserve,"keepRecentTokens":keep});
        }
    };
    for (pi, entry) in providers.as_object().into_iter().flatten() {
        for model in entry["models"].as_array().into_iter().flatten() {
            if let Some(id) = model["id"].as_str() {
                let key = format!("{pi}/{id}");
                registry_keys.insert(key.clone());
                if let Some(window) = model["contextWindow"].as_u64() {
                    scale(key, window);
                }
            }
        }
    }
    for (pi, entry) in pi_catalog()["providers"].as_object().into_iter().flatten() {
        for (id, window) in entry["windows"].as_object().into_iter().flatten() {
            let key = format!("{pi}/{id}");
            if !registry_keys.contains(&key)
                && let Some(window) = window.as_u64()
            {
                scale(key, window);
            }
        }
    }
    let path = agent_dir.join("settings.json");
    let mut settings = read_json(&path)?;
    let compaction = json!({
        "enabled": true,
        "reserveTokens": COMPACTION_RESERVE_TOKENS,
        "keepRecentTokens": COMPACTION_KEEP_RECENT_TOKENS,
        "modelOverrides": overrides
    });
    if settings["compaction"] == compaction && settings["cacheWarming"] == CACHE_WARMING {
        return Ok(());
    }
    settings["compaction"] = compaction;
    settings["cacheWarming"] = json!(CACHE_WARMING);
    write_json(&path, &settings)
}
/// The `compaction` key of the bot's Pi `settings.json` as `write_pi_settings`
/// left it. A Pi process keeps the settings it loaded at start, so the runtime
/// reads this once when it starts a section's process and keeps it with the
/// session, rather than reading a file a later section may have rewritten.
pub fn compaction_settings(agent_dir: &Path) -> Value {
    read_json(&agent_dir.join("settings.json"))
        .map(|settings| settings["compaction"].clone())
        .unwrap_or_default()
}
/// Where Pi compacts a section running `provider/model` with a `window` of
/// tokens under these `compaction` settings: the window minus the reserve
/// `write_pi_settings` gave that model, so the meter clients draw agrees with
/// what Pi does. A model without an override takes the global value. Keep
/// zero and negative thresholds: Pi triggers when tokens exceed this value,
/// even when the configured reserve does not fit the model window.
pub fn compaction_point(compaction: &Value, provider: &str, model: &str, window: u64) -> i64 {
    let reserve = compaction["modelOverrides"][format!("{provider}/{model}")]["reserveTokens"]
        .as_u64()
        .or_else(|| compaction["reserveTokens"].as_u64())
        .unwrap_or(COMPACTION_RESERVE_TOKENS);
    // Both are non-negative, so the difference cannot overflow.
    i64::try_from(window).unwrap_or(i64::MAX) - i64::try_from(reserve).unwrap_or(i64::MAX)
}
const GH_TOKEN_TTL: Duration = Duration::from_secs(60);
const GH_TOKEN_NEGATIVE_TTL: Duration = Duration::from_secs(30);

type GhCacheKey = (
    Option<std::ffi::OsString>,
    Option<std::ffi::OsString>,
    Option<std::ffi::OsString>,
    Option<std::ffi::OsString>,
);

struct GhTokenCacheEntry {
    key: GhCacheKey,
    token: Option<String>,
    expires_at: std::time::Instant,
}

fn gh_cache_key() -> GhCacheKey {
    (
        std::env::var_os("PATH"),
        std::env::var_os("GH_CONFIG_DIR"),
        std::env::var_os("GH_HOST"),
        std::env::var_os("HOME"),
    )
}

fn gh_token_cache() -> &'static Mutex<Option<GhTokenCacheEntry>> {
    static CACHE: OnceLock<Mutex<Option<GhTokenCacheEntry>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(None))
}

/// Return a fresh cached `gh auth token` result without spawning `gh`.
/// `None` means a cache miss or expiry; `Some(token)` is the cached value.
fn peek_github_cli_token() -> Option<Option<String>> {
    let key = gh_cache_key();
    let guard = gh_token_cache().lock().unwrap_or_else(|e| e.into_inner());
    let entry = guard.as_ref()?;
    (entry.key == key && std::time::Instant::now() < entry.expires_at).then(|| entry.token.clone())
}

/// Probe `gh auth token` with short-TTL positive and negative caching.
/// Must never be called while holding `credentials_lock()`.
fn cached_github_cli_token() -> Option<String> {
    if let Some(cached) = peek_github_cli_token() {
        return cached;
    }
    static PROBE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _probe = PROBE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if let Some(cached) = peek_github_cli_token() {
        return cached;
    }
    let key = gh_cache_key();
    let token = github_cli_token("gh".as_ref());
    let ttl = if token.is_some() {
        GH_TOKEN_TTL
    } else {
        GH_TOKEN_NEGATIVE_TTL
    };
    *gh_token_cache().lock().unwrap_or_else(|e| e.into_inner()) = Some(GhTokenCacheEntry {
        key,
        token: token.clone(),
        expires_at: std::time::Instant::now() + ttl,
    });
    token
}

struct DirCredentials {
    dir: PathBuf,
    disabled: Value,
    env: std::collections::BTreeMap<String, String>,
    auth: Value,
}

impl DirCredentials {
    fn load(dir: &Path) -> Result<Self> {
        Ok(Self {
            dir: dir.to_path_buf(),
            disabled: read_json(&dir.join("providers-disabled.json"))?,
            env: common::env_values(dir)?,
            auth: read_json(&dir.join("auth.json"))?,
        })
    }
}

#[derive(Clone, Copy)]
enum CopilotGh<'a> {
    /// Already resolved outside `credentials_lock` (or intentionally skipped).
    Resolved(Option<&'a str>),
    /// Only consult the in-memory cache; never spawn `gh`.
    CachedOnly,
}

fn explicit_env_key(
    env: &std::collections::BTreeMap<String, String>,
    p: &Value,
) -> Option<Option<String>> {
    let explicit = p["env_vars"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .filter(|name| !name.ends_with("_BASE_URL"))
        .find_map(|name| {
            env.get(name)
                .cloned()
                .or_else(|| std::env::var(name).ok())
                .filter(|s| !s.is_empty())
        })?;
    Some(
        (string(p, "name") != "copilot" || !explicit.trim().starts_with("ghp_"))
            .then_some(explicit),
    )
}

fn copilot_gh_allowed(dir: &Path, slug: &str) -> bool {
    slug == "copilot"
        && dir
            .parent()
            .and_then(Path::file_name)
            .is_none_or(|name| name != "profiles")
}

fn pool_entry_in(auth: &Value, slug: &str, oauth: bool) -> Option<Value> {
    auth["credential_pool"][slug]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|v| {
            (v["auth_type"] == "oauth" || string(v, "access_token").starts_with("sk-ant-oat"))
                == oauth
        })
        .filter(|v| {
            !string(v, "access_token").is_empty()
                && v["disabled"] != true
                && v["source"] != "claude_code"
        })
        .min_by_key(|v| v["priority"].as_i64().unwrap_or(0))
        .cloned()
}

fn key_in(
    creds: &DirCredentials,
    p: &Value,
    gh: CopilotGh<'_>,
    needs_gh_probe: Option<&mut bool>,
) -> Option<String> {
    let slug = string(p, "name");
    if creds.disabled[slug] == true {
        return None;
    }
    if let Some(explicit) = explicit_env_key(&creds.env, p) {
        return explicit;
    }
    if let Some(entry) = pool_entry_in(&creds.auth, slug, false) {
        return Some(string(&entry, "access_token").to_owned());
    }
    if copilot_gh_allowed(&creds.dir, slug) {
        return match gh {
            CopilotGh::Resolved(token) => token.map(str::to_owned),
            CopilotGh::CachedOnly => match peek_github_cli_token() {
                Some(cached) => cached,
                None => {
                    if let Some(flag) = needs_gh_probe {
                        *flag = true;
                    }
                    None
                }
            },
        };
    }
    None
}

fn oauth_in(dir: &Path, auth: &Value, slug: &str) -> Result<Value> {
    let state = &auth["providers"][slug];
    if state.is_object() {
        return Ok(state.clone());
    }
    if let Some(mut entry) = pool_entry_in(auth, slug, true) {
        if let Some(ms) = entry["expires_at_ms"].as_f64() {
            entry["expires_at"] = json!(ms / 1000.0);
        }
        return Ok(entry);
    }
    if slug == "anthropic" {
        let login = read_json(&dir.join(".anthropic_oauth.json"))?;
        if !string(&login, "accessToken").is_empty() {
            return Ok(
                json!({"access_token":login["accessToken"],"refresh_token":login["refreshToken"],"expires_at":login["expiresAt"].as_f64().unwrap_or(0.0)/1000.0}),
            );
        }
    }
    Ok(Value::Null)
}

fn custom_key_in(creds: &DirCredentials, p: &Value, gh: CopilotGh<'_>) -> Option<String> {
    let literal = string(p, "api_key");
    if let Some(name) = literal.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
        return creds
            .env
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok());
    }
    if !literal.is_empty() {
        return Some(literal.to_owned());
    }
    key_in(creds, p, gh, None)
}

fn key(home: &Path, p: &Value) -> Result<Option<String>> {
    let slug = string(p, "name");
    let disabled = read_json(&home.join("providers-disabled.json"))?;
    if disabled[slug] == true {
        return Ok(None);
    }
    let values = common::env_values(home)?;
    if let Some(explicit) = explicit_env_key(&values, p) {
        return Ok(explicit);
    }
    if let Some(entry) = pool_entry(home, slug, false)? {
        return Ok(Some(string(&entry, "access_token").to_owned()));
    }
    if copilot_gh_allowed(home, slug) {
        return Ok(cached_github_cli_token());
    }
    Ok(None)
}
fn github_cli_token(program: &Path) -> Option<String> {
    // Bound the credential helper as well as its output; never print its diagnostics.
    let mut child = std::process::Command::new(program)
        .args(["auth", "token"])
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .ok()?;
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return None;
                }
                use std::io::Read;
                let mut output = String::new();
                child
                    .stdout
                    .take()?
                    .take(16384)
                    .read_to_string(&mut output)
                    .ok()?;
                let token = output.trim();
                return (!token.is_empty() && !token.starts_with("ghp_")).then(|| token.to_owned());
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(10))
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
        }
    }
}
fn pool_entry(home: &Path, slug: &str, oauth: bool) -> Result<Option<Value>> {
    let auth = read_json(&home.join("auth.json"))?;
    Ok(pool_entry_in(&auth, slug, oauth))
}
fn oauth(home: &Path, slug: &str) -> Result<Value> {
    let auth = read_json(&home.join("auth.json"))?;
    oauth_in(home, &auth, slug)
}
// A grant copied into several legacy bot directories still maps to one daemon store.
// The import files remain read-only. Rotated tokens are committed here before use.
fn shared_grant_path(home: &Path, slug: &str, tokens: &Value) -> PathBuf {
    use sha2::{Digest, Sha256};
    let identity = tokens["refresh_token"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(string(tokens, "access_token"));
    let digest = Sha256::digest(format!("{slug}:{identity}").as_bytes());
    home.join("runtime/provider-auth")
        .join(format!("{digest:x}.json"))
}
fn daemon_oauth(slug: &str) -> bool {
    matches!(slug, "openai-codex" | "anthropic" | "xai-oauth")
}

fn configured(home: &Path, p: &Value) -> Result<bool> {
    let slug = string(p, "name");
    if read_json(&home.join("providers-disabled.json"))?[slug] == true {
        return Ok(false);
    }
    if key(home, p)?.is_some() {
        return Ok(true);
    }
    let state = oauth(home, slug)?;
    if ["access_token", "api_key", "agent_key"]
        .iter()
        .any(|k| state[k].as_str().is_some_and(|v| !v.is_empty()))
        || state["tokens"]["access_token"]
            .as_str()
            .is_some_and(|v| !v.is_empty())
    {
        return Ok(true);
    }
    if matches!(slug, "custom" | "ollama" | "lmstudio") {
        let cfg = common::read_config(home)?;
        return Ok(cfg["model"]["base_url"]
            .as_str()
            .is_some_and(|s| !s.is_empty())
            && canonical_provider(string(&cfg["model"], "provider")) == slug);
    }
    Ok(false)
}
fn env_paths(home: &Path) -> Result<Vec<PathBuf>> {
    let mut paths = vec![home.to_path_buf()];
    if home.join("profiles").is_dir() {
        for entry in fs::read_dir(home.join("profiles"))? {
            let entry = entry?;
            if entry.file_type()?.is_dir() {
                paths.push(entry.path());
            }
        }
    }
    Ok(paths)
}
fn edit_env(path: &Path, names: &[&str], replacement: Option<(&str, &str)>) -> Result<()> {
    let text = match fs::read_to_string(path) {
        Ok(t) => t,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(e.into()),
    };
    let mut lines: Vec<String> = text
        .lines()
        .filter(|line| {
            !line
                .trim()
                .strip_prefix("export ")
                .unwrap_or(line.trim())
                .split_once('=')
                .is_some_and(|(k, _)| names.contains(&k.trim()))
        })
        .map(str::to_owned)
        .collect();
    if let Some((name, value)) = replacement {
        lines.push(format!(
            "{name}='{}'",
            value.replace('\\', "\\\\").replace('\'', "\\'")
        ));
    }
    common::atomic_write(path, format!("{}\n", lines.join("\n")).as_bytes())
}
fn scrub_mirrors(value: &mut Value, old: &[String], replacement: Option<&str>) {
    match value {
        Value::Object(object) => {
            if object
                .get("api_key")
                .and_then(Value::as_str)
                .is_some_and(|v| old.iter().any(|k| k == v))
            {
                if let Some(key) = replacement {
                    object.insert("api_key".into(), json!(key));
                } else {
                    object.remove("api_key");
                }
            }
            for child in object.values_mut() {
                scrub_mirrors(child, old, replacement);
            }
        }
        Value::Array(values) => {
            for child in values {
                scrub_mirrors(child, old, replacement);
            }
        }
        _ => {}
    }
}
fn update_mirrors(home: &Path, names: &[&str], replacement: Option<&str>) -> Result<()> {
    for dir in env_paths(home)? {
        let values = common::env_values(&dir)?;
        let old = names
            .iter()
            .filter_map(|name| {
                values
                    .get(*name)
                    .cloned()
                    .or_else(|| std::env::var(name).ok())
            })
            .filter(|v| !v.is_empty())
            .collect::<Vec<_>>();
        if dir.join("config.yaml").exists() && !old.is_empty() {
            common::update_config(&dir, |cfg| {
                scrub_mirrors(cfg, &old, replacement);
                Ok(())
            })?;
        }
    }
    let mut auth = read_json(&home.join("auth.json"))?;
    if let Some(pool) = auth["credential_pool"].as_object_mut() {
        for entries in pool.values_mut() {
            if let Some(entries) = entries.as_array_mut() {
                entries.retain(|entry| {
                    !names
                        .iter()
                        .any(|name| entry["source"] == format!("env:{name}"))
                });
            }
        }
        write_json(&home.join("auth.json"), &auth)?;
    }
    Ok(())
}
pub fn set_key(home: &Path, provider: &str, value: &str) -> Result<Value> {
    let slug = canonical_provider(provider);
    let p = profile(&slug)?;
    let env = p["env_vars"]
        .as_array()
        .and_then(|a| a.first())
        .and_then(Value::as_str)
        .ok_or_else(|| Error::new(4207, "provider has no API-key environment variable"))?;
    if value.trim().is_empty() || value.chars().any(char::is_control) {
        return Err(Error::new(
            4200,
            "API key must be nonempty and contain no control characters",
        ));
    }
    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let mut disabled = read_json(&home.join("providers-disabled.json"))?;
    update_mirrors(home, &[env], Some(value.trim()))?;
    for dir in env_paths(home)? {
        edit_env(&dir.join(".env"), &[env], Some((env, value.trim())))?;
    }
    disabled[&slug] = json!(false);
    write_json(&home.join("providers-disabled.json"), &disabled)?;
    refresh_pi_mirrors(home)?;
    recovery::on_credentials_updated(home, &slug);
    Ok(json!({"provider":slug,"configured":true}))
}
pub fn clear_key(home: &Path, provider: &str) -> Result<Value> {
    let slug = canonical_provider(provider);
    let p = profile(&slug)?;
    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let names = p["env_vars"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect::<Vec<_>>();
    let mut disabled = read_json(&home.join("providers-disabled.json"))?;
    update_mirrors(home, &names, None)?;
    let mut auth = read_json(&home.join("auth.json"))?;
    for dir in env_paths(home)? {
        edit_env(&dir.join(".env"), &names, None)?;
    }
    if let Some(pool) = auth["credential_pool"].as_object_mut() {
        pool.remove(&slug);
    }
    if let Some(providers) = auth["providers"].as_object_mut() {
        providers.remove(&slug);
    }
    if auth["active_provider"] == slug {
        auth.as_object_mut().unwrap().remove("active_provider");
    }
    write_json(&home.join("auth.json"), &auth)?;
    disabled[&slug] = json!(true);
    let epoch_key = format!("__epoch_{slug}");
    disabled[&epoch_key] = json!(disabled[&epoch_key].as_u64().unwrap_or(0).saturating_add(1));
    write_json(&home.join("providers-disabled.json"), &disabled)?;
    refresh_pi_mirrors(home)?;
    Ok(json!({"provider":slug,"configured":false}))
}
fn custom_profiles(cfg: &Value) -> Vec<Value> {
    let mut rows = Vec::new();
    // `saved` marks the `custom_providers` entries Settings can change.
    let mut add = |name: &str, entry: &Value, saved: bool| {
        let base = entry["base_url"]
            .as_str()
            .or_else(|| entry["api"].as_str())
            .unwrap_or("");
        if name.is_empty() || base.is_empty() {
            return;
        }
        let slug = name.to_lowercase();
        let mut models = entry["models"]
            .as_array()
            .cloned()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|m| {
                m.as_str()
                    .map(str::to_owned)
                    .or_else(|| m["id"].as_str().map(str::to_owned))
            })
            .collect::<Vec<_>>();
        if let Some(model) = entry["model"]
            .as_str()
            .or_else(|| entry["default_model"].as_str())
            && !models.iter().any(|m| m == model)
        {
            models.push(model.to_owned());
        }
        rows.push(json!({
            "name": slug,
            "display_name": entry["display_name"].as_str().filter(|s| !s.is_empty()).unwrap_or(name),
            "base_url": base,
            "context_length": entry["context_length"].as_u64().filter(|&n| n > 0),
            "certificate": entry["certificate"].as_str().and_then(crate::http::fingerprint),
            "saved": saved,
            "api_key": entry["api_key"],
            "env_vars": entry["key_env"]
                .as_str()
                .map(|k| vec![k])
                .unwrap_or_default(),
            "api_mode": entry["api_mode"].as_str().unwrap_or("chat_completions"),
            "auth_type": "api_key",
            "models": models,
            "aliases": [format!("custom:{slug}")]
        }));
    };
    if let Some(providers) = cfg["providers"].as_object() {
        for (name, entry) in providers {
            add(name, entry, false);
        }
    }
    if let Some(providers) = cfg["custom_providers"].as_array() {
        for entry in providers {
            add(string(entry, "name"), entry, true);
        }
    }
    rows
}
fn custom_key(home: &Path, p: &Value) -> Result<Option<String>> {
    let literal = string(p, "api_key");
    if let Some(name) = literal.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
        return Ok(common::env_values(home)?
            .get(name)
            .cloned()
            .or_else(|| std::env::var(name).ok()));
    }
    if !literal.is_empty() {
        return Ok(Some(literal.to_owned()));
    }
    key(home, p)
}
pub fn list_providers(home: &Path) -> Result<Value> {
    let mut rows = profiles()
        .iter()
        .map(|p| {
            Ok(json!({
                "id": p["name"],
                "label": p["display_name"].as_str().unwrap_or(string(p, "name")),
                "configured": configured(home, p)?,
                "auth_type": p["auth_type"].as_str().unwrap_or("api_key"),
                "key_supported": p["env_vars"].as_array().is_some_and(|v| !v.is_empty()),
                "models_source": if string(p, "models_url").is_empty() {
                    "registry"
                } else {
                    "live"
                }
            }))
        })
        .collect::<Result<Vec<Value>>>()?;
    for p in custom_profiles(&common::read_config(home)?) {
        let has_key = custom_key(home, &p)?.is_some();
        let mut row = json!({
            "id": p["name"],
            "label": p["display_name"],
            "configured": true,
            "auth_type": "api_key",
            "key_supported": false,
            "models_source": "live",
            "server": {
                "base_url": p["base_url"],
                "has_key": has_key,
                "context_length": p["context_length"],
                "editable": p["saved"],
            }
        });
        if p["certificate"].is_string() {
            row["server"]["certificate"] = p["certificate"].clone();
        }
        rows.push(row);
    }
    rows.sort_by_key(|p| {
        (
            !p["configured"].as_bool().unwrap_or(false),
            string(p, "label").to_lowercase(),
        )
    });
    Ok(json!({"providers":rows}))
}
/// Whether a provider has a key or sign-in right now, by any of its names.
/// With a bot's profile, the bot's own key, sign-in, or endpoint in it
/// count too, as `prepare_pi_config_locked` gives them to Pi.
pub fn connected(home: &Path, profile_home: Option<&Path>, name: &str) -> Result<bool> {
    let slug = canonical_provider(name);
    let root = common::read_config(home)?;
    let profile_cfg = profile_home
        .map(common::read_config)
        .transpose()?
        .unwrap_or_else(|| json!({}));
    let Some(p) = profiles().iter().find(|p| p["name"] == slug) else {
        // A custom endpoint answers to its name and to custom:<name>. The
        // bot's own endpoints replace the daemon's.
        let mut cfg = root;
        for key in ["providers", "custom_providers"] {
            if profile_cfg.get(key).is_some() {
                cfg[key] = profile_cfg[key].clone();
            }
        }
        return Ok(custom_profiles(&cfg).iter().any(|p| {
            p["name"] == slug
                || p["aliases"]
                    .as_array()
                    .is_some_and(|aliases| aliases.iter().any(|alias| alias == &slug))
        }));
    };
    if read_json(&home.join("providers-disabled.json"))?[slug.as_str()] == true {
        return Ok(false);
    }
    // Signed in outside Hexbot, through the provider's own tool or SDK: the
    // daemon only knows when the user turned it off.
    if matches!(
        string(p, "auth_type"),
        "external_process" | "aws_sdk" | "vertex"
    ) {
        return Ok(true);
    }
    if configured(home, p)? {
        return Ok(true);
    }
    // The Qwen CLI's own sign-in, which the daemon imports to run the bot.
    // That file belongs to the CLI: one it cannot read is no sign-in, and
    // never fails the bot list.
    if slug == "qwen-oauth" {
        let state = import_qwen(home).unwrap_or_default();
        let tokens = if state["tokens"].is_object() {
            &state["tokens"]
        } else {
            &state
        };
        if !string(tokens, "access_token").is_empty() {
            return Ok(true);
        }
    }
    // A key inline in the model config, the bot's own or the daemon's that
    // it inherits. A root model in the older one-line form has no key.
    let mut model = root["model"].clone();
    if !model.is_object() {
        model = json!({});
    }
    if let Some(overrides) = profile_cfg["model"].as_object() {
        for (key, value) in overrides {
            model[key] = value.clone();
        }
    }
    let inline = canonical_provider(string(&model, "provider")) == slug
        && model["api_key"].as_str().is_some_and(|s| !s.is_empty());
    Ok(inline
        || profile_home
            .map(|dir| configured(dir, p))
            .transpose()?
            .unwrap_or(false))
}
fn catalog_models(slug: &str) -> Vec<String> {
    let mut models = profiles()
        .iter()
        .find(|p| p["name"] == slug)
        .and_then(|p| p["models"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect::<Vec<_>>();
    // The pinned Pi knows models released after the profile list was written.
    for id in pi_entry(slug)
        .and_then(|entry| entry["models"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        if !models.iter().any(|known| known == id) {
            models.push(id.to_owned())
        }
    }
    for row in catalog()["curated"].as_array().unwrap() {
        if canonical_provider(string(row, "provider")) == slug {
            let id = string(row, "id").to_owned();
            if !models.contains(&id) {
                models.push(id)
            }
        }
    }
    models
}
fn metadata(cache: &Value, cfg: &Value, provider: &str, model: &str) -> Value {
    let mapped = pi_provider(provider);
    let raw = cache[provider]["models"]
        .get(model)
        .or_else(|| cache[&mapped]["models"].get(model));
    let mut data = raw.cloned().unwrap_or_else(|| json!({}));
    let overrides = &cfg["model_overrides"];
    let patch = overrides[provider]
        .get(model)
        .or_else(|| overrides[&mapped].get(model));
    let defaults = if raw.is_none() {
        overrides[provider]
            .get("_default")
            .or_else(|| overrides.get("_default"))
    } else {
        None
    };
    // A server's own window, from Settings, applies to every model on it.
    if let Some(window) = custom_profiles(cfg)
        .iter()
        .find(|p| p["name"] == provider || format!("custom:{}", string(p, "name")) == provider)
        .and_then(|p| p["context_length"].as_u64())
    {
        data["limit"]["context"] = json!(window);
    }
    for patch in defaults.into_iter().chain(patch) {
        if let Some(context) = patch["context_window"].as_u64() {
            data["limit"]["context"] = json!(context)
        }
        if let Some(output) = patch["max_output_tokens"].as_u64() {
            data["limit"]["output"] = json!(output)
        }
        if let Some(reasoning) = patch["supports_reasoning"].as_bool() {
            data["reasoning"] = json!(reasoning)
        }
        if let Some(vision) = patch["supports_vision"].as_bool() {
            data["modalities"]["input"] = if vision {
                json!(["text", "image"])
            } else {
                json!(["text"])
            }
        }
    }
    data
}
fn model_row(cache: &Value, cfg: &Value, provider: &str, id: &str, live: &Value) -> Value {
    let data = metadata(cache, cfg, provider, id);
    let mut row = json!({"provider":provider,"id":id,"label":id});
    if let Some(levels) = reasoning_levels(cache, cfg, provider, id, live) {
        row["reasoning_levels"] = json!(levels)
    }
    if let Some(context) = data["limit"]["context"].as_u64() {
        row["context"] = json!(context)
    }
    for (source, target) in [("input", "input_cost"), ("output", "output_cost")] {
        if let Some(cost) = data["cost"][source].as_f64() {
            row[target] = json!(if cost == 0.0 {
                "free".to_owned()
            } else {
                format!("${cost:.2}")
            })
        }
    }
    row
}
fn client() -> Result<reqwest::Client> {
    crate::http::client(20, 0).map_err(|_| Error::new(5200, "HTTP client unavailable"))
}
/// For a request to a server the user added: with a trusted certificate it
/// accepts that one alone, else those from public authorities.
fn server_client(certificate: Option<&str>) -> Result<reqwest::Client> {
    match certificate {
        Some(fingerprint) => crate::http::trusting_client(20, fingerprint),
        None => client(),
    }
}
/// What `http_error` says when the server's certificate is not trusted.
const CERTIFICATE_REFUSED: &str =
    "provider request failed: the server's certificate is not trusted";
fn http_error(e: reqwest::Error) -> Error {
    if crate::http::certificate_refused(&e) {
        return Error::new(4211, CERTIFICATE_REFUSED);
    }
    crate::http::error(
        e,
        4211,
        [
            "provider request failed: timeout",
            "provider request failed: connection failed",
            "provider request failed: invalid response",
        ],
    )
}
async fn limited_json(response: reqwest::Response) -> Result<Value> {
    crate::http::json(
        response,
        16 * 1024 * 1024,
        http_error,
        Error::new(4211, "provider response exceeds 16 MiB"),
        Error::new(4211, "provider request failed: invalid response"),
    )
    .await
}

/// Reasoning levels providers report in their live lists, by provider and model.
const LIVE_LEVELS: &str = "live_model_levels.json";
/// What each OpenAI-compatible server's model list said, one entry per server
/// with the address that said it: `{slug: {base_url, models: {id: {input,
/// levels}}}}`. Codex's levels stay in LIVE_LEVELS.
const SERVER_FACTS: &str = "server_models.json";
/// The model inputs Pi's models.json accepts.
const PI_INPUTS: &[&str] = &["text", "image"];
/// Models a provider's live list offers a Fast tier for, by provider.
const LIVE_FAST: &str = "live_model_fast.json";
/// Codex hides models from clients older than this. Hexbot drives every listed
/// model through Pi, so it asks for the full list.
const CODEX_CLIENT_VERSION: &str = "99.0.0";

async fn provider_json(req: reqwest::RequestBuilder) -> Result<Value> {
    let response = req.send().await.map_err(http_error)?;
    if !response.status().is_success() {
        return Err(Error::new(
            4211,
            format!(
                "model catalog request failed (HTTP {})",
                response.status().as_u16()
            ),
        ));
    }
    limited_json(response).await
}
/// Model ids the provider lists right now, with reasoning levels when it reports them.
async fn live_models(home: &Path, p: &Value) -> Result<(Vec<String>, Value)> {
    let cfg = common::read_config(home)?;
    let slug = string(p, "name");
    // Discovery asks the endpoint inference uses: the selected model's
    // base_url, then the provider's base URL variable, then the profile.
    let env_name = string(p, "base_url_env_var");
    let configured = if canonical_provider(string(&cfg["model"], "provider")) == slug {
        cfg["model"]["base_url"]
            .as_str()
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
    } else {
        None
    }
    .or_else(|| {
        (!env_name.is_empty())
            .then(|| common::env_values(home).ok()?.get(env_name).cloned())
            .flatten()
            .or_else(|| std::env::var(env_name).ok())
            .filter(|s| !s.is_empty())
    });
    let base = configured.as_deref().unwrap_or(string(p, "base_url"));
    if slug == "openai-codex" {
        return codex_models(home, base).await;
    }
    let base = base.trim_end_matches('/');
    // A fixed models URL belongs to the built-in endpoint, not an override.
    let url = if configured.is_none() && !string(p, "models_url").is_empty() {
        string(p, "models_url").to_owned()
    } else if slug == "anthropic" && !base.ends_with("/v1") {
        format!("{base}/v1/models")
    } else {
        format!("{base}/models")
    };
    if !url.starts_with("http://") && !url.starts_with("https://") {
        return Ok((vec![], json!({})));
    }
    let http = server_client(servers::certificate_at(p, base).as_deref())?;
    let mut req = http.get(url);
    if slug == "anthropic" {
        req = req.header("anthropic-version", "2023-06-01");
    }
    // A server from Settings sends its key only to the address it was saved
    // for, read with that address under the lock that saving holds.
    let key = if p["saved"] == true {
        servers::key_for_address(home, None, slug, Some(base))?.and_then(|(_, key)| key)
    } else if let Some(inline) = (canonical_provider(string(&cfg["model"], "provider")) == slug)
        .then(|| cfg["model"]["api_key"].as_str())
        .flatten()
        .filter(|key| !key.is_empty())
    {
        // The selected provider's own key, as its requests send it.
        Some(inline.to_owned())
    } else {
        custom_key(home, p)?
    };
    if let Some(k) = &key {
        req = match slug {
            "anthropic" => req.header("x-api-key", k),
            "gemini" => req.header("x-goog-api-key", k),
            _ => req.bearer_auth(k),
        }
    } else if matches!(
        slug,
        "nous" | "qwen-oauth" | "minimax-oauth" | "xai-oauth" | "anthropic"
    ) {
        // Signed-in providers list models with the same token they answer with.
        let auth = credential_headers(home, home, slug).await?;
        for (name, value) in auth["headers"].as_object().into_iter().flatten() {
            if let Some(value) = value.as_str() {
                req = req.header(name.as_str(), value);
            }
        }
    }
    let data = provider_json(req).await?;
    // A server's list also says what its models take; a model it has just
    // loaded gets its thinking levels checked once.
    if p["saved"] == true || slug == "custom" {
        let saved = read_json(&home.join(SERVER_FACTS)).unwrap_or_else(|_| json!({}));
        let facts = servers::learn(
            &http,
            base,
            key.as_deref(),
            &data,
            learned(&saved, slug, base),
        )
        .await;
        // Kept only while the server is still saved at this address, under
        // the lock that saving and removing it hold.
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        let cfg = common::read_config(home)?;
        let current = if slug == "custom" {
            (canonical_provider(string(&cfg["model"], "provider")) == slug)
                .then(|| string(&cfg["model"], "base_url").to_owned())
        } else {
            custom_profiles(&cfg)
                .into_iter()
                .find(|server| string(server, "name") == slug)
                .map(|server| string(&server, "base_url").to_owned())
        };
        if current.is_some_and(|current| current.trim_end_matches('/') == base) {
            servers::remember(home, slug, facts)?;
        }
    }
    let mut models = data["data"]
        .as_array()
        .or_else(|| data["models"].as_array())
        .into_iter()
        .flatten()
        .filter_map(|m| m["id"].as_str().or_else(|| m["name"].as_str()))
        .map(|s| s.trim_start_matches("models/").to_owned())
        .collect::<Vec<_>>();
    models.sort();
    models.dedup();
    Ok((models, json!({})))
}
async fn codex_models(home: &Path, base: &str) -> Result<(Vec<String>, Value)> {
    let auth = credential_headers(home, home, "openai-codex").await?;
    let bearer = string(&auth["headers"], "authorization");
    let mut req = client()?
        .get(format!(
            "{}/models?client_version={CODEX_CLIENT_VERSION}",
            base.trim_end_matches('/')
        ))
        .header("authorization", bearer);
    if let Some(account) = bearer
        .strip_prefix("Bearer ")
        .and_then(jwt_claims)
        .and_then(|claims| {
            claims["https://api.openai.com/auth"]["chatgpt_account_id"]
                .as_str()
                .map(str::to_owned)
        })
    {
        req = req.header("chatgpt-account-id", account);
    }
    let data = provider_json(req).await?;
    let mut ids = vec![];
    let mut levels = json!({});
    let mut fast = vec![];
    for model in data["models"].as_array().into_iter().flatten() {
        let Some(id) = model["slug"].as_str() else {
            continue;
        };
        if model["visibility"].as_str().is_some_and(|v| v != "list") {
            continue;
        }
        ids.push(id.to_owned());
        // ChatGPT names its priority tier Fast and lists it per model.
        if model["service_tiers"]
            .as_array()
            .is_some_and(|tiers| tiers.iter().any(|tier| tier["id"] == "priority"))
        {
            fast.push(id.to_owned());
        }
        if let Some(supported) = model["supported_reasoning_levels"].as_array() {
            let efforts = supported
                .iter()
                .filter_map(|level| level["effort"].as_str())
                .map(|effort| if effort == "none" { "off" } else { effort })
                .collect::<Vec<_>>();
            levels[id] = json!(
                crate::pi::THINKING_LEVELS
                    .iter()
                    .filter(|level| efforts.contains(level))
                    .collect::<Vec<_>>()
            );
        }
    }
    let path = home.join(LIVE_LEVELS);
    let mut saved = read_json(&path).unwrap_or_else(|_| json!({}));
    saved["openai-codex"] = levels.clone();
    write_json(&path, &saved)?;
    let path = home.join(LIVE_FAST);
    let mut saved = read_json(&path).unwrap_or_else(|_| json!({}));
    saved["openai-codex"] = json!(fast);
    write_json(&path, &saved)?;
    Ok((ids, levels))
}
/// Whether a model runs in fast mode: the same model, faster, at a higher price.
/// Anthropic offers it on Claude Opus 5.5 (`speed: "fast"`); ChatGPT marks each
/// model with a Fast tier in its live list (`service_tier: "priority"`).
fn fast_in(saved: &Value, provider: &str, model: &str) -> bool {
    match canonical_provider(provider).as_str() {
        "anthropic" => model == "claude-opus-5-5",
        "openai-codex" => saved["openai-codex"]
            .as_array()
            .is_some_and(|ids| ids.iter().any(|id| id == model)),
        _ => false,
    }
}
pub fn supports_fast(home: &Path, provider: &str, model: &str) -> bool {
    let saved = read_json(&home.join(LIVE_FAST)).unwrap_or_else(|_| json!({}));
    fast_in(&saved, provider, model)
}
/// Give a Pi model the thinking levels its provider reported: Pi steps an
/// unsupported level to the nearest supported one. A server is told `none`
/// when thinking is off, since many think unless asked not to.
fn take_levels(model: &mut Value, levels: &[String], server: bool) {
    model["reasoning"] = json!(levels.iter().any(|level| level != "off"));
    model["thinkingLevelMap"] = crate::pi::THINKING_LEVELS
        .iter()
        .filter_map(|&level| {
            let supported = levels.iter().any(|l| l == level);
            match (level, supported) {
                (_, false) => Some((level.to_owned(), Value::Null)),
                ("off", true) if server => Some((level.to_owned(), json!("none"))),
                ("xhigh" | "max", true) => Some((level.to_owned(), json!(level))),
                _ => None,
            }
        })
        .collect();
}
/// What the server `slug` said about its models, if it said it at `base`: a
/// server moved to another address answers for itself again.
fn learned<'a>(facts: &'a Value, slug: &str, base: &str) -> &'a Value {
    static NOTHING: Value = Value::Null;
    let entry = &facts[slug];
    if entry["base_url"].as_str() == Some(base.trim_end_matches('/')) {
        &entry["models"]
    } else {
        &NOTHING
    }
}
/// Each server's thinking levels by model, for the address it is set to now.
fn server_levels(facts: &Value, cfg: &Value) -> Value {
    let mut levels = json!({});
    let mut servers = custom_profiles(cfg)
        .iter()
        .map(|server| {
            (
                string(server, "name").to_owned(),
                string(server, "base_url").to_owned(),
            )
        })
        .collect::<Vec<_>>();
    if canonical_provider(string(&cfg["model"], "provider")) == "custom" {
        servers.push((
            "custom".into(),
            string(&cfg["model"], "base_url").to_owned(),
        ));
    }
    for (slug, base) in servers {
        for (id, model) in learned(facts, &slug, &base)
            .as_object()
            .into_iter()
            .flatten()
        {
            if model["levels"].is_array() {
                levels[&slug][id] = model["levels"].clone();
            }
        }
    }
    levels
}
fn strings(value: &Value) -> Option<Vec<String>> {
    value.as_array().map(|items| {
        items
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect()
    })
}
/// The thinking levels a model accepts: what both Pi and the provider support,
/// else whichever of them knows the model. `None` means unknown.
fn reasoning_levels(
    cache: &Value,
    cfg: &Value,
    provider: &str,
    id: &str,
    live: &Value,
) -> Option<Vec<String>> {
    let pi = pi_entry(provider).and_then(|entry| strings(&entry["levels"][id]));
    match (pi, strings(&live[id])) {
        (Some(pi), Some(live)) => {
            let both = pi
                .iter()
                .filter(|level| live.contains(level))
                .cloned()
                .collect::<Vec<_>>();
            // Pi runs a model it knows with its own levels.
            Some(if both.is_empty() { pi } else { both })
        }
        (Some(levels), None) | (None, Some(levels)) => Some(levels),
        (None, None) => (metadata(cache, cfg, provider, id)["reasoning"] == false)
            .then(|| vec!["off".to_owned()]),
    }
}
pub async fn model_options(home: &Path, p: &Value) -> Result<Value> {
    let cfg = common::read_config(home)?;
    let current = canonical_provider(string(&cfg["model"], "provider"));
    let mut rows = vec![];
    for provider in profiles() {
        let slug = string(provider, "name");
        let configured = configured(home, provider)?;
        let mut models = if configured || p["include_unconfigured"] == true {
            catalog_models(slug)
        } else {
            vec![]
        };
        let mut source = "catalog";
        let mut error = None;
        let mut levels = Value::Null;
        // Choosing a provider asks it for its current list when that list holds
        // only models an agent can run: Codex's plan list, a dedicated models URL,
        // or a provider with no catalog of its own. Others use the pinned catalog
        // unless asked to refresh.
        let requested = canonical_provider(string(p, "provider"));
        let listed = slug == "openai-codex"
            || !string(provider, "models_url").is_empty()
            || provider["models"].as_array().is_none_or(Vec::is_empty);
        if configured
            && (requested.is_empty() || requested == slug)
            && (p["refresh"] == true || (!requested.is_empty() && listed))
        {
            match live_models(home, provider).await {
                Ok((m, live)) if !m.is_empty() => {
                    models = m;
                    levels = live;
                    source = "live"
                }
                Ok(_) => {}
                Err(e) => error = Some(e.message),
            }
        }
        // The current model stays selectable when discovery fails, not when the
        // provider answered without it.
        if configured
            && source != "live"
            && current == slug
            && let Some(model) = cfg["model"]["default"].as_str().filter(|id| !id.is_empty())
            && !models.iter().any(|id| id == model)
        {
            models.push(model.to_owned());
        }
        let mut row = json!({
            "slug": slug,
            "name": provider["display_name"].as_str().unwrap_or(slug),
            "is_current": current == slug,
            "total_models": models.len(),
            "models": models,
            "authenticated": configured,
            "auth_type": provider["auth_type"].as_str().unwrap_or("api_key"),
            "key_env": provider["env_vars"][0].as_str().unwrap_or(""),
            "source": source,
            "pricing": {}
        });
        if let Some(error) = error {
            row["error"] = json!(error)
        }
        if levels.is_object() {
            row["levels"] = levels
        }
        rows.push(row);
    }
    for provider in custom_profiles(&cfg) {
        let slug = string(&provider, "name");
        let active = current == slug || current == format!("custom:{slug}");
        let mut models = provider["models"].as_array().cloned().unwrap_or_default();
        if active
            && let Some(model) = cfg["model"]["default"].as_str()
            && !models.iter().any(|id| id == model)
        {
            models.push(json!(model));
        }
        let mut error = None;
        let requested = canonical_provider(string(p, "provider"));
        if if requested.is_empty() {
            p["refresh"] == true
        } else {
            requested == slug || requested == format!("custom:{slug}")
        } {
            match live_models(home, &provider).await {
                Ok((ids, _)) if !ids.is_empty() => {
                    models = ids.into_iter().map(Value::from).collect()
                }
                Err(e) => error = Some(e.message),
                _ => {}
            }
        }
        let mut row = json!({
            "slug": slug,
            "name": provider["display_name"],
            "aliases": provider["aliases"],
            "is_user_defined": true,
            "is_current": active,
            "total_models": models.len(),
            "models": models,
            "authenticated": true,
            "auth_type": "api_key",
            "source": "custom",
            "pricing": {}
        });
        if let Some(error) = error {
            row["error"] = json!(error);
        }
        rows.push(row);
    }
    Ok(
        json!({"providers":rows,"model":cfg["model"]["default"].as_str().unwrap_or(""),"provider":current}),
    )
}
pub async fn list_models(home: &Path, p: &Value) -> Result<Value> {
    let slug = canonical_provider(string(p, "provider"));
    let mut options = p.clone();
    if !options.is_object() {
        options = json!({})
    }
    if !slug.is_empty() && options.get("include_unconfigured").is_none() {
        options["include_unconfigured"] = json!(true)
    }
    let options = model_options(home, &options).await?;
    let cache = read_json(&home.join("models_dev_cache.json")).unwrap_or_else(|_| json!({}));
    let saved_levels = read_json(&home.join(LIVE_LEVELS)).unwrap_or_else(|_| json!({}));
    let cfg = common::read_config(home)?;
    let server_levels = server_levels(
        &read_json(&home.join(SERVER_FACTS)).unwrap_or_else(|_| json!({})),
        &cfg,
    );
    let mut all = vec![];
    let mut live = false;
    let mut errors = vec![];
    let mut listed = HashMap::new();
    for row in options["providers"].as_array().unwrap() {
        let provider = string(row, "slug");
        if !slug.is_empty()
            && slug != provider
            && !row["aliases"]
                .as_array()
                .is_some_and(|aliases| aliases.iter().any(|alias| alias == &slug))
        {
            continue;
        }
        live |= row["source"] == "live";
        if let Some(error) = row["error"].as_str() {
            errors.push(error.to_owned())
        }
        let mut ids = row["models"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(Value::as_str)
            .map(str::to_owned)
            .collect::<Vec<_>>();
        if ids.is_empty() {
            ids = catalog_models(provider)
        }
        // A server's levels come only from what it said at its current address.
        let levels = if row["is_user_defined"] == true || provider == "custom" {
            &server_levels[provider]
        } else if row["levels"].is_object() {
            &row["levels"]
        } else {
            &saved_levels[provider]
        };
        for id in &ids {
            all.push(model_row(&cache, &cfg, provider, id, levels))
        }
        if row["source"] == "live" {
            listed.insert(provider.to_owned(), (ids, levels.clone()));
        }
    }
    // A recommendation the provider no longer lists cannot be chosen.
    let mut curated = catalog()["curated"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| {
            let provider = canonical_provider(string(m, "provider"));
            if !slug.is_empty() && provider != slug {
                return None;
            }
            let levels = match listed.get(&provider) {
                Some((ids, _)) if !ids.iter().any(|id| id == string(m, "id")) => return None,
                _ if provider == "custom" => &server_levels[&provider],
                Some((_, levels)) => levels,
                None => &saved_levels[&provider],
            };
            let mut row = m.clone();
            if let Some(levels) = reasoning_levels(&cache, &cfg, &provider, string(m, "id"), levels)
            {
                row["reasoning_levels"] = json!(levels)
            }
            Some(row)
        })
        .collect::<Vec<_>>();
    let fast = read_json(&home.join(LIVE_FAST)).unwrap_or_else(|_| json!({}));
    for row in all.iter_mut().chain(curated.iter_mut()) {
        if fast_in(&fast, string(row, "provider"), string(row, "id")) {
            row["fast"] = json!(true)
        }
    }
    all.sort_by_key(|v| string(v, "label").to_lowercase());
    let mut output = json!({"curated":curated,"all_source":if all.is_empty(){"none"}else if live{"mixed"}else{"catalog"},"all":all});
    if !errors.is_empty() {
        output["error"] = json!(errors.join("; "))
    }
    Ok(output)
}

/// Determine which `daemon_oauth` slug `prepare_pi_config_locked` will export
/// as `"oauth"` for `provider`, so `prepare_pi_for_request` can refresh it
/// before running a single `prepare_pi_config_locked` pass.
fn daemon_oauth_slug(
    home: &Path,
    profile_home: &Path,
    agent_dir: &Path,
    provider: &str,
) -> Result<Option<String>> {
    let slug = canonical_provider(provider);
    if !daemon_oauth(&slug) && slug != "xai" {
        return Ok(None);
    }
    let root_cfg = common::read_config(home)?;
    let profile_cfg = common::read_config(profile_home)?;
    let model_field = |field: &str| -> Option<&str> {
        if let Some(model) = profile_cfg["model"].as_object()
            && let Some(value) = model.get(field)
        {
            return value.as_str().filter(|s| !s.is_empty());
        }
        root_cfg["model"][field].as_str().filter(|s| !s.is_empty())
    };
    let selected_provider = canonical_provider(model_field("provider").unwrap_or(""));
    let inline_api_key = model_field("api_key");
    let root_creds = DirCredentials::load(home)?;
    let profile_creds = DirCredentials::load(profile_home)?;
    let has_api_key = |target: &str| -> Result<bool> {
        if root_creds.disabled[target] == true {
            return Ok(false);
        }
        if target == selected_provider && inline_api_key.is_some() {
            return Ok(true);
        }
        let p = profile(target)?;
        Ok(
            key_in(&profile_creds, p, CopilotGh::Resolved(None), None).is_some()
                || key_in(&root_creds, p, CopilotGh::Resolved(None), None).is_some(),
        )
    };
    let target = if slug == "xai" {
        "xai-oauth"
    } else {
        slug.as_str()
    };
    if target == "xai-oauth" && selected_provider == "xai" {
        // `prepare_pi_config_locked` skips `xai-oauth` when `xai` is selected;
        // `auth["xai"]` stays `"oauth"` only if `"xai"` is neither disabled nor
        // given an API key and the existing mirror already holds an OAuth entry.
        if root_creds.disabled["xai"] == true || has_api_key("xai")? {
            return Ok(None);
        }
        let existing = read_json(&agent_dir.join("auth.json"))?;
        return Ok((existing["xai"]["type"] == "oauth").then(|| "xai-oauth".to_owned()));
    }
    // `"xai"` runs after `"xai-oauth"` in `profiles()` when neither is selected,
    // so an enabled `"xai"` API key (or disabled `"xai"`, which removes `"xai"`) wins.
    if target == "xai-oauth"
        && selected_provider != "xai-oauth"
        && (root_creds.disabled["xai"] == true || has_api_key("xai")?)
    {
        return Ok(None);
    }
    if root_creds.disabled[target] == true || has_api_key(target)? {
        return Ok(None);
    }
    let profile_state = oauth_in(&profile_creds.dir, &profile_creds.auth, target)?;
    let state = if profile_state.is_object() {
        profile_state
    } else {
        oauth_in(&root_creds.dir, &root_creds.auth, target)?
    };
    let tokens = if state["tokens"].is_object() {
        &state["tokens"]
    } else {
        &state
    };
    Ok((!string(tokens, "access_token").is_empty()).then(|| target.to_owned()))
}

/// Prepare transport credentials. The daemon alone owns and rotates OAuth refresh tokens.
pub fn prepare_pi_for_bot(home: &Path, bot: &str, agent_dir: &Path) -> Result<()> {
    common::identifier(bot)?;
    prepare_pi_config(home, Some(&home.join("profiles").join(bot)), agent_dir)
}
/// Short-lived callers without the extension also start with a current access token.
pub async fn prepare_pi_for_request(
    home: &Path,
    bot: &str,
    agent_dir: &Path,
    provider: Option<&str>,
) -> Result<()> {
    common::identifier(bot)?;
    let profile_home = home.join("profiles").join(bot);
    if let Some(provider) = provider
        && let Some(slug) = daemon_oauth_slug(home, &profile_home, agent_dir, provider)?
    {
        request_auth(home, bot, &slug).await?;
    }
    let needs_gh = {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        prepare_pi_config_locked(
            home,
            Some(&profile_home),
            agent_dir,
            provider,
            CopilotGh::CachedOnly,
        )?
    };
    if needs_gh
        && let Some(token) = tokio::task::spawn_blocking(cached_github_cli_token)
            .await
            .map_err(|e| Error::new(5200, e.to_string()))?
    {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        prepare_pi_config_locked(
            home,
            Some(&profile_home),
            agent_dir,
            provider,
            CopilotGh::Resolved(Some(&token)),
        )?;
    }
    Ok(())
}
fn prepare_pi_config(home: &Path, profile_home: Option<&Path>, agent_dir: &Path) -> Result<()> {
    let needs_gh = {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        prepare_pi_config_locked(home, profile_home, agent_dir, None, CopilotGh::CachedOnly)?
    };
    if needs_gh && let Some(token) = cached_github_cli_token() {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        prepare_pi_config_locked(
            home,
            profile_home,
            agent_dir,
            None,
            CopilotGh::Resolved(Some(&token)),
        )?;
    }
    Ok(())
}
// The caller holds the credentials lock across the store update and every Pi mirror.
fn refresh_pi_mirrors(home: &Path) -> Result<()> {
    for dir in env_paths(home)? {
        let agent_dir = dir.join("pi");
        if agent_dir.is_dir() {
            if fs::symlink_metadata(&agent_dir)?.file_type().is_symlink() {
                return Err(Error::new(4202, "Pi directory must not be a symlink"));
            }
            prepare_pi_config_locked(
                home,
                (dir != home).then_some(dir.as_path()),
                &agent_dir,
                None,
                CopilotGh::CachedOnly,
            )?;
        }
    }
    Ok(())
}
fn prepare_pi_config_locked(
    home: &Path,
    profile_home: Option<&Path>,
    agent_dir: &Path,
    requested_provider: Option<&str>,
    gh: CopilotGh<'_>,
) -> Result<bool> {
    let root = common::read_config(home)?;
    let profile_cfg = profile_home
        .map(common::read_config)
        .transpose()?
        .unwrap_or_else(|| json!({}));
    let mut cfg = root.clone();
    if profile_home.is_some() {
        for key in [
            "model_overrides",
            "providers",
            "custom_providers",
            "fallback_providers",
        ] {
            if profile_cfg.get(key).is_some() {
                cfg[key] = profile_cfg[key].clone();
            }
        }
        if let Some(model) = profile_cfg["model"].as_object() {
            if !cfg["model"].is_object() {
                cfg["model"] = json!({});
            }
            for (key, value) in model {
                cfg["model"][key] = value.clone();
            }
        }
    }
    let selected_provider = canonical_provider(string(&cfg["model"], "provider"));
    let mut fallbacks = cfg["fallback_providers"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    for row in common::rows(
        &crate::db::open(home)?,
        "SELECT value FROM settings WHERE key='fallback_model'",
        &[],
    )? {
        if let Ok(Value::String(choice)) = serde_json::from_str::<Value>(string(&row, "value"))
            && let Some((provider, model)) = choice.split_once('/')
        {
            fallbacks.push(json!({"provider":provider,"model":model}));
        }
    }
    let copilot_needed = selected_provider == "copilot"
        || requested_provider.map(canonical_provider).as_deref() == Some("copilot")
        || fallbacks
            .iter()
            .any(|fallback| canonical_provider(string(fallback, "provider")) == "copilot");
    let root_creds = DirCredentials::load(home)?;
    let profile_creds = profile_home.map(DirCredentials::load).transpose()?;
    let disabled = &root_creds.disabled;
    let mut auth = read_json(&agent_dir.join("auth.json"))?;
    let mut needs_gh_probe = false;
    for p in profiles() {
        let slug = string(p, "name");
        let pi = pi_provider(slug);
        // xAI API and subscription credentials share a Pi transport. Use the bot's selected grant.
        if matches!(slug, "xai" | "xai-oauth")
            && matches!(selected_provider.as_str(), "xai" | "xai-oauth")
            && slug != selected_provider
        {
            continue;
        }
        if slug == "copilot-acp" && disabled[slug] != true {
            auth[&pi] = json!({"type":"api_key","key":"external-process"});
        }
        if disabled[slug] == true {
            if let Some(object) = auth.as_object_mut() {
                object.remove(&pi);
            }
            continue;
        }
        let profile_key = profile_creds
            .as_ref()
            .and_then(|creds| key_in(creds, p, CopilotGh::Resolved(None), None));
        let inline_key = if slug == selected_provider {
            cfg["model"]["api_key"]
                .as_str()
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        } else {
            None
        };
        let resolved_key = inline_key.or(profile_key).or_else(|| {
            key_in(
                &root_creds,
                p,
                gh,
                (slug == "copilot" && copilot_needed).then_some(&mut needs_gh_probe),
            )
        });
        if let Some(key) = resolved_key {
            auth[&pi] = json!({"type":"api_key","key":key});
            continue;
        }
        let profile_state = profile_creds
            .as_ref()
            .map(|creds| oauth_in(&creds.dir, &creds.auth, slug))
            .transpose()?
            .unwrap_or(Value::Null);
        let mut state = if profile_state.is_object() {
            profile_state
        } else {
            oauth_in(&root_creds.dir, &root_creds.auth, slug)?
        };
        if slug == "qwen-oauth"
            && string(&state, "access_token").is_empty()
            && !state["tokens"].is_object()
        {
            state = import_qwen_with_config(&root)?;
        }
        let tokens = if state["tokens"].is_object() {
            &state["tokens"]
        } else {
            &state
        };
        let access = string(tokens, "access_token");
        if access.is_empty() {
            if daemon_oauth(slug) && auth[&pi]["type"] == "oauth" {
                auth.as_object_mut().unwrap().remove(&pi);
            }
            continue;
        }
        if daemon_oauth(slug) {
            let shared = read_json(&shared_grant_path(home, slug, tokens))?;
            let access = shared["access_token"]
                .as_str()
                .filter(|s| !s.is_empty())
                .unwrap_or(access);
            // Pi retains its OAuth transport behavior, but only the daemon can refresh.
            auth[&pi] =
                json!({"type":"oauth","access":access,"refresh":"","expires":8640000000000000u64});
            if slug == "openai-codex"
                && let Some(claims) = jwt_claims(access)
            {
                auth[&pi]["accountId"] =
                    claims["https://api.openai.com/auth"]["chatgpt_account_id"].clone();
            }
        } else {
            auth[&pi] = json!({"type":"api_key","key":state["agent_key"].as_str().filter(|s|!s.is_empty()).unwrap_or(access)});
        }
    }
    let mut providers = json!({});
    let pi_catalog = pi_catalog();
    let cache = read_json(&home.join("models_dev_cache.json")).unwrap_or_else(|_| json!({}));
    let live_levels = read_json(&home.join(LIVE_LEVELS)).unwrap_or_else(|_| json!({}));
    let server_facts = read_json(&home.join(SERVER_FACTS)).unwrap_or_else(|_| json!({}));
    for p in profiles() {
        let slug = string(p, "name");
        let pi = pi_provider(slug);
        let selected = selected_provider == slug;
        // ACP's custom stream is registered by the bundled Pi extension.
        if slug == "copilot-acp" {
            continue;
        }
        let env_name = string(p, "base_url_env_var");
        let override_url = if env_name.is_empty() {
            None
        } else {
            profile_creds
                .as_ref()
                .and_then(|creds| creds.env.get(env_name).cloned())
                .or_else(|| root_creds.env.get(env_name).cloned())
                .or_else(|| std::env::var(env_name).ok())
                .filter(|v| !v.is_empty())
        };
        let configured_url = if selected {
            cfg["model"]["base_url"].as_str().filter(|s| !s.is_empty())
        } else {
            None
        };
        let native = NATIVE.contains(&pi.as_str());
        // Copilot's generic host serves every plan; Pi's own models name the individual one.
        let override_base =
            configured_url.is_some() || override_url.is_some() || matches!(slug, "zai" | "copilot");
        let base = configured_url
            .or(override_url.as_deref())
            .unwrap_or(string(p, "base_url"));
        if base.is_empty() {
            continue;
        }
        let mut ids = catalog_models(slug);
        for fallback in &fallbacks {
            if canonical_provider(string(fallback, "provider")) == slug
                && !ids.iter().any(|id| id == string(fallback, "model"))
            {
                ids.push(string(fallback, "model").to_owned());
            }
        }
        if selected {
            let model = string(&cfg["model"], "default");
            if !model.is_empty() && !ids.iter().any(|s| s == model) {
                ids.push(model.to_owned())
            }
        }
        // Match the `num_ctx` sent for every model on this endpoint.
        let configured_window = custom_context_window(slug, &root, &profile_cfg);
        if native {
            let known = pi_catalog["providers"][&pi]["models"].as_array();
            ids.retain(|id| !known.is_some_and(|known| known.iter().any(|v| v == id)));
            if ids.is_empty() {
                if override_base {
                    providers[&pi] = json!({"baseUrl":base});
                }
                continue;
            }
        }
        let models = ids
            .into_iter()
            .map(|id| {
                let meta = metadata(&cache, &cfg, slug, &id);
                // Pi 1.5 rejects the whole models.json for a zero window or output limit.
                let window = configured_window
                    .or_else(|| meta["limit"]["context"].as_u64())
                    .filter(|&window| window > 0)
                    .or_else(|| {
                        // Only a model newer than Hexbot's list too; models.dev sizes listed ones.
                        let listed = p["models"]
                            .as_array()
                            .is_some_and(|models| models.iter().any(|m| m == id.as_str()));
                        if listed { None } else { catalog_window(slug) }
                    })
                    .unwrap_or(DEFAULT_CONTEXT_WINDOW);
                let mut model = json!({
                    "id": id,
                    "name": id,
                    "reasoning": meta["reasoning"].as_bool().unwrap_or(false),
                    "input": meta["modalities"]["input"]
                        .as_array()
                        .cloned()
                        .or_else(|| learned(&server_facts, slug, base)[&id]["input"].as_array().cloned())
                        .unwrap_or_else(|| vec![json!("text")]),
                    "cost": {
                        "input": meta["cost"]["input"].as_f64().unwrap_or(0.0),
                        "output": meta["cost"]["output"].as_f64().unwrap_or(0.0),
                        "cacheRead": meta["cost"]["cache_read"].as_f64().unwrap_or(0.0),
                        "cacheWrite": meta["cost"]["cache_write"].as_f64().unwrap_or(0.0)
                    },
                    "contextWindow": window,
                    "maxTokens": meta["limit"]["output"].as_u64().filter(|&n| n > 0).unwrap_or(8192)
                });
                // For models Pi dropped, keep their protocol and let Pi resolve
                // its endpoint unless the user supplied a provider URL.
                if let Some(api) = p["model_apis"][&id].as_str() {
                    model["api"] = json!(api);
                } else if native && !override_base {
                    // A provider baseUrl would also replace Pi's built-in model endpoints.
                    model["baseUrl"] = json!(base);
                }
                // A model newer than the pinned Pi takes the levels its provider reported.
                // The single endpoint's levels hold only for the address they came from,
                // and never over a `supports_reasoning: false` override.
                if let Some(levels) = strings(&live_levels[slug][&id]).or_else(|| {
                    (meta["reasoning"] != false)
                        .then(|| strings(&learned(&server_facts, slug, base)[&id]["levels"]))
                        .flatten()
                }) {
                    take_levels(&mut model, &levels, slug == "custom");
                }
                model
            })
            .collect::<Vec<_>>();
        let api = if native {
            string(&pi_catalog["providers"][&pi], "api")
        } else {
            match string(p, "api_mode") {
                "anthropic_messages" | "anthropic" => "anthropic-messages",
                "responses" | "codex_responses" => "openai-responses",
                _ => "openai-completions",
            }
        };
        let mut entry = json!({"api":api,"models":models});
        if !native || override_base {
            entry["baseUrl"] = json!(base);
        }
        if !native {
            entry["authHeader"] = json!(!matches!(slug, "custom" | "ollama" | "lmstudio"));
        }
        // xAI API and subscription auth share one Pi provider and contribute different ids.
        // A provider-wide URL covers the other profile's rows too.
        let wide = entry.get("baseUrl").is_some();
        if let Some(existing) = providers[&pi]["models"].as_array() {
            let models = entry["models"].as_array_mut().unwrap();
            for model in existing {
                if !models.iter().any(|m| m["id"] == model["id"]) {
                    let mut model = model.clone();
                    if wide && let Some(model) = model.as_object_mut() {
                        model.remove("baseUrl");
                    }
                    models.push(model);
                }
            }
        }
        providers[&pi] = entry;
    }
    for custom in custom_profiles(&cfg) {
        let slug = string(&custom, "name");
        let mut ids = custom["models"].as_array().cloned().unwrap_or_default();
        let selected = selected_provider == slug || selected_provider == format!("custom:{slug}");
        for fallback in &fallbacks {
            let provider = canonical_provider(string(fallback, "provider"));
            if (provider == slug || provider == format!("custom:{slug}"))
                && !ids.iter().any(|id| id == string(fallback, "model"))
            {
                ids.push(json!(string(fallback, "model")));
            }
        }
        if selected
            && let Some(id) = cfg["model"]["default"].as_str()
            && !ids.iter().any(|m| m == id)
        {
            ids.push(json!(id));
        }
        let said = learned(&server_facts, slug, string(&custom, "base_url"));
        let models = ids
            .into_iter()
            .filter_map(|v| v.as_str().map(str::to_owned))
            .map(|id| {
                let meta = metadata(&cache, &cfg, slug, &id);
                let mut model = json!({
                    "id": id,
                    "name": id,
                    "contextWindow": meta["limit"]["context"].as_u64().filter(|&n| n > 0).unwrap_or(DEFAULT_CONTEXT_WINDOW),
                    "maxTokens": meta["limit"]["output"].as_u64().filter(|&n| n > 0).unwrap_or(8192),
                    "reasoning": meta["reasoning"].as_bool().unwrap_or(false),
                    "input": meta["modalities"]["input"]
                        .as_array()
                        .cloned()
                        .or_else(|| said[&id]["input"].as_array().cloned())
                        .unwrap_or_else(|| vec![json!("text")])
                });
                // What the server said it supports, unless model_overrides says otherwise.
                if meta["reasoning"] != false
                    && let Some(levels) = strings(&said[&id]["levels"])
                {
                    take_levels(&mut model, &levels, true);
                }
                model
            })
            .collect::<Vec<_>>();
        let api = match string(&custom, "api_mode") {
            "anthropic_messages" => "anthropic-messages",
            "responses" | "codex_responses" => "openai-responses",
            _ => "openai-completions",
        };
        let key = profile_creds
            .as_ref()
            .and_then(|creds| custom_key_in(creds, &custom, CopilotGh::Resolved(None)))
            .or_else(|| custom_key_in(&root_creds, &custom, gh));
        for id in [slug.to_owned(), format!("custom:{slug}")] {
            if custom["saved"] == true {
                // A server from Settings gets its key from the daemon on each
                // request, for the address it was saved for (`server_auth`):
                // a running Pi keeps its address but rereads auth.json. Pi
                // needs some key to send anything, even to a keyless server.
                providers[&id] = json!({"baseUrl":custom["base_url"],"api":api,"models":models,"apiKey":SERVER_KEY_PLACEHOLDER});
                if let Some(auth) = auth.as_object_mut() {
                    auth.remove(&id);
                }
                continue;
            }
            providers[&id] = json!({"baseUrl":custom["base_url"],"api":api,"models":models,"authHeader":key.is_some()});
            if let Some(key) = &key {
                auth[&id] = json!({"type":"api_key","key":key})
            }
        }
    }
    write_json_if_changed(&agent_dir.join("auth.json"), &auth)?;
    let mut models = read_json(&agent_dir.join("models.json"))?;
    if !models["providers"].is_object() {
        models["providers"] = json!({})
    }
    for (k, v) in providers.as_object().unwrap() {
        models["providers"][k] = v.clone()
    }
    // Retained custom models use the same current window as outgoing requests.
    if let Some(window) =
        custom_context_window("custom", &root, &profile_cfg).filter(|&window| window > 0)
    {
        for provider in ["custom", "custom:custom"] {
            for model in models["providers"]
                .get_mut(provider)
                .and_then(|entry| entry.get_mut("models"))
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                model["contextWindow"] = json!(window);
            }
        }
    }
    // Pi rejects the whole file, and with it every provider in it, when one
    // model lists an input it does not know, such as models.dev's video or pdf.
    for model in models["providers"]
        .as_object_mut()
        .into_iter()
        .flat_map(|providers| providers.values_mut())
        .filter_map(|entry| entry.get_mut("models").and_then(Value::as_array_mut))
        .flatten()
    {
        if let Some(input) = model.get_mut("input").and_then(Value::as_array_mut) {
            input.retain(|kind| PI_INPUTS.iter().any(|known| kind == known));
            if input.is_empty() {
                input.push(json!("text"));
            }
        }
    }
    write_json_if_changed(&agent_dir.join("models.json"), &models)?;
    write_pi_settings(agent_dir, &models["providers"])?;
    Ok(needs_gh_probe)
}
fn jwt_claims(token: &str) -> Option<Value> {
    let payload = token.split('.').nth(1)?;
    let bytes = base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(payload)
        .ok()?;
    serde_json::from_slice(&bytes).ok()
}

#[derive(Clone)]
struct Login {
    home: PathBuf,
    caller: String,
    provider: String,
    public: Value,
    device: String,
    token_url: String,
    issuer: String,
    client_id: String,
    deadline: f64,
    next_poll: f64,
    interval: f64,
    epoch: u64,
}
fn logins() -> &'static tokio::sync::Mutex<HashMap<String, Login>> {
    static LOGINS: OnceLock<tokio::sync::Mutex<HashMap<String, Login>>> = OnceLock::new();
    LOGINS.get_or_init(|| tokio::sync::Mutex::new(HashMap::new()))
}
fn endpoint(home: &Path, slug: &str, default: &str) -> Result<String> {
    // Endpoint overrides are operator-controlled files, never accepted in RPC input.
    let cfg = common::read_config(home)?;
    let value = cfg["provider_auth"][slug]["issuer"]
        .as_str()
        .unwrap_or(default)
        .trim_end_matches('/');
    let parsed = url::Url::parse(value).map_err(|_| Error::new(4211, "invalid provider issuer"))?;
    if parsed.scheme() != "https"
        && !(parsed.scheme() == "http"
            && matches!(parsed.host_str(), Some("127.0.0.1" | "localhost" | "[::1]")))
    {
        return Err(Error::new(4211, "provider issuer requires HTTPS"));
    }
    Ok(value.to_owned())
}
async fn response_json(response: reqwest::Response) -> Result<Value> {
    let status = response.status();
    if !status.is_success() {
        return Err(Error::new(
            4211,
            format!("provider sign-in request failed (HTTP {})", status.as_u16()),
        ));
    }
    limited_json(response).await
}
async fn login_start(home: &Path, caller: &str, provider: &str) -> Result<Value> {
    let slug = canonical_provider(provider);
    if !matches!(slug.as_str(), "openai-codex" | "xai-oauth" | "nous") {
        return Ok(
            json!({"supported":false,"provider":slug,"message":"This provider requires an API key or an imported OAuth grant."}),
        );
    }
    let (default, client_id, path, scope) = match slug.as_str() {
        "openai-codex" => (
            "https://auth.openai.com",
            "app_EMoamEEZ73f0CkXaXp7hrann",
            "/api/accounts/deviceauth/usercode",
            "",
        ),
        "xai-oauth" => (
            "https://auth.x.ai",
            "b1a00492-073a-47ea-816f-4c329264a828",
            "/oauth2/device/code",
            "openid profile email offline_access grok-cli:access api:access",
        ),
        _ => (
            "https://portal.nousresearch.com",
            "hermes-cli",
            "/api/oauth/device/code",
            "inference:invoke",
        ),
    };
    let epoch = read_json(&home.join("providers-disabled.json"))?[format!("__epoch_{slug}")]
        .as_u64()
        .unwrap_or(0);
    let issuer = endpoint(home, &slug, default)?;
    let request = client()?.post(format!("{issuer}{path}"));
    let response = if slug == "openai-codex" {
        request.json(&json!({"client_id":client_id})).send().await
    } else {
        request
            .form(&[("client_id", client_id), ("scope", scope)])
            .send()
            .await
    }
    .map_err(http_error)?;
    let data = response_json(response).await?;
    let code = string(&data, "user_code");
    let device = string(
        &data,
        if slug == "openai-codex" {
            "device_auth_id"
        } else {
            "device_code"
        },
    );
    if code.is_empty() || device.is_empty() {
        return Err(Error::new(
            4211,
            "provider device-code response was incomplete",
        ));
    }
    let url = if slug == "openai-codex" {
        format!("{issuer}/codex/device")
    } else {
        data["verification_uri_complete"]
            .as_str()
            .or_else(|| data["verification_uri"].as_str())
            .unwrap_or("")
            .to_owned()
    };
    let parsed = url::Url::parse(&url).map_err(|_| Error::new(4211, "invalid verification URL"))?;
    if parsed.scheme() != "https" && !(parsed.scheme() == "http" && url.starts_with(&issuer)) {
        return Err(Error::new(4211, "untrusted verification URL"));
    }
    let id = common::id();
    let public = json!({"supported":true,"login_id":id,"provider":slug,"status":"pending","url":url,"code":code,"message":""});
    let now = common::now();
    let interval = data["interval"]
        .as_f64()
        .or_else(|| {
            data["interval"]
                .as_str()
                .and_then(|s| s.parse::<f64>().ok())
        })
        .unwrap_or(5.0)
        .clamp(1.0, 30.0);
    let token_url = format!(
        "{issuer}{}",
        match slug.as_str() {
            "openai-codex" => "/api/accounts/deviceauth/token",
            "xai-oauth" => "/oauth2/token",
            _ => "/api/oauth/token",
        }
    );
    let login = Login {
        home: home.to_path_buf(),
        caller: caller.to_owned(),
        provider: slug.clone(),
        public: public.clone(),
        device: device.to_owned(),
        token_url,
        issuer,
        client_id: client_id.to_owned(),
        deadline: now
            + data["expires_in"]
                .as_f64()
                .unwrap_or(900.0)
                .clamp(1.0, 900.0),
        next_poll: now + interval,
        interval,
        epoch,
    };
    let mut entries = logins().lock().await;
    entries.retain(|_, entry| entry.deadline + 900.0 > now);
    for entry in entries.values_mut() {
        if entry.home == home && entry.provider == slug && entry.public["status"] == "pending" {
            entry.public["status"] = json!("cancelled");
            entry.public["message"] = json!("Sign-in replaced by another request.")
        }
    }
    entries.insert(id.clone(), login);
    drop(entries);
    let home = home.to_path_buf();
    let caller = caller.to_owned();
    tokio::spawn(async move {
        loop {
            tokio::time::sleep(Duration::from_secs_f64(interval)).await;
            match login_poll(&home, &caller, &id, false).await {
                Ok(v) if v["status"] == "pending" => {}
                _ => break,
            }
        }
    });
    Ok(public)
}
async fn login_poll(home: &Path, caller: &str, id: &str, cancel: bool) -> Result<Value> {
    common::user(home, caller)?;
    let mut entries = logins().lock().await;
    let entry = entries
        .get_mut(id)
        .filter(|e| e.home == home && e.caller == caller)
        .ok_or_else(|| Error::new(4210, "unknown sign-in"))?;
    if entry.public["status"] != "pending" {
        return Ok(entry.public.clone());
    }
    if cancel {
        entry.public["status"] = json!("cancelled");
        entry.public["message"] = json!("Sign-in cancelled.");
        return Ok(entry.public.clone());
    }
    let now = common::now();
    if now >= entry.deadline {
        entry.public["status"] = json!("error");
        entry.public["message"] = json!("Sign-in timed out. Start it again when you are ready.");
        return Ok(entry.public.clone());
    }
    if now < entry.next_poll {
        return Ok(entry.public.clone());
    }
    entry.next_poll = now + entry.interval;
    let login = entry.clone();
    drop(entries);
    let result = poll_token(&login).await;
    let mut entries = logins().lock().await;
    let entry = entries
        .get_mut(id)
        .ok_or_else(|| Error::new(4210, "unknown sign-in"))?;
    // Recheck after network activity: cancelling must never install a late grant.
    if entry.public["status"] != "pending" {
        return Ok(entry.public.clone());
    }
    match result {
        Ok(Some(tokens)) => match save_tokens(home, &login, &tokens) {
            Ok(()) => {
                entry.public["status"] = json!("done");
                entry.public["message"] = json!("Signed in.")
            }
            Err(e) => {
                entry.public["status"] = json!("error");
                entry.public["message"] = json!(e.message)
            }
        },
        Ok(None) => {}
        Err(e) if e.code == 4212 => {
            entry.interval = (entry.interval + 1.0).min(30.0);
            entry.next_poll = common::now() + entry.interval
        }
        Err(e) => {
            entry.public["status"] = json!("error");
            entry.public["message"] = json!(e.message)
        }
    }
    Ok(entry.public.clone())
}
async fn poll_token(login: &Login) -> Result<Option<Value>> {
    let request = client()?.post(&login.token_url);
    let response = if login.provider == "openai-codex" {
        request
            .json(&json!({"device_auth_id":login.device,"user_code":login.public["code"]}))
            .send()
            .await
    } else {
        request
            .form(&[
                ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
                ("client_id", login.client_id.as_str()),
                ("device_code", login.device.as_str()),
            ])
            .send()
            .await
    }
    .map_err(http_error)?;
    let status = response.status();
    if login.provider == "openai-codex" && matches!(status.as_u16(), 403 | 404) {
        return Ok(None);
    }
    let data: Value = limited_json(response).await?;
    if !status.is_success() {
        return match string(&data, "error") {
            "authorization_pending" => Ok(None),
            "slow_down" => Err(Error::new(4212, "authorization polling slowed")),
            _ => Err(Error::new(
                4211,
                format!("provider sign-in polling failed (HTTP {})", status.as_u16()),
            )),
        };
    }
    let tokens = if login.provider == "openai-codex" {
        let code = string(&data, "authorization_code");
        let verifier = string(&data, "code_verifier");
        if code.is_empty() || verifier.is_empty() {
            return Err(Error::new(
                4211,
                "provider authorization response was incomplete",
            ));
        }
        response_json(
            client()?
                .post(format!("{}/oauth/token", login.issuer))
                .form(&[
                    ("grant_type", "authorization_code"),
                    ("code", code),
                    (
                        "redirect_uri",
                        format!("{}/deviceauth/callback", login.issuer).as_str(),
                    ),
                    ("client_id", login.client_id.as_str()),
                    ("code_verifier", verifier),
                ])
                .send()
                .await
                .map_err(http_error)?,
        )
        .await?
    } else {
        data
    };
    if string(&tokens, "access_token").is_empty() {
        return Err(Error::new(4211, "provider did not return an access token"));
    }
    if login.provider == "nous" {
        validate_nous(&tokens)?;
    }
    Ok(Some(tokens))
}
fn save_tokens(home: &Path, login: &Login, tokens: &Value) -> Result<()> {
    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let mut disabled = read_json(&home.join("providers-disabled.json"))?;
    if disabled[format!("__epoch_{}", login.provider)]
        .as_u64()
        .unwrap_or(0)
        != login.epoch
    {
        return Err(Error::new(
            4211,
            "Provider was disconnected during sign-in.",
        ));
    }
    let mut store = read_json(&home.join("auth.json"))?;
    if !store["providers"].is_object() {
        store["providers"] = json!({})
    }
    let mut tokens = tokens.clone();
    let now = common::now();
    tokens["expires_at"] = json!(now + tokens["expires_in"].as_f64().unwrap_or(3600.0));
    let state = if login.provider == "nous" {
        tokens["portal_base_url"] = json!(login.issuer);
        tokens["inference_base_url"] = json!("https://inference-api.nousresearch.com/v1");
        tokens["client_id"] = json!(login.client_id);
        tokens["scope"] = json!("inference:invoke");
        tokens
    } else {
        json!({"tokens":tokens})
    };
    store["providers"][&login.provider] = state;
    write_json(&home.join("auth.json"), &store)?;
    disabled[&login.provider] = json!(false);
    write_json(&home.join("providers-disabled.json"), &disabled)?;
    refresh_pi_mirrors(home)?;
    recovery::on_credentials_updated(home, &login.provider);
    Ok(())
}
pub async fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    if !matches!(
        method,
        "hexbot.providers.list"
            | "hexbot.providers.set_key"
            | "hexbot.providers.clear_key"
            | "hexbot.providers.login_start"
            | "hexbot.providers.login_poll"
            | "hexbot.providers.login_cancel"
            | "hexbot.providers.server_test"
            | "hexbot.providers.server_save"
            | "hexbot.providers.server_remove"
            | "hexbot.models.list"
            | "model.options"
            | "model.save_key"
            | "model.disconnect"
    ) {
        return None;
    }
    Some(
        async {
            common::user(home, caller)?;
            match method {
                "hexbot.providers.list" => list_providers(home),
                "hexbot.providers.set_key" => set_key(
                    home,
                    common::required(p, "provider")?,
                    common::required(p, "key")?,
                ),
                "hexbot.providers.clear_key" => {
                    let provider = common::required(p, "provider")?;
                    let result = clear_key(home, provider)?;
                    crate::settings::forget_provider(home, caller, provider)?;
                    Ok(result)
                }
                "hexbot.providers.login_start" => {
                    login_start(home, caller, common::required(p, "provider")?).await
                }
                "hexbot.providers.login_poll" | "hexbot.providers.login_cancel" => {
                    login_poll(
                        home,
                        caller,
                        common::required(p, "login_id")?,
                        method.ends_with("cancel"),
                    )
                    .await
                }
                "hexbot.providers.server_test" => servers::test(home, p).await,
                "hexbot.providers.server_save" => servers::save(home, p).await,
                "hexbot.providers.server_remove" => servers::remove(home, caller, p),
                "hexbot.models.list" => list_models(home, p).await,
                "model.options" => model_options(home, p).await,
                "model.save_key" => {
                    let slug = canonical_provider(common::required(p, "slug")?);
                    set_key(home, &slug, common::required(p, "api_key")?)?;
                    let options = model_options(home, &json!({})).await?;
                    Ok(json!({
                        "provider": options["providers"]
                            .as_array()
                            .unwrap()
                            .iter()
                            .find(|row| row["slug"] == slug)
                    }))
                }
                "model.disconnect" => {
                    let slug = canonical_provider(common::required(p, "slug")?);
                    clear_key(home, &slug)?;
                    crate::settings::forget_provider(home, caller, &slug)?;
                    Ok(json!({"slug":slug,"name":profile(&slug)?["display_name"],"disconnected":true}))
                }
                _ => unreachable!(),
            }
        }
        .await,
    )
}

fn expires_at(tokens: &Value) -> f64 {
    tokens["expiry_date"]
        .as_f64()
        .map(|v| v / 1000.0)
        .or_else(|| tokens["expires_at"].as_f64())
        .or_else(|| {
            tokens["expires_at"]
                .as_str()
                .and_then(|v| chrono::DateTime::parse_from_rfc3339(v).ok())
                .map(|v| v.timestamp() as f64)
        })
        .or_else(|| jwt_claims(string(tokens, "access_token")).and_then(|v| v["exp"].as_f64()))
        .unwrap_or(0.0)
}
fn validate_nous(tokens: &Value) -> Result<()> {
    let claims = jwt_claims(string(tokens, "access_token")).ok_or_else(|| {
        Error::new(
            4211,
            "Nous Portal did not return an inference JWT. Sign in again.",
        )
    })?;
    let scopes = format!(
        "{} {} {}",
        string(tokens, "scope"),
        string(&claims, "scope"),
        string(&claims, "scp")
    );
    let array_scope = claims["scp"]
        .as_array()
        .is_some_and(|a| a.iter().any(|v| v == "inference:invoke"));
    if !array_scope
        && !scopes
            .split(|c: char| c.is_whitespace() || c == ',')
            .any(|s| s == "inference:invoke")
    {
        return Err(Error::new(
            4211,
            "Nous Portal grant has no inference:invoke scope. Sign in again.",
        ));
    }
    if expires_at(tokens) <= common::now() + 30.0 {
        return Err(Error::new(
            4211,
            "Nous Portal inference token has expired. Sign in again.",
        ));
    }
    Ok(())
}
fn import_qwen(home: &Path) -> Result<Value> {
    import_qwen_with_config(&common::read_config(home)?)
}
fn import_qwen_with_config(cfg: &Value) -> Result<Value> {
    let path = if let Some(path) = cfg["provider_auth"]["qwen-oauth"]["auth_file"].as_str() {
        PathBuf::from(path)
    } else {
        let Some(user_home) = std::env::var_os("HOME") else {
            return Ok(Value::Null);
        };
        PathBuf::from(user_home).join(".qwen/oauth_creds.json")
    };
    if path.exists() {
        read_json(&path)
    } else {
        Ok(Value::Null)
    }
}
/// Resolve OAuth at the HTTP boundary, including long-running sessions. Returned headers
/// belong only on the private Pi bridge and must never be published as client events.
fn grant_refresh_lock(path: PathBuf) -> std::sync::Arc<tokio::sync::Mutex<()>> {
    use std::sync::{Arc, Mutex, OnceLock, Weak};
    type Locks = std::collections::HashMap<PathBuf, Weak<tokio::sync::Mutex<()>>>;
    static LOCKS: OnceLock<Mutex<Locks>> = OnceLock::new();
    let mut locks = LOCKS
        .get_or_init(Default::default)
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    locks.retain(|_, lock| lock.strong_count() > 0);
    if let Some(lock) = locks.get(&path).and_then(Weak::upgrade) {
        return lock;
    }
    let lock = Arc::new(tokio::sync::Mutex::new(()));
    locks.insert(path, Arc::downgrade(&lock));
    lock
}
pub async fn request_auth(home: &Path, bot: &str, provider: &str) -> Result<Value> {
    common::identifier(bot)?;
    credential_headers(home, &home.join("profiles").join(bot), provider).await
}
/// Request headers for a provider, from the bot's own credentials or the daemon's.
async fn credential_headers(home: &Path, profile_home: &Path, provider: &str) -> Result<Value> {
    let slug = canonical_provider(provider);
    if !matches!(
        slug.as_str(),
        "nous" | "qwen-oauth" | "minimax-oauth" | "xai-oauth" | "openai-codex" | "anthropic"
    ) {
        return Ok(json!({"headers":{}}));
    }

    let disabled = read_json(&home.join("providers-disabled.json"))?;
    if disabled[&slug] == true {
        return Err(Error::new(
            4211,
            format!("{slug} is disconnected. Sign in again."),
        ));
    }
    let epoch = disabled[format!("__epoch_{slug}")].as_u64().unwrap_or(0);
    let p = profile(&slug)?;
    let root_cfg = common::read_config(home)?;
    let profile_cfg = common::read_config(profile_home)?;
    let inline = [&profile_cfg, &root_cfg].into_iter().find_map(|cfg| {
        if canonical_provider(string(&cfg["model"], "provider")) == slug {
            cfg["model"]["api_key"]
                .as_str()
                .filter(|k| !k.is_empty())
                .map(str::to_owned)
        } else {
            None
        }
    });
    if let Some(key) = inline.or(key(profile_home, p)?).or(key(home, p)?) {
        return Ok(if slug == "anthropic" {
            json!({"headers":{"x-api-key":key,"authorization":null}})
        } else {
            json!({"headers":{"authorization":format!("Bearer {key}")}})
        });
    }
    let profile_state = oauth(profile_home, &slug)?;
    let credential_home = if !string(&profile_state, "access_token").is_empty()
        || profile_state["tokens"].is_object()
    {
        profile_home
    } else {
        home
    };
    let mut state = oauth(credential_home, &slug)?;
    if slug == "qwen-oauth" && string(&state, "access_token").is_empty() {
        state = import_qwen(home)?;
    }
    let mut tokens = if state["tokens"].is_object() {
        state["tokens"].clone()
    } else {
        state.clone()
    };
    if !tokens.is_object() {
        return Err(Error::new(
            4211,
            format!("No {slug} credentials are available. Sign in again."),
        ));
    }
    let shared_path = daemon_oauth(&slug).then(|| shared_grant_path(home, &slug, &tokens));
    if let Some(path) = &shared_path {
        let shared = read_json(path)?;
        if shared["access_token"].is_string() {
            tokens = shared;
        }
    }
    let refresh_lock = grant_refresh_lock(
        shared_path
            .clone()
            .unwrap_or_else(|| credential_home.join(format!("{slug}.grant"))),
    );
    let _refresh = if expires_at(&tokens) <= common::now() + 120.0
        || slug == "nous" && validate_nous(&tokens).is_err()
    {
        let guard = refresh_lock.lock().await;
        // Re-read after waiting so a rotated grant is refreshed only once.
        if let Some(path) = &shared_path {
            let shared = read_json(path)?;
            if shared["access_token"].is_string() {
                tokens = shared;
            }
        } else {
            let latest = oauth(credential_home, &slug)?;
            if latest.is_object() {
                state = latest;
                tokens = if state["tokens"].is_object() {
                    state["tokens"].clone()
                } else {
                    state.clone()
                };
            }
        }
        Some(guard)
    } else {
        None
    };
    let should_refresh = expires_at(&tokens) <= common::now() + 120.0
        || (slug == "nous" && validate_nous(&tokens).is_err());
    if should_refresh {
        let refresh = string(&tokens, "refresh_token");
        if refresh.is_empty() {
            return Err(Error::new(
                4211,
                format!("{slug} has expired and has no refresh token. Sign in again."),
            ));
        }
        let (default, path, default_client) = match slug.as_str() {
            "openai-codex" => (
                "https://auth.openai.com",
                "/oauth/token",
                "app_EMoamEEZ73f0CkXaXp7hrann",
            ),
            "anthropic" => (
                "https://platform.claude.com",
                "/v1/oauth/token",
                "9d1c250a-e61b-44d9-88ed-5944d1962f5e",
            ),
            "nous" => (
                "https://portal.nousresearch.com",
                "/api/oauth/token",
                "hermes-cli",
            ),
            "xai-oauth" => (
                "https://auth.x.ai",
                "/oauth2/token",
                "b1a00492-073a-47ea-816f-4c329264a828",
            ),
            "qwen-oauth" => (
                "https://chat.qwen.ai",
                "/api/v1/oauth2/token",
                "f0304373b74a44d2b584a3fb70ca9e56",
            ),
            _ => (
                "https://api.minimax.io",
                "/oauth/token",
                "78257093-7e40-4613-99e0-527b14b39113",
            ),
        };
        let stored = string(&state, "portal_base_url");
        let stored_allowed = url::Url::parse(stored)
            .ok()
            .is_some_and(|url| match slug.as_str() {
                "nous" => matches!(
                    url.host_str(),
                    Some("portal.nousresearch.com" | "localhost" | "127.0.0.1")
                ),
                "minimax-oauth" => {
                    matches!(url.host_str(), Some("api.minimax.io" | "api.minimaxi.com"))
                }
                _ => false,
            });
        let default = if stored_allowed { stored } else { default };
        let issuer = endpoint(home, &slug, default)?;
        let id = state["client_id"]
            .as_str()
            .filter(|s| !s.is_empty())
            .unwrap_or(default_client);
        let request = client()?.post(format!("{issuer}{path}"));
        let request = if slug == "anthropic" {
            request
                .json(&json!({"grant_type":"refresh_token","client_id":id,"refresh_token":refresh}))
        } else {
            request.form(&[
                ("grant_type", "refresh_token"),
                ("client_id", id),
                ("refresh_token", refresh),
            ])
        };
        let response = request.send().await.map_err(http_error)?;
        let response = response_json(response).await?;
        if string(&response, "access_token").is_empty()
            || (slug == "minimax-oauth" && response["status"] != "success")
        {
            return Err(Error::new(
                4211,
                format!("{slug} refresh did not return valid credentials. Sign in again."),
            ));
        }
        let now = common::now();
        let expires = if slug == "minimax-oauth" {
            let raw = response["expired_in"]
                .as_f64()
                .ok_or_else(|| Error::new(4211, "MiniMax refresh response is missing expiry"))?;
            if raw > 100_000_000_000.0 {
                raw / 1000.0
            } else {
                now + raw.max(1.0)
            }
        } else {
            now + response["expires_in"].as_f64().unwrap_or(21600.0).max(1.0)
        };
        tokens["access_token"] = response["access_token"].clone();
        if !string(&response, "refresh_token").is_empty() {
            tokens["refresh_token"] = response["refresh_token"].clone()
        }
        if response["scope"].is_string() {
            tokens["scope"] = response["scope"].clone()
        }
        tokens["expires_at"] = json!(
            chrono::DateTime::from_timestamp(expires as i64, 0)
                .ok_or_else(|| Error::new(4211, "invalid token expiry"))?
                .to_rfc3339()
        );
        if slug == "qwen-oauth" {
            tokens["expiry_date"] = json!((expires * 1000.0) as u64)
        }
    }
    let access = string(&tokens, "access_token");
    if access.is_empty() {
        return Err(Error::new(
            4211,
            format!("{slug} has no access token. Sign in again."),
        ));
    }
    {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        let disabled = read_json(&home.join("providers-disabled.json"))?;
        if disabled[&slug] == true
            || disabled[format!("__epoch_{slug}")].as_u64().unwrap_or(0) != epoch
        {
            return Err(Error::new(
                4211,
                "Provider was disconnected during token refresh.",
            ));
        }
        if let Some(path) = &shared_path {
            if _refresh.is_some() {
                write_json(path, &tokens)?;
            }
        } else if _refresh.is_some() {
            let mut auth = read_json(&credential_home.join("auth.json"))?;
            if !auth["providers"].is_object() {
                auth["providers"] = json!({})
            }
            if state["tokens"].is_object() {
                state["tokens"] = tokens.clone();
                auth["providers"][&slug] = state
            } else {
                auth["providers"][&slug] = tokens.clone()
            }
            write_json(&credential_home.join("auth.json"), &auth)?;
        }
    }
    // Persist rotated refresh tokens before validation, because an upstream rotation is irreversible.
    if slug == "nous" {
        validate_nous(&tokens)?
    }
    Ok(json!({"headers":{"authorization":format!("Bearer {access}"),"x-api-key":null}}))
}

pub fn selection_warning(model: &Value) -> Option<String> {
    let id = string(model, "id");
    let lower = id.trim().to_lowercase();
    let mut warnings = vec![];
    let input = model["cost"]["input"].as_f64();
    let output = model["cost"]["output"].as_f64();
    if input.is_some_and(|v| v > 20.0)
        || output.is_some_and(|v| v > 100.0)
        || lower == "openai/gpt-5.5-pro"
    {
        let cost = |value: Option<f64>| {
            value
                .map(|v| format!("${v:.2}/M"))
                .unwrap_or_else(|| "unknown".to_owned())
        };
        let mut message = format!(
            "{id} exceeds the model cost threshold of $20/M input or $100/M output. Input: {}. Output: {}. Confirm only if you intend to use this model.",
            cost(input),
            cost(output)
        );
        if lower == "openai/gpt-5.5-pro" {
            message.push_str(" Did you mean to select openai/gpt-5.5?");
        }
        warnings.push(message);
    }
    if lower.ends_with("-contributor") || lower.split('-').any(|part| part == "contributor") {
        warnings.push(format!(
            "{id} is a contributor tier that permits training on your prompts and completions. Confirm only if this data use is acceptable. Select the standard model to avoid this tier. Source: https://dev.meta.ai/docs/pricing-rate-limits/"
        ));
    }
    if warnings.is_empty() {
        None
    } else {
        Some(warnings.join("\n\n"))
    }
}

pub async fn xai_credentials(home: &Path, bot: &str) -> Result<Value> {
    xai_credentials_from(home, bot, None).await
}
/// Whether the xAI model provider is turned off. Its key then serves
/// nothing, X search included, until a key is saved again.
pub fn xai_disabled(home: &Path) -> Result<bool> {
    Ok(read_json(&home.join("providers-disabled.json"))?["xai"] == true)
}

/// Where xAI's API answers for a bot, or for the daemon when `bot` is None.
pub fn xai_base_url(home: &Path, bot: Option<&str>) -> Result<String> {
    let root_env = common::env_values(home)?;
    let profile_env = match bot {
        Some(bot) => {
            common::identifier(bot)?;
            common::env_values(&home.join("profiles").join(bot))?
        }
        None => Default::default(),
    };
    Ok(profile_env
        .get("HEXBOT_XAI_BASE_URL")
        .or_else(|| root_env.get("HEXBOT_XAI_BASE_URL"))
        .cloned()
        .or_else(|| std::env::var("HEXBOT_XAI_BASE_URL").ok())
        .or_else(|| profile_env.get("HERMES_XAI_BASE_URL").cloned())
        .or_else(|| profile_env.get("XAI_BASE_URL").cloned())
        .or_else(|| root_env.get("HERMES_XAI_BASE_URL").cloned())
        .or_else(|| root_env.get("XAI_BASE_URL").cloned())
        .or_else(|| std::env::var("HERMES_XAI_BASE_URL").ok())
        .or_else(|| std::env::var("XAI_BASE_URL").ok())
        .unwrap_or_else(|| "https://api.x.ai/v1".to_owned())
        .trim_end_matches('/')
        .to_owned())
}

/// xAI credentials for `bot`: `source` "xai" takes the API key only,
/// "xai-oauth" the subscription sign-in only, and `None` the key first.
pub async fn xai_credentials_from(home: &Path, bot: &str, source: Option<&str>) -> Result<Value> {
    common::identifier(bot)?;
    let profile_home = home.join("profiles").join(bot);
    let base = xai_base_url(home, Some(bot))?;
    if source != Some("xai-oauth")
        && !xai_disabled(home)?
        && let Some(api_key) = key(&profile_home, profile("xai")?)?.or(key(home, profile("xai")?)?)
    {
        return Ok(json!({"api_key":api_key,"base_url":base,"provider":"xai"}));
    }
    if source == Some("xai") {
        return Err(Error::new(4211, "Save an xAI API key to use this tool"));
    }
    let headers = request_auth(home, bot, "xai-oauth").await?;
    let token = string(&headers["headers"], "authorization")
        .strip_prefix("Bearer ")
        .ok_or_else(|| Error::new(4211, "xAI credentials are unavailable"))?;
    Ok(json!({"api_key":token,"base_url":base,"provider":"xai-oauth"}))
}

/// Apply Hermes provider wire rules to the outgoing copy. Stored conversation messages
/// and the system-prompt/tool prefix remain unchanged.
/// The bot's servers from Settings, by every name Pi may give them. The
/// extension sends their requests through the daemon, which adds the key
/// for the address the key was saved for, and adapts Ollama's requests.
pub fn server_ids(home: &Path, bot: &str) -> Result<Vec<String>> {
    common::identifier(bot)?;
    let mut cfg = common::read_config(home)?;
    let profile_cfg = common::read_config(&home.join("profiles").join(bot))?;
    for key in ["providers", "custom_providers"] {
        if profile_cfg.get(key).is_some() {
            cfg[key] = profile_cfg[key].clone();
        }
    }
    Ok(custom_profiles(&cfg)
        .iter()
        .filter(|p| p["saved"] == true)
        .flat_map(|p| {
            let name = string(p, "name");
            [name.to_owned(), format!("custom:{name}")]
        })
        .collect())
}
/// Headers for a request to one of the bot's servers from Settings at
/// `base_url`, or None when `provider` is not one.
pub fn server_auth(
    home: &Path,
    bot: &str,
    provider: &str,
    base_url: Option<&str>,
) -> Result<Option<Value>> {
    common::identifier(bot)?;
    servers::headers(home, &home.join("profiles").join(bot), provider, base_url)
}
/// Reasoning on a local or self-hosted OpenAI-compatible server, from the
/// bot's own level: `none` turns it off, and Ollama also needs `think: false`.
/// Ollama takes low, medium and high only. Another server keeps the level Pi
/// chose from the levels it reported; with none known it gets the bot's level
/// as it is, since llama.cpp refuses one its chat template lacks.
fn local_reasoning(
    object: &mut serde_json::Map<String, Value>,
    base: &str,
    off: bool,
    level: Option<&str>,
) {
    let ollama = servers::is_ollama(base);
    if off {
        object.insert("reasoning_effort".into(), json!("none"));
        if ollama {
            object.insert("think".into(), json!(false));
        }
        return;
    }
    let Some(level) = level else { return };
    let effort = match level {
        "xhigh" | "max" | "ultra" if ollama => "high",
        "minimal" if ollama => "low",
        _ if object.contains_key("reasoning_effort") => return,
        "ultra" => "max",
        other => other,
    };
    object.insert("reasoning_effort".into(), json!(effort));
}
pub fn adapt_request(home: &Path, bot: &str, session: &str, p: &Value) -> Result<Value> {
    common::identifier(bot)?;
    let provider = canonical_provider(string(p, "provider"));
    let model = string(p, "model").to_lowercase();
    let mut payload = p["payload"].clone();
    if !payload.is_object() {
        return Err(Error::new(
            4200,
            "provider request payload must be an object",
        ));
    }
    let root = common::read_config(home)?;
    let profile_cfg = common::read_config(&home.join("profiles").join(bot))?;
    let base = profile_cfg["model"]["base_url"]
        .as_str()
        .or_else(|| root["model"]["base_url"].as_str())
        .unwrap_or("");
    let effort = p["thinking"]
        .as_str()
        .filter(|s| !s.is_empty())
        .or_else(|| payload["reasoning_effort"].as_str())
        .map(str::to_lowercase);
    let off = effort
        .as_deref()
        .is_some_and(|s| matches!(s, "off" | "none" | "false"));
    let level = effort.as_deref();
    let effort = effort.as_deref().map(|s| match s {
        "xhigh" | "ultra" => "max",
        "minimal" => "low",
        other => other,
    });
    let object = payload.as_object_mut().unwrap();
    match provider.as_str() {
        "qwen-oauth" => {
            object.insert("vl_high_resolution_images".into(), json!(true));
            if let Some(messages) = object.get_mut("messages").and_then(Value::as_array_mut) {
                let mut marked = false;
                for message in messages {
                    if let Some(text) = message["content"].as_str() {
                        message["content"] = json!([{"type":"text","text":text}]);
                    }
                    if let Some(parts) = message["content"].as_array_mut() {
                        for part in parts {
                            if let Some(text) = part.as_str() {
                                *part = json!({"type":"text","text":text});
                            }
                        }
                    }
                    if !marked && message["role"] == "system" {
                        if let Some(last) = message["content"]
                            .as_array_mut()
                            .and_then(|a| a.last_mut())
                            .filter(|v| v.is_object())
                        {
                            last["cache_control"] = json!({"type":"ephemeral"});
                        }
                        marked = true;
                    }
                }
            }
        }
        "nous" | "openrouter" => {
            object.insert("session_id".into(), json!(session));
            if provider == "nous" {
                object.insert(
                    "tags".into(),
                    json!(["product=hexbot", format!("conversation={session}")]),
                );
            }
            let prefs = profile_cfg
                .get("provider_preferences")
                .or_else(|| root.get("provider_preferences"));
            if let Some(prefs) = prefs.filter(|v| v.is_object()) {
                object.insert("provider".into(), prefs.clone());
            }
            if provider == "nous" && off {
                object.remove("reasoning");
                object.remove("reasoning_effort");
            }
        }
        "kimi-coding" | "kimi-coding-cn" => {
            object.remove("temperature");
            object.remove("thinking");
            object.remove("reasoning_effort");
            if off {
                object.insert("thinking".into(), json!({"type":"disabled"}));
            } else if let Some(effort) =
                effort.filter(|e| matches!(*e, "low" | "medium" | "high" | "max"))
            {
                object.insert(
                    "reasoning_effort".into(),
                    json!(if effort == "medium" { "high" } else { effort }),
                );
            } else {
                object.insert("thinking".into(), json!({"type":"enabled"}));
            }
        }
        "deepseek" if model.starts_with("deepseek-v") && !model.starts_with("deepseek-v3") => {
            object.insert(
                "thinking".into(),
                json!({"type":if off{"disabled"}else{"enabled"}}),
            );
            object.remove("reasoning_effort");
            if !off
                && let Some(effort) =
                    effort.filter(|e| matches!(*e, "low" | "medium" | "high" | "max"))
            {
                object.insert("reasoning_effort".into(), json!(effort));
            }
        }
        "zai"
            if (model.starts_with("glm-5")
                || model.starts_with("glm-4.5")
                || model.starts_with("glm-4.6")
                || model.starts_with("glm-4.7"))
                && effort.is_some() =>
        {
            object.insert(
                "thinking".into(),
                json!({"type":if off{"disabled"}else{"enabled"}}),
            );
            object.remove("reasoning_effort");
            if !off
                && (model.contains("5.2")
                    || model.contains("5.3")
                    || model.contains("5-2")
                    || model.contains("5-3")
                    || model.contains("5p2")
                    || model.contains("5p3"))
            {
                let mut effort = effort.unwrap_or("high");
                if model.contains("5.2") && effort != "max" {
                    effort = "high"
                }
                if matches!(effort, "low" | "medium" | "high" | "max") {
                    object.insert("reasoning_effort".into(), json!(effort));
                }
            }
        }
        "minimax" | "minimax-cn" | "minimax-oauth"
            if matches!(model.as_str(), "minimax-m3" | "minimax/minimax-m3")
                && base.trim_end_matches('/') == "https://api.minimax.io/v1" =>
        {
            object.insert("reasoning_split".into(), json!(true));
            object.remove("reasoning_effort");
            if effort.is_some() {
                object.insert(
                    "thinking".into(),
                    json!({"type":if off{"disabled"}else{"adaptive"}}),
                );
            }
        }
        "custom" => {
            if let Some(context) = custom_context_window(&provider, &root, &profile_cfg) {
                object.entry("options").or_insert_with(|| json!({}))["num_ctx"] = json!(context);
            }
            local_reasoning(object, base, off, level);
        }
        _ => {
            // A server from Settings, Providers. Only Ollama gets its own
            // fields; another server keeps the request Pi built, since some
            // reject fields a model does not support. Ollama's OpenAI API
            // ignores `num_ctx`, so the window only sizes the context here.
            let mut cfg = root.clone();
            for key in ["providers", "custom_providers"] {
                if profile_cfg.get(key).is_some() {
                    cfg[key] = profile_cfg[key].clone();
                }
            }
            if let Some(server) = custom_profiles(&cfg).into_iter().find(|p| {
                p["name"] == provider || format!("custom:{}", string(p, "name")) == provider
            }) {
                let base = string(&server, "base_url");
                if servers::is_ollama(base) {
                    local_reasoning(object, base, off, level);
                }
            }
        }
    }
    Ok(payload)
}

/// The xAI API key saved for `bot`, or for the daemon: an `XAI_API_KEY`
/// value or the provider's credential pool. None while xAI is turned off.
pub fn xai_api_key(home: &Path, bot: Option<&str>) -> Result<Option<String>> {
    if let Some(bot) = bot {
        common::identifier(bot)?;
        if let Some(found) = key(&home.join("profiles").join(bot), profile("xai")?)? {
            return Ok(Some(found));
        }
    }
    key(home, profile("xai")?)
}
/// Whether a SuperGrok sign-in is saved for `bot`, or for the daemon.
pub fn xai_signed_in(home: &Path, bot: Option<&str>) -> Result<bool> {
    let profile_home = match bot {
        Some(bot) => {
            common::identifier(bot)?;
            Some(home.join("profiles").join(bot))
        }
        None => None,
    };
    let disabled = read_json(&home.join("providers-disabled.json"))?;
    if disabled["xai-oauth"] == true {
        return Ok(false);
    }
    for path in profile_home.iter().map(PathBuf::as_path).chain([home]) {
        let state = oauth(path, "xai-oauth")?;
        let tokens = if state["tokens"].is_object() {
            &state["tokens"]
        } else {
            &state
        };
        if !string(tokens, "access_token").is_empty() || !string(tokens, "refresh_token").is_empty()
        {
            return Ok(true);
        }
    }
    let Some(profile_home) = profile_home else {
        return Ok(false);
    };
    let pi = read_json(&profile_home.join("pi/auth.json"))?;
    Ok(pi["xai"]["type"] == "oauth" && pi["xai"]["access"].as_str().is_some_and(|s| !s.is_empty()))
}
/// A fresh SuperGrok access token, from `bot`'s own sign-in or the daemon's.
pub async fn xai_subscription_token(home: &Path, bot: Option<&str>) -> Result<String> {
    let profile_home = match bot {
        Some(bot) => {
            common::identifier(bot)?;
            home.join("profiles").join(bot)
        }
        None => home.to_owned(),
    };
    let headers = credential_headers(home, &profile_home, "xai-oauth").await?;
    string(&headers["headers"], "authorization")
        .strip_prefix("Bearer ")
        .map(str::to_owned)
        .ok_or_else(|| Error::new(4211, "Sign in with SuperGrok or X Premium+ to use X search"))
}

#[cfg(test)]
mod migration_tests {
    use super::*;
    #[test]
    fn pickers_list_pinned_pi_models_with_the_levels_they_accept() {
        assert!(
            catalog_models("openai-codex")
                .iter()
                .any(|id| id == "gpt-6.3-astra")
        );
        let none = json!({});
        let levels =
            |provider, id, live: &Value| reasoning_levels(&none, &none, provider, id, live);
        assert_eq!(
            levels("opencode-go", "glm-5.3-flash", &none).unwrap(),
            ["low", "high", "max"]
        );
        // Codex reports its levels; Pi's extra "minimal" alias is not one of them.
        let live =
            json!({"gpt-6.1-sol":["low","medium","high","xhigh","max"],"gpt-7":["low","high"]});
        assert_eq!(
            levels("openai-codex", "gpt-6.1-sol", &live).unwrap(),
            ["low", "medium", "high", "xhigh", "max"]
        );
        assert_eq!(
            levels("openai-codex", "gpt-7", &live).unwrap(),
            ["low", "high"]
        );
        assert_eq!(levels("opencode-go", "unknown-model", &none), None);
    }
    #[test]
    fn fast_mode_is_offered_on_opus_5_5_and_on_chatgpt_models_with_a_fast_tier() {
        let saved = json!({"openai-codex":["gpt-6-astra"]});
        assert!(fast_in(&saved, "anthropic", "claude-opus-5-5"));
        assert!(fast_in(&saved, "claude", "claude-opus-5-5"));
        // Opus 5 needs a waitlist and Opus 4.8 loses it; neither is offered.
        assert!(!fast_in(&saved, "anthropic", "claude-opus-5"));
        assert!(!fast_in(&saved, "anthropic", "claude-opus-4-8"));
        assert!(fast_in(&saved, "openai-codex", "gpt-6-astra"));
        assert!(!fast_in(&saved, "openai-codex", "gpt-6-luna"));
        // The API key route has no Fast tier, and nor does a model through another provider.
        assert!(!fast_in(&saved, "openai-api", "gpt-6-astra"));
        assert!(!fast_in(&saved, "openrouter", "anthropic/claude-opus-5-5"));
        assert!(!fast_in(&json!({}), "openai-codex", "gpt-6-astra"));
    }
    #[test]
    fn reads_credential_pool_and_hexbot_anthropic_login_without_changing_imports() {
        let home = tempfile::tempdir().unwrap();
        let original = json!({
            "credential_pool": {
                "test": [
                    {
                        "auth_type": "api_key",
                        "access_token": "pooled-key",
                        "priority": 0
                    }
                ],
                "anthropic": [
                    {
                        "auth_type": "oauth",
                        "access_token": "sk-ant-oat-pool",
                        "refresh_token": "refresh",
                        "expires_at_ms": 999000
                    }
                ]
            }
        })
        .to_string();
        fs::write(home.path().join("auth.json"), &original).unwrap();
        assert_eq!(
            key(
                home.path(),
                &json!({"name":"test","env_vars":["HEXBOT_W3_TEST_KEY"]})
            )
            .unwrap()
            .as_deref(),
            Some("pooled-key")
        );
        assert_eq!(
            oauth(home.path(), "anthropic").unwrap()["expires_at"],
            999.0
        );
        assert_eq!(
            fs::read_to_string(home.path().join("auth.json")).unwrap(),
            original
        );
        fs::write(home.path().join(".env"), "HEXBOT_W3_TEST_KEY=explicit\n").unwrap();
        assert_eq!(
            key(
                home.path(),
                &json!({"name":"test","env_vars":["HEXBOT_W3_TEST_KEY"]})
            )
            .unwrap()
            .as_deref(),
            Some("explicit")
        );
        fs::write(home.path().join("auth.json"), "{}").unwrap();
        let login = json!({"accessToken":"sk-ant-oat-login","refreshToken":"login-refresh","expiresAt":1234000});
        write_json(&home.path().join(".anthropic_oauth.json"), &login).unwrap();
        assert_eq!(
            oauth(home.path(), "anthropic").unwrap()["access_token"],
            "sk-ant-oat-login"
        );
        assert_eq!(
            read_json(&home.path().join(".anthropic_oauth.json")).unwrap(),
            login
        );
    }
    #[cfg(unix)]
    #[test]
    fn github_cli_fallback_reads_only_a_successful_supported_token() {
        use std::io::Write;
        let home = tempfile::tempdir().unwrap();
        let program = home.path().join("gh");
        for (script, expected) in [
            (
                "#!/bin/sh\n[ \"$1 $2\" = 'auth token' ] || exit 1\nprintf 'ghu_test\\n'",
                Some("ghu_test"),
            ),
            ("#!/bin/sh\nprintf ghp_unsupported", None),
            ("#!/bin/sh\nprintf ghu_test; exit 1", None),
        ] {
            // Write it from a child. Another test's fork inherits this process's
            // descriptors until its exec closes them, even with CLOEXEC; while
            // it holds one open for writing, Linux refuses to exec the script.
            let mut writer = std::process::Command::new("/bin/sh")
                .args(["-c", "cat > \"$1\" && chmod 700 \"$1\"", "sh"])
                .arg(&program)
                .stdin(std::process::Stdio::piped())
                .spawn()
                .unwrap();
            writer
                .stdin
                .take()
                .unwrap()
                .write_all(script.as_bytes())
                .unwrap();
            assert!(writer.wait().unwrap().success());
            assert_eq!(github_cli_token(&program).as_deref(), expected);
        }
    }
    #[tokio::test]
    async fn bots_share_rotating_oauth_tokens_and_never_receive_refresh_tokens() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let issuer = format!("http://{}", listener.local_addr().unwrap());
        let count = Arc::new(AtomicUsize::new(0));
        let calls = count.clone();
        let app = axum::Router::new().route(
            "/oauth/token",
            axum::routing::post(move |body: String| {
                let calls = calls.clone();
                async move {
                    let n = calls.fetch_add(1, Ordering::SeqCst);
                    assert!(
                        body.contains(if n == 0 {
                            "refresh_token=original"
                        } else {
                            "refresh_token=rotated-1"
                        }),
                        "{body}"
                    );
                    axum::Json(json!({"access_token":format!("access-{}", n+1),"refresh_token":format!("rotated-{}",n+1),"expires_in":3600}))
                }
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        common::write_config(
            home.path(),
            &json!({"provider_auth":{"openai-codex":{"issuer":issuer}}}),
        )
        .unwrap();
        let tokens = json!({"access_token":"expired","refresh_token":"original","expires_at":1});
        let original = json!({"providers":{"openai-codex":tokens}}).to_string();
        fs::write(home.path().join("auth.json"), &original).unwrap();
        for bot in ["owl", "fox"] {
            fs::create_dir_all(home.path().join("profiles").join(bot)).unwrap();
            fs::write(
                home.path().join("profiles").join(bot).join("auth.json"),
                &original,
            )
            .unwrap();
        }
        let (a, b) = tokio::join!(
            request_auth(home.path(), "owl", "openai-codex"),
            request_auth(home.path(), "fox", "openai-codex")
        );
        assert_eq!(a.unwrap()["headers"]["authorization"], "Bearer access-1");
        assert_eq!(b.unwrap()["headers"]["authorization"], "Bearer access-1");
        assert_eq!(count.load(Ordering::SeqCst), 1);
        let path = shared_grant_path(home.path(), "openai-codex", &tokens);
        let mut shared = read_json(&path).unwrap();
        assert_eq!(shared["refresh_token"], "rotated-1");
        shared["expires_at"] = json!(0);
        write_json(&path, &shared).unwrap();
        let short_lived = home.path().join("profiles/owl/pi");
        prepare_pi_for_request(home.path(), "owl", &short_lived, Some("codex"))
            .await
            .unwrap();
        assert_eq!(
            read_json(&short_lived.join("auth.json")).unwrap()["openai-codex"]["access"],
            "access-2"
        );
        assert_eq!(
            request_auth(home.path(), "fox", "openai-codex")
                .await
                .unwrap()["headers"]["authorization"],
            "Bearer access-2"
        );
        assert_eq!(count.load(Ordering::SeqCst), 2);
        for bot in ["owl", "fox"] {
            let dir = home.path().join("profiles").join(bot).join("pi");
            prepare_pi_for_bot(home.path(), bot, &dir).unwrap();
            let exported = read_json(&dir.join("auth.json")).unwrap();
            assert_eq!(exported["openai-codex"]["refresh"], "");
            assert_eq!(exported["openai-codex"]["access"], "access-2");
            assert_eq!(
                fs::read_to_string(home.path().join("profiles").join(bot).join("auth.json"))
                    .unwrap(),
                original
            );
        }
        assert_eq!(
            fs::read_to_string(home.path().join("auth.json")).unwrap(),
            original
        );
        server.abort();
    }
    #[test]
    fn custom_fallback_windows_and_compaction_match_request_num_ctx() {
        let root = json!({"model":{"provider":"openai","context_length":8192}});
        assert_eq!(
            custom_context_window("custom", &root, &json!({})),
            Some(8192)
        );
        assert_eq!(custom_context_window("openai-api", &root, &json!({})), None);
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"ollama","default":"local","base_url":"http://127.0.0.1:11434/v1","context_length":8192},
                "fallback_providers":[{"provider":"custom","model":"fallback"}],
                "model_overrides":{"custom":{"fallback":{"context_window":131072}}}}),
        )
        .unwrap();
        let profile = home.path().join("profiles/owl");
        let dir = profile.join("pi");
        // Root inheritance, a profile override, and a non-numeric profile value
        // all follow the outgoing request rules.
        for (model, expected) in [
            (json!({}), 8192),
            (json!({"context_length":16384}), 16384),
            (json!({"context_length":null}), 8192),
        ] {
            common::write_config(&profile, &json!({"model":model})).unwrap();
            prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
            let models = read_json(&dir.join("models.json")).unwrap();
            let fallback = models["providers"]["custom"]["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == "fallback")
                .unwrap();
            let request = adapt_request(
                home.path(),
                "owl",
                "section",
                &json!({"provider":"ollama","model":"fallback","payload":{}}),
            )
            .unwrap();
            assert_eq!(request["options"]["num_ctx"], expected);
            assert_eq!(fallback["contextWindow"], request["options"]["num_ctx"]);
            let settings = read_json(&dir.join("settings.json")).unwrap();
            assert_eq!(
                settings["compaction"]["modelOverrides"]["custom/fallback"],
                json!({"reserveTokens":expected / 4,"keepRecentTokens":expected / 4})
            );
        }
    }

    #[tokio::test]
    async fn the_single_endpoints_key_never_lists_another_providers_models() {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let app = axum::Router::new().route(
            "/v1/models",
            axum::routing::get(|headers: axum::http::HeaderMap| async move {
                let auth = headers
                    .get("authorization")
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("")
                    .to_owned();
                axum::Json(json!({"data": [{"id": auth}]}))
            }),
        );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let home = tempfile::tempdir().unwrap();
        fs::write(home.path().join(".env"), format!("LM_BASE_URL={base}\n")).unwrap();
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"custom","base_url":base,"api_key":"inline-secret","default":"m"}}),
        )
        .unwrap();
        let (other, _) = live_models(home.path(), profile("lmstudio").unwrap())
            .await
            .unwrap();
        assert!(
            !other.iter().any(|id| id.contains("inline-secret")),
            "{other:?}"
        );
        let (own, _) = live_models(home.path(), profile("custom").unwrap())
            .await
            .unwrap();
        assert_eq!(own, ["Bearer inline-secret"]);
        server.abort();
    }

    #[test]
    fn local_servers_get_a_reasoning_level_they_accept() {
        let llama = "http://127.0.0.1:8080/v1";
        let ollama = "http://127.0.0.1:11434/v1";
        for (base, off, level, pi_chose, expected) in [
            // llama.cpp refuses max where the chat template offers xhigh.
            (
                llama,
                false,
                Some("xhigh"),
                None,
                json!({"reasoning_effort":"xhigh"}),
            ),
            (
                llama,
                false,
                Some("minimal"),
                None,
                json!({"reasoning_effort":"minimal"}),
            ),
            // Pi chose from the levels the server reported.
            (
                llama,
                false,
                Some("medium"),
                Some("high"),
                json!({"reasoning_effort":"high"}),
            ),
            (
                llama,
                true,
                Some("off"),
                None,
                json!({"reasoning_effort":"none"}),
            ),
            (llama, false, None, None, json!({})),
            (
                ollama,
                false,
                Some("xhigh"),
                None,
                json!({"reasoning_effort":"high"}),
            ),
            (
                ollama,
                false,
                Some("max"),
                Some("max"),
                json!({"reasoning_effort":"high"}),
            ),
            (
                ollama,
                false,
                Some("minimal"),
                None,
                json!({"reasoning_effort":"low"}),
            ),
            (
                ollama,
                true,
                Some("off"),
                None,
                json!({"reasoning_effort":"none","think":false}),
            ),
        ] {
            let mut payload = json!({});
            if let Some(chosen) = pi_chose {
                payload["reasoning_effort"] = json!(chosen);
            }
            local_reasoning(payload.as_object_mut().unwrap(), base, off, level);
            assert_eq!(payload, expected, "{base} {level:?}");
        }
    }

    #[test]
    fn retained_provider_models_keep_their_compaction_overrides() {
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        common::write_config(
            home.path(),
            &json!({"providers":{"removed":{"base_url":"http://example.test/v1","models":["small"]}},
                "model_overrides":{"removed":{"small":{"context_window":8192}}}}),
        )
        .unwrap();
        let dir = home.path().join("profiles/owl/pi");
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let before = read_json(&dir.join("models.json")).unwrap();
        common::write_config(home.path(), &json!({})).unwrap();
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let models = read_json(&dir.join("models.json")).unwrap();
        let settings = read_json(&dir.join("settings.json")).unwrap();
        for provider in ["removed", "custom:removed"] {
            assert_eq!(models["providers"][provider], before["providers"][provider]);
            assert_eq!(
                models["providers"][provider]["models"][0]["contextWindow"],
                8192
            );
            assert_eq!(
                settings["compaction"]["modelOverrides"][format!("{provider}/small")],
                json!({"reserveTokens":2048,"keepRecentTokens":2048})
            );
        }
    }

    #[test]
    fn a_codex_model_newer_than_pi_gets_codex_sized_room() {
        // A 32k default made Pi compact a 33k-token chat before every request.
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"openai-codex","default":"gpt-99-new"}}),
        )
        .unwrap();
        let dir = home.path().join("profiles/owl/pi");
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let models = read_json(&dir.join("models.json")).unwrap();
        let window = |id: &str| {
            models["providers"]["openai-codex"]["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|model| model["id"] == id)
                .unwrap()["contextWindow"]
                .clone()
        };
        assert_eq!(window("gpt-99-new"), 272000);
        // A model Hexbot lists is never inflated: Spark has only 128k.
        assert_eq!(window("gpt-5.3-codex-spark"), DEFAULT_CONTEXT_WINDOW);
    }

    #[test]
    fn registry_windows_take_precedence_over_catalog_compaction_budgets() {
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        let id = "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
        let key = format!("cloudflare-workers-ai/{id}");
        assert_eq!(
            pi_catalog()["providers"]["cloudflare-workers-ai"]["windows"][id],
            24000
        );
        let dir = home.path().join("profiles/owl/pi");
        for (window, expected) in [
            (131072, None),
            (
                65536,
                Some(json!({"reserveTokens":16384,"keepRecentTokens":16384})),
            ),
            (
                8192,
                Some(json!({"reserveTokens":2048,"keepRecentTokens":2048})),
            ),
            (131072, None),
        ] {
            common::write_config(
                home.path(),
                &json!({"providers":{"cloudflare-workers-ai":{"base_url":"http://example.test/v1","models":[id]}},
                    "model_overrides":{"cloudflare-workers-ai":{id:{"context_window":window}}}}),
            )
            .unwrap();
            prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
            let models = read_json(&dir.join("models.json")).unwrap();
            let model = models["providers"]["cloudflare-workers-ai"]["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|model| model["id"] == id)
                .unwrap();
            assert_eq!(model["contextWindow"], window);
            let settings = read_json(&dir.join("settings.json")).unwrap();
            assert_eq!(settings["compaction"]["reserveTokens"], 16384);
            assert_eq!(settings["compaction"]["keepRecentTokens"], 20000);
            assert_eq!(
                settings["compaction"]["modelOverrides"].get(&key),
                expected.as_ref()
            );
        }
        // The catalog still supplies budgets when the registry does not list the model.
        write_pi_settings(&dir, &json!({})).unwrap();
        let settings = read_json(&dir.join("settings.json")).unwrap();
        assert_eq!(
            settings["compaction"]["modelOverrides"][&key],
            json!({"reserveTokens":6000,"keepRecentTokens":6000})
        );
    }

    #[test]
    fn the_single_endpoint_keeps_a_reasoning_override_over_learned_levels() {
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        write_json(
            &home.path().join(SERVER_FACTS),
            &json!({"custom":{"base_url":"http://box.test/v1",
                "models":{"qwen":{"levels":["off","low","high"]}}}}),
        )
        .unwrap();
        let dir = home.path().join("profiles/owl/pi");
        for (overrides, reasoning) in [
            (json!({}), true),
            (
                json!({"custom":{"qwen":{"supports_reasoning":false}}}),
                false,
            ),
        ] {
            common::write_config(
                home.path(),
                &json!({"model":{"provider":"custom","base_url":"http://box.test/v1","default":"qwen"},
                    "model_overrides":overrides}),
            )
            .unwrap();
            prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
            let models = read_json(&dir.join("models.json")).unwrap();
            let model = models["providers"]["custom"]["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == "qwen")
                .unwrap();
            assert_eq!(model["reasoning"], reasoning);
            assert_eq!(model["thinkingLevelMap"].is_object(), reasoning);
        }
    }

    #[test]
    fn retained_custom_models_use_the_current_configured_window() {
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"openai","context_length":8192},
                "providers":{"custom":{"base_url":"http://example.test/v1","models":["small","wide"]}},
                "model_overrides":{"custom":{"wide":{"context_window":200000}}}}),
        )
        .unwrap();
        let profile = home.path().join("profiles/owl");
        let dir = profile.join("pi");
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        // Removing the endpoint retains both registry aliases; another provider is selected.
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"openai","context_length":16384}}),
        )
        .unwrap();
        for (model, expected) in [
            (json!({}), 16384),
            (json!({"context_length":4096}), 4096),
            (json!({"context_length":null}), 16384),
        ] {
            common::write_config(&profile, &json!({"model":model})).unwrap();
            prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
            let models = read_json(&dir.join("models.json")).unwrap();
            let settings = read_json(&dir.join("settings.json")).unwrap();
            let request = adapt_request(
                home.path(),
                "owl",
                "section",
                &json!({"provider":"custom","model":"small","payload":{}}),
            )
            .unwrap();
            assert_eq!(request["options"]["num_ctx"], expected);
            for provider in ["custom", "custom:custom"] {
                let retained = models["providers"][provider]["models"].as_array().unwrap();
                assert_eq!(retained.len(), 2);
                for model in retained {
                    assert_eq!(model["contextWindow"], expected);
                    let key = format!("{provider}/{}", model["id"].as_str().unwrap());
                    assert_eq!(
                        settings["compaction"]["modelOverrides"][key],
                        json!({"reserveTokens":expected / 4,"keepRecentTokens":expected / 4})
                    );
                }
            }
        }
        // Without a configured window, retained model metadata remains unchanged.
        common::write_config(home.path(), &json!({"model":{"provider":"openai"}})).unwrap();
        let before = read_json(&dir.join("models.json")).unwrap();
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        assert_eq!(read_json(&dir.join("models.json")).unwrap(), before);
    }

    #[test]
    fn compaction_point_matches_pis_strict_threshold() {
        let compaction = json!({
            "reserveTokens": 16384,
            "modelOverrides": {"custom/small": {"reserveTokens": 2048}}
        });
        // Pi's shouldCompact uses tokens > window - reserveTokens.
        for (model, window, expected) in [
            ("small", 8192, 6144),
            ("wide", 200000, 183616),
            ("retained", 20000, 3616),
            ("retained", 8192, -8192),
            ("retained", 16384, 0),
        ] {
            let point = compaction_point(&compaction, "custom", model, window);
            assert_eq!(point, expected);
        }
        assert_eq!(compaction_point(&Value::Null, "x", "y", 8192), -8192);
    }
    #[test]
    fn pi_settings_scale_compaction_to_each_window_and_keep_foreign_keys() {
        assert_eq!(compaction_budget(1_000_000), (16384, 20000));
        assert_eq!(compaction_budget(65536), (16384, 16384));
        assert_eq!(compaction_budget(DEFAULT_CONTEXT_WINDOW), (8192, 8192));
        assert_eq!(compaction_budget(4096), (1024, 1024));
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        let profile = home.path().join("profiles/owl");
        fs::create_dir_all(&profile).unwrap();
        common::write_config(
            &profile,
            &json!({"model":{"provider":"ollama","default":"small","base_url":"http://127.0.0.1:11434/v1"},
                "model_overrides":{"custom":{"small":{"context_window":8192}}},
                "fallback_providers":[{"provider":"custom","model":"unknown"},{"provider":"custom","model":"wide"},{"provider":"custom","model":"zero"}]}),
        )
        .unwrap();
        write_json(
            &home.path().join("models_dev_cache.json"),
            &json!({"custom":{"models":{"wide":{"limit":{"context":200000}},
                "zero":{"limit":{"context":0,"output":0}}}}}),
        )
        .unwrap();
        let dir = profile.join("pi");
        // Pi's own keys and Hexbot's stale compaction values are replaced or kept as a whole.
        write_json(
            &dir.join("settings.json"),
            &json!({"theme":"dark","cacheWarming":"idle","compaction":{"reserveTokens":1,"modelOverrides":{"custom/gone":{}}}}),
        )
        .unwrap();
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let models = read_json(&dir.join("models.json")).unwrap();
        let window = |id: &str| {
            models["providers"]["custom"]["models"]
                .as_array()
                .unwrap()
                .iter()
                .find(|m| m["id"] == id)
                .unwrap()["contextWindow"]
                .clone()
        };
        assert_eq!(window("small"), 8192);
        assert_eq!(window("unknown"), DEFAULT_CONTEXT_WINDOW);
        assert_eq!(window("wide"), 200000);
        // Pi 1.5 rejects the whole file for a zero limit, so zero means unknown.
        assert_eq!(window("zero"), DEFAULT_CONTEXT_WINDOW);
        let zero = models["providers"]["custom"]["models"].as_array().unwrap();
        assert_eq!(
            zero.iter().find(|m| m["id"] == "zero").unwrap()["maxTokens"],
            8192
        );
        let settings = read_json(&dir.join("settings.json")).unwrap();
        assert_eq!(settings["theme"], "dark");
        assert_eq!(settings["cacheWarming"], "streaming");
        let compaction = &settings["compaction"];
        assert_eq!(compaction["enabled"], true);
        assert_eq!(compaction["reserveTokens"], 16384);
        assert_eq!(compaction["keepRecentTokens"], 20000);
        let overrides = &compaction["modelOverrides"];
        assert_eq!(
            overrides["custom/small"],
            json!({"reserveTokens": 2048, "keepRecentTokens": 2048})
        );
        assert_eq!(
            overrides["custom/unknown"],
            json!({"reserveTokens": 8192, "keepRecentTokens": 8192})
        );
        assert!(overrides.get("custom/wide").is_none());
        assert!(overrides.get("custom/gone").is_none());
        // Models Pi ships natively are not in models.json, but their budgets
        // scale by the pinned catalog's windows. Reka Edge has 16,384 tokens.
        assert_eq!(
            overrides["openrouter/rekaai/reka-edge"],
            json!({"reserveTokens": 4096, "keepRecentTokens": 4096})
        );
        assert!(overrides.get("anthropic/claude-opus-5").is_none());
        assert!(
            models["providers"]["openrouter"]["models"]
                .as_array()
                .is_none_or(|models| models.iter().all(|m| m["id"] != "rekaai/reka-edge"))
        );
        // Catalog models of every provider with an endpoint are listed without a
        // window while the models.dev cache is empty, so they scale too.
        assert_eq!(
            overrides["nous/anthropic/claude-opus-5"]["reserveTokens"],
            8192
        );
        // An unchanged compaction key leaves the file alone, so a running Pi and
        // the file keep agreeing; the pretty-printed bytes written by hand stay.
        let path = dir.join("settings.json");
        let bytes = serde_json::to_vec(&settings).unwrap();
        fs::write(&path, &bytes).unwrap();
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        assert_eq!(fs::read(&path).unwrap(), bytes);
        // A file from before Hexbot pinned cache warming gets it, compaction untouched.
        let mut older = settings.clone();
        older.as_object_mut().unwrap().remove("cacheWarming");
        write_json(&path, &older).unwrap();
        prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        assert_eq!(read_json(&path).unwrap(), settings);
        // The meter's compaction point comes from the same key: a listed model
        // uses its override, a native small model its scaled one, a wide model
        // the global reserve, even if that reserve exceeds the window.
        let compaction = compaction_settings(&dir);
        assert_eq!(compaction_point(&compaction, "custom", "small", 8192), 6144);
        assert_eq!(
            compaction_point(&compaction, "custom", "wide", 200000),
            183616
        );
        assert_eq!(
            compaction_point(&compaction, "openrouter", "rekaai/reka-edge", 16384),
            12288
        );
        assert_eq!(
            compaction_point(&compaction, "anthropic", "claude-opus-5", 200000),
            183616
        );
        assert_eq!(
            compaction_point(&compaction, "custom", "small", 1000),
            -1048
        );
        assert_eq!(
            compaction_point(&compaction, "anthropic", "claude-opus-5", 20000),
            3616
        );
        let missing = compaction_settings(&home.path().join("missing"));
        assert!(missing.is_null());
        assert_eq!(compaction_point(&missing, "x", "y", 100000), 83616);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn prepare_pi_skips_unchanged_writes_and_respects_xai_api_vs_oauth() {
        use std::os::unix::fs::MetadataExt;
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        let profile = home.path().join("profiles/owl");
        let dir = profile.join("pi");
        fs::write(home.path().join(".env"), "OPENAI_API_KEY='sk-test'\n").unwrap();
        common::write_config(
            home.path(),
            &json!({"model":{"provider":"openai-api","default":"gpt-5.6"}}),
        )
        .unwrap();
        prepare_pi_for_request(home.path(), "owl", &dir, Some("openai-api"))
            .await
            .unwrap();
        let auth_ino = fs::metadata(dir.join("auth.json")).unwrap().ino();
        let models_ino = fs::metadata(dir.join("models.json")).unwrap().ino();
        prepare_pi_for_request(home.path(), "owl", &dir, Some("openai-api"))
            .await
            .unwrap();
        assert_eq!(fs::metadata(dir.join("auth.json")).unwrap().ino(), auth_ino);
        assert_eq!(
            fs::metadata(dir.join("models.json")).unwrap().ino(),
            models_ino
        );
        // With an xai-oauth grant and no xAI API key, `"xai"` resolves to `"xai-oauth"`.
        fs::write(
            home.path().join("auth.json"),
            json!({"providers":{"xai-oauth":{"access_token":"tok","refresh_token":"ref","expires_at":common::now()+3600.0}}}).to_string(),
        )
        .unwrap();
        assert_eq!(
            daemon_oauth_slug(home.path(), &profile, &dir, "xai")
                .unwrap()
                .as_deref(),
            Some("xai-oauth")
        );
        // An enabled xAI API key overrides xai-oauth when neither is selected.
        fs::write(
            home.path().join(".env"),
            "OPENAI_API_KEY='sk-test'\nXAI_API_KEY='xai-key'\n",
        )
        .unwrap();
        assert_eq!(
            daemon_oauth_slug(home.path(), &profile, &dir, "xai").unwrap(),
            None
        );
        assert_eq!(
            daemon_oauth_slug(home.path(), &profile, &dir, "xai-oauth").unwrap(),
            None
        );
        // When `xai-oauth` is explicitly selected, its grant takes precedence over `XAI_API_KEY`.
        common::write_config(
            &profile,
            &json!({"model":{"provider":"xai-oauth","default":"grok-4.6"}}),
        )
        .unwrap();
        assert_eq!(
            daemon_oauth_slug(home.path(), &profile, &dir, "xai-oauth")
                .unwrap()
                .as_deref(),
            Some("xai-oauth")
        );
    }
}
