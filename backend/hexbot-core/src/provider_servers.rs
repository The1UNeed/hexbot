//! OpenAI-compatible servers the user adds in Settings, Providers: Ollama,
//! LM Studio, vLLM, llama.cpp or any other server with an OpenAI-style API.
//!
//! A server is one `custom_providers` entry in the daemon's `config.yaml`,
//! which `custom_profiles` already gives to every bot. Its key stays in the
//! daemon's `.env` under a name of its own, never in the config, and a saved
//! key is only ever sent to the address it was saved for. A server that made
//! its own certificate is trusted by that certificate's fingerprint, for that
//! address alone.
use super::{
    CERTIFICATE_REFUSED, NATIVE, SERVER_FACTS, canonical_provider, credentials_lock, custom_key,
    custom_profiles, edit_env, env_paths, pi_catalog, profiles, provider_json, read_json, recovery,
    refresh_pi_mirrors, server_client, string, write_json,
};
use crate::{Error, Result, common};
use serde_json::{Value, json};
use std::path::Path;

/// Longest name a server may have, in characters.
const NAME_LIMIT: usize = 40;
/// Context windows a server may claim, in tokens.
const WINDOW_RANGE: std::ops::RangeInclusive<u64> = 1024..=10_000_000;

/// The server's address without a trailing slash, or why it is not one.
fn normalize(raw: &str) -> Result<String> {
    let raw = raw.trim().trim_end_matches('/');
    let invalid = || {
        Error::new(
            4200,
            "Enter the server's address, such as http://127.0.0.1:11434/v1",
        )
    };
    let url = url::Url::parse(raw).map_err(|_| invalid())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none_or(str::is_empty)
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err(invalid());
    }
    Ok(raw.to_owned())
}

/// Scheme, host and port: a saved key goes to this origin and no other.
fn origin(base: &str) -> Option<String> {
    url::Url::parse(base)
        .ok()
        .map(|url| url.origin().ascii_serialization())
}

/// Ollama answers on 11434 or under an `ollama` host. Only Ollama reads
/// `num_ctx` and `think`; other servers may reject fields they do not know.
pub(super) fn is_ollama(base: &str) -> bool {
    url::Url::parse(base).ok().is_some_and(|u| {
        u.port() == Some(11434)
            || u.host_str().is_some_and(|h| {
                h == "ollama.com"
                    || h.ends_with(".ollama.com")
                    || h.split('.').any(|p| p == "ollama")
            })
    })
}

fn optional_key(p: &Value) -> Result<Option<Option<String>>> {
    match p.get("api_key") {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(key)) if key.trim().is_empty() => Ok(Some(None)),
        Some(Value::String(key)) if !key.chars().any(char::is_control) => {
            Ok(Some(Some(key.trim().to_owned())))
        }
        _ => Err(Error::new(
            4200,
            "API key must be text with no control characters",
        )),
    }
}

/// The saved `custom_providers` entry with this id, by index.
fn find(cfg: &Value, id: &str) -> Option<usize> {
    cfg["custom_providers"]
        .as_array()?
        .iter()
        .position(|entry| string(entry, "name").to_lowercase() == id)
}

/// The key saved for this server, if any: in `.env` under `key_env`, or, for
/// a server written into `config.yaml` by hand, its `api_key`.
fn saved_key(home: &Path, entry: &Value) -> Result<Option<String>> {
    let env = common::env_values(home)?;
    let from_env = |name: &str| env.get(name).cloned().filter(|s| !s.is_empty());
    if let Some(name) = entry["key_env"].as_str().filter(|s| !s.is_empty()) {
        return Ok(from_env(name));
    }
    let literal = string(entry, "api_key");
    Ok(
        match literal.strip_prefix("${").and_then(|s| s.strip_suffix('}')) {
            Some(name) => from_env(name),
            None => Some(literal.to_owned()).filter(|s| !s.is_empty()),
        },
    )
}

/// Models the server lists at `<base>/models`. An address without `/v1`
/// is tried with it too, since Ollama and most servers serve the API there.
async fn probe(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
) -> Result<(String, Vec<String>, Value)> {
    let mut candidates = vec![base.to_owned()];
    if !base.ends_with("/v1") {
        candidates.push(format!("{base}/v1"));
    }
    // A 404 means the wrong path, so any other answer tells the user more.
    let mut best: Option<Error> = None;
    let mut keep = |error: Error| {
        if best
            .as_ref()
            .is_none_or(|b| b.message.contains("HTTP 404") && !error.message.contains("HTTP 404"))
        {
            best = Some(error);
        }
    };
    for candidate in candidates {
        let mut req = client.get(format!("{candidate}/models"));
        if let Some(key) = key {
            req = req.bearer_auth(key);
        }
        match provider_json(req).await {
            Ok(data) => {
                let mut models = data["data"]
                    .as_array()
                    .or_else(|| data["models"].as_array())
                    .into_iter()
                    .flatten()
                    .filter_map(|m| m["id"].as_str().or_else(|| m["name"].as_str()))
                    .map(str::to_owned)
                    .filter(|id| !id.is_empty() && !id.chars().any(char::is_control))
                    .collect::<Vec<_>>();
                models.sort();
                models.dedup();
                if models.is_empty() {
                    keep(Error::new(
                        4211,
                        "The server answered but lists no models. Load a model on it, then try again.",
                    ));
                    continue;
                }
                return Ok((candidate, models, data));
            }
            // The same certificate answers every path.
            Err(error) if error.message == CERTIFICATE_REFUSED => return Err(error),
            Err(error) => keep(error),
        }
    }
    let error = best.expect("at least one address was tried");
    let message = if error.message.contains("lists no models") {
        error.message
    } else if ["HTTP 401", "HTTP 403"]
        .iter()
        .any(|s| error.message.contains(s))
    {
        "The server refused the API key. Check the key, or leave it empty if the server needs none."
            .to_owned()
    } else {
        format!(
            "Could not list the server's models ({}). Check the address and that the server is running.",
            error.message
        )
    };
    Err(Error::new(error.code, message))
}

/// What to tell the user about a certificate Hexbot stopped at. `data` holds
/// the fingerprint the server showed, so an app can offer to trust it.
async fn certificate_error(base: &str, trusted: bool) -> Error {
    let Some(fingerprint) = crate::http::read_certificate(base).await else {
        return Error::new(
            4211,
            "Hexbot could not read the server's certificate, so it sent the server nothing. A version 1 certificate does not work: give the server a version 3 one.",
        );
    };
    let message = if trusted {
        "The server's certificate is not the one you trusted, so Hexbot sent it nothing. It may have been renewed. Check with whoever runs the server before you trust the new one."
    } else {
        "Hexbot does not recognize the server's certificate, so it sent the server nothing. Servers on your own network often make their own certificate."
    };
    Error::new(4211, message).with_data(json!({"certificate": fingerprint}))
}

/// The models a server lists, as `probe` finds them, over the certificate it
/// is trusted by, if any.
async fn reach(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
    certificate: Option<&str>,
) -> Result<(String, Vec<String>, Value)> {
    match probe(client, base, key).await {
        Err(error) if error.message == CERTIFICATE_REFUSED => {
            Err(certificate_error(base, certificate.is_some()).await)
        }
        result => result,
    }
}

/// How long `learn` may spend asking a server's models for their levels.
const LEARN_BUDGET: std::time::Duration = std::time::Duration::from_secs(30);

/// What a server says about its models, for Pi and the model picker: per
/// model, the inputs it takes (`input`) and the thinking levels it accepts
/// (`levels`), with the address that said it.
#[derive(Default)]
pub(super) struct Facts {
    /// The address that said it; empty to forget the server.
    base: String,
    models: serde_json::Map<String, Value>,
}

/// Read a server's model list for what its models take, and ask llama.cpp
/// which thinking levels each loaded model accepts. Levels already in `known`
/// (what this address said before) are kept rather than asked again.
pub(super) async fn learn(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
    listing: &Value,
    known: &Value,
) -> Facts {
    // Saving and the model picker wait for this, so asking stops in time for
    // them; a model left unasked is asked again when the picker next sees it.
    let deadline = tokio::time::Instant::now() + LEARN_BUDGET;
    let mut facts = Facts {
        base: base.trim_end_matches('/').to_owned(),
        ..Facts::default()
    };
    // llama.cpp lists each model twice: OpenAI style under `data` and Ollama
    // style under `models`, and each half says something different.
    let mut entries: Vec<(String, Vec<&Value>)> = vec![];
    for entry in ["data", "models"]
        .iter()
        .filter_map(|list| listing[*list].as_array())
        .flatten()
    {
        let Some(id) = ["id", "name", "model"]
            .iter()
            .find_map(|field| entry[*field].as_str().filter(|s| !s.is_empty()))
        else {
            continue;
        };
        match entries.iter_mut().find(|(known, _)| known == id) {
            Some((_, list)) => list.push(entry),
            None => entries.push((id.to_owned(), vec![entry])),
        }
    }
    for (id, list) in entries {
        let has = |value: &Value, wanted: &[&str]| {
            value
                .as_array()
                .is_some_and(|items| items.iter().any(|item| wanted.iter().any(|w| item == w)))
        };
        let mut model = json!({});
        if list.iter().any(|e| {
            has(&e["architecture"]["input_modalities"], &["image"])
                || has(&e["capabilities"], &["vision", "multimodal"])
        }) {
            model["input"] = json!(["text", "image"]);
        }
        let llama = list.iter().any(|e| e["owned_by"] == "llamacpp")
            && !list.iter().any(|e| {
                e["status"]["value"]
                    .as_str()
                    .is_some_and(|state| state != "loaded")
            });
        let levels = match &known[&id]["levels"] {
            Value::Array(levels) => Some(Value::Array(levels.clone())),
            _ if llama => thinking_levels(client, base, key, &id, deadline)
                .await
                .map(Value::from),
            _ => None,
        };
        if let Some(levels) = levels {
            model["levels"] = levels;
        }
        if model.as_object().is_some_and(|m| !m.is_empty()) {
            facts.models.insert(id, model);
        }
    }
    facts
}

/// The thinking levels a llama.cpp model accepts. llama.cpp refuses a
/// `reasoning_effort` its chat template does not offer, so each level is
/// asked for once, one token long. None when the server stops answering or
/// `deadline` passes.
async fn thinking_levels(
    client: &reqwest::Client,
    base: &str,
    key: Option<&str>,
    model: &str,
    deadline: tokio::time::Instant,
) -> Option<Vec<String>> {
    let mut levels = vec![];
    for &level in crate::pi::THINKING_LEVELS {
        let mut req = client
            .post(format!("{base}/chat/completions"))
            .json(&json!({
                "model": model,
                "messages": [{"role": "user", "content": "Hi"}],
                "max_tokens": 1,
                "stream": false,
                "reasoning_effort": if level == "off" { "none" } else { level },
            }));
        if let Some(key) = key {
            req = req.bearer_auth(key);
        }
        let status = tokio::time::timeout_at(deadline, req.send())
            .await
            .ok()?
            .ok()?
            .status();
        if status.is_success() {
            levels.push(level.to_owned());
        } else if !matches!(status.as_u16(), 400 | 500) {
            return None;
        }
    }
    (!levels.is_empty()).then_some(levels)
}

/// Keep what `learn` found for the server `slug` as one entry, replacing
/// what was known. The caller holds `credentials_lock`.
pub(super) fn remember(home: &Path, slug: &str, facts: Facts) -> Result<()> {
    let path = home.join(SERVER_FACTS);
    let mut saved = read_json(&path).unwrap_or_else(|_| json!({}));
    if !saved.is_object() {
        saved = json!({});
    }
    let saved_map = saved.as_object_mut().unwrap();
    if facts.base.is_empty() {
        if saved_map.remove(slug).is_none() {
            return Ok(());
        }
    } else {
        saved_map.insert(
            slug.to_owned(),
            json!({"base_url": facts.base, "models": facts.models}),
        );
    }
    write_json(&path, &saved)
}

/// The key to try for a server: the one typed, else the one saved for the
/// same address. The saved address and key are read together under the lock
/// that saving holds, so a concurrent save never pairs a new key with an old
/// address.
fn key_for(home: &Path, p: &Value, base: &str) -> Result<Option<String>> {
    if let Some(typed) = optional_key(p)? {
        return Ok(typed);
    }
    let Some(id) = p["id"].as_str().filter(|s| !s.is_empty()) else {
        return Ok(None);
    };
    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let cfg = common::read_config(home)?;
    let Some(index) = find(&cfg, id) else {
        return Ok(None);
    };
    let entry = &cfg["custom_providers"][index];
    if origin(string(entry, "base_url")) != origin(base) {
        return Ok(None);
    }
    saved_key(home, entry)
}

/// The fingerprint of the certificate `server` is trusted by, only for a
/// request to the origin it was trusted for.
pub(super) fn certificate_at(server: &Value, base: &str) -> Option<String> {
    (origin(string(server, "base_url")) == origin(base))
        .then(|| crate::http::fingerprint(string(server, "certificate")))
        .flatten()
}

/// The certificate to trust for a server: the one the user just chose (empty
/// for none), else the one saved for the same address.
fn certificate_for(home: &Path, p: &Value, base: &str) -> Result<Option<String>> {
    if !base.to_lowercase().starts_with("https:") {
        return Ok(None);
    }
    match p.get("certificate") {
        None | Some(Value::Null) => {
            let cfg = common::read_config(home)?;
            Ok(find(&cfg, string(p, "id"))
                .and_then(|index| certificate_at(&cfg["custom_providers"][index], base)))
        }
        Some(Value::String(chosen)) if chosen.is_empty() => Ok(None),
        Some(chosen) => chosen
            .as_str()
            .and_then(crate::http::fingerprint)
            .map(Some)
            .ok_or_else(|| Error::new(4200, "certificate must be a SHA-256 fingerprint")),
    }
}

/// The saved server `provider` names (its id or `custom:<id>`), read from the
/// daemon's config, or the bot's when it has its own provider settings.
fn server_entry(home: &Path, profile_home: Option<&Path>, provider: &str) -> Result<Option<Value>> {
    let mut cfg = common::read_config(home)?;
    if let Some(profile_home) = profile_home {
        let profile_cfg = common::read_config(profile_home)?;
        for key in ["providers", "custom_providers"] {
            if profile_cfg.get(key).is_some() {
                cfg[key] = profile_cfg[key].clone();
            }
        }
    }
    Ok(custom_profiles(&cfg).into_iter().find(|p| {
        p["saved"] == true
            && (p["name"] == provider || format!("custom:{}", string(p, "name")) == provider)
    }))
}

/// A saved server's key, only for a request to the origin it was saved for.
/// Address and key are read together under the lock that saving holds, so a
/// request never pairs a new key with an old address. Outer None when
/// `provider` is no saved server.
pub(super) fn key_for_address(
    home: &Path,
    profile_home: Option<&Path>,
    provider: &str,
    base_url: Option<&str>,
) -> Result<Option<(Value, Option<String>)>> {
    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let Some(server) = server_entry(home, profile_home, provider)? else {
        return Ok(None);
    };
    let same = base_url
        .and_then(origin)
        .is_some_and(|o| Some(o) == origin(string(&server, "base_url")));
    let key = if same {
        match profile_home {
            Some(profile_home) => custom_key(profile_home, &server)?,
            None => None,
        }
        .or(custom_key(home, &server)?)
    } else {
        None
    };
    Ok(Some((server, key)))
}

/// Headers for a request to a saved server at `base_url`, as Pi sends it:
/// its key, only while the request goes to the origin the key was saved
/// for. A running Pi keeps the address it started with, so a server moved
/// since gets no key and its certificate is not trusted. Pi holds a placeholder key, so with no key to send the
/// header that would carry it is removed (null). None when `provider` is no
/// saved server.
pub(super) fn headers(
    home: &Path,
    profile_home: &Path,
    provider: &str,
    base_url: Option<&str>,
) -> Result<Option<Value>> {
    let Some((server, key)) = key_for_address(home, Some(profile_home), provider, base_url)? else {
        return Ok(None);
    };
    // Pi sends an Anthropic Messages key as x-api-key, any other as a bearer.
    let headers = if string(&server, "api_mode") == "anthropic_messages" {
        json!({"authorization": null, "x-api-key": key})
    } else {
        json!({"authorization": key.map(|key| format!("Bearer {key}"))})
    };
    let mut reply = json!({ "headers": headers });
    if let Some(certificate) = base_url.and_then(|base| certificate_at(&server, base)) {
        reply["certificate"] = json!(certificate);
    }
    Ok(Some(reply))
}

/// Check a server before saving it: its address as it answered, and its models.
pub(super) async fn test(home: &Path, p: &Value) -> Result<Value> {
    let base = normalize(common::required(p, "base_url")?)?;
    let key = key_for(home, p, &base)?;
    let certificate = certificate_for(home, p, &base)?;
    let client = server_client(certificate.as_deref())?;
    let (base, models, _) = reach(&client, &base, key.as_deref(), certificate.as_deref()).await?;
    Ok(json!({"base_url": base, "models": models}))
}

/// A provider id from the name that no built-in provider, alias, or other
/// server answers to, so `canonical_provider` keeps it as it is.
fn new_id(cfg: &Value, name: &str) -> String {
    let mut slug = String::new();
    for c in name.to_lowercase().chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c);
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let mut slug = slug
        .trim_end_matches('-')
        .chars()
        .take(32)
        .collect::<String>();
    slug = slug.trim_end_matches('-').to_owned();
    if slug.is_empty() {
        slug = "server".into();
    }
    let taken = |id: &str| {
        canonical_provider(id) != id
            || profiles().iter().any(|p| {
                p["name"] == id
                    || p["aliases"]
                        .as_array()
                        .is_some_and(|a| a.iter().any(|alias| alias == id))
            })
            || NATIVE.contains(&id)
            || pi_catalog()["providers"].get(id).is_some()
            || custom_profiles(cfg).iter().any(|p| p["name"] == id)
    };
    if !taken(&slug) {
        return slug;
    }
    (2..)
        .map(|n| format!("{slug}-{n}"))
        .find(|id| !taken(id))
        .expect("a free id")
}

fn key_env(id: &str) -> String {
    format!(
        "HEXBOT_SERVER_{}_KEY",
        id.to_uppercase()
            .replace(|c: char| !c.is_ascii_alphanumeric(), "_")
    )
}

/// Add a server, or change one by its `id`. The server must list at least
/// one model, so a bot never lands on an address that cannot answer.
pub(super) async fn save(home: &Path, p: &Value) -> Result<Value> {
    let name = common::required(p, "name")?.trim().to_owned();
    if name.is_empty() || name.chars().count() > NAME_LIMIT || name.chars().any(char::is_control) {
        return Err(Error::new(
            4200,
            format!("Give the server a name of up to {NAME_LIMIT} characters"),
        ));
    }
    let window = match p.get("context_length") {
        None | Some(Value::Null) => None,
        Some(value) => Some(
            value
                .as_u64()
                .filter(|n| WINDOW_RANGE.contains(n))
                .ok_or_else(|| {
                    Error::new(
                        4200,
                        "Context window must be a whole number of tokens from 1,024 to 10,000,000",
                    )
                })?,
        ),
    };
    let base = normalize(common::required(p, "base_url")?)?;
    let id = p["id"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned);
    let cfg = common::read_config(home)?;
    if let Some(id) = &id
        && find(&cfg, id).is_none()
    {
        return Err(Error::new(4404, "That server is no longer saved"));
    }
    if custom_profiles(&cfg).iter().any(|other| {
        Some(string(other, "name")) != id.as_deref()
            && string(other, "display_name").eq_ignore_ascii_case(&name)
    }) {
        return Err(Error::new(
            4200,
            format!("You already have a server named {name}"),
        ));
    }
    let key = key_for(home, p, &base)?;
    // The network call runs before the lock; the write below checks again.
    let certificate = certificate_for(home, p, &base)?;
    let client = server_client(certificate.as_deref())?;
    let (base, models, listing) =
        reach(&client, &base, key.as_deref(), certificate.as_deref()).await?;
    let facts = learn(&client, &base, key.as_deref(), &listing, &json!({})).await;

    let _lock = credentials_lock()
        .lock()
        .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
    let current = common::read_config(home)?;
    let slug = match &id {
        Some(id) => id.clone(),
        None => new_id(&current, &name),
    };
    let env = key_env(&slug);
    if let Some(key) = &key {
        edit_env(&home.join(".env"), &[&env], Some((&env, key)))?;
    }
    common::update_config(home, |cfg| {
        let index = match &id {
            Some(id) => Some(
                find(cfg, id).ok_or_else(|| Error::new(4404, "That server is no longer saved"))?,
            ),
            None => None,
        };
        let mut entry = json!({
            "name": slug,
            "display_name": name,
            "base_url": base,
            "models": models,
        });
        if key.is_some() {
            entry["key_env"] = json!(env);
        }
        if let Some(window) = window {
            entry["context_length"] = json!(window);
        }
        if let Some(certificate) = &certificate {
            entry["certificate"] = json!(certificate);
        }
        if !cfg["custom_providers"].is_array() {
            cfg["custom_providers"] = json!([]);
        }
        let list = cfg["custom_providers"].as_array_mut().unwrap();
        match index {
            Some(index) => {
                // Keep what this form does not edit, such as `api_mode`.
                let old = list[index].as_object().cloned().unwrap_or_default();
                for (k, v) in old {
                    if !matches!(
                        k.as_str(),
                        "name"
                            | "display_name"
                            | "base_url"
                            | "api"
                            | "api_key"
                            | "key_env"
                            | "models"
                            | "model"
                            | "default_model"
                            | "context_length"
                            | "certificate"
                    ) {
                        entry[k] = v;
                    }
                }
                list[index] = entry;
            }
            None => list.push(entry),
        }
        Ok(())
    })?;
    if key.is_none() {
        for dir in env_paths(home)? {
            edit_env(&dir.join(".env"), &[&env], None)?;
        }
    }
    remember(home, &slug, facts)?;
    refresh_pi_mirrors(home)?;
    recovery::on_credentials_updated(home, &slug);
    Ok(json!({"provider": slug, "configured": true, "base_url": base, "models": models}))
}

/// Remove a server and its key. Defaults that chose it go back to none.
pub(super) fn remove(home: &Path, caller: &str, p: &Value) -> Result<Value> {
    let id = common::required(p, "id")?.to_lowercase();
    {
        let _lock = credentials_lock()
            .lock()
            .map_err(|_| Error::new(5200, "credentials lock unavailable"))?;
        common::update_config(home, |cfg| {
            let index =
                find(cfg, &id).ok_or_else(|| Error::new(4404, "That server is no longer saved"))?;
            cfg["custom_providers"]
                .as_array_mut()
                .unwrap()
                .remove(index);
            Ok(())
        })?;
        // Only the key Settings saved for it: a server written by hand may
        // name a key another provider uses.
        let env = key_env(&id);
        for dir in env_paths(home)? {
            edit_env(&dir.join(".env"), &[&env], None)?;
        }
        // The Pi copies only gain providers, so take this one out by hand.
        for dir in env_paths(home)? {
            let agent_dir = dir.join("pi");
            for file in ["auth.json", "models.json"] {
                let path = agent_dir.join(file);
                if !path.is_file() {
                    continue;
                }
                let mut data = read_json(&path)?;
                let list = if file == "auth.json" {
                    data.as_object_mut()
                } else {
                    data["providers"].as_object_mut()
                };
                let Some(list) = list else { continue };
                let removed = [id.clone(), format!("custom:{id}")]
                    .iter()
                    .filter(|name| list.remove(name.as_str()).is_some())
                    .count();
                if removed > 0 {
                    write_json(&path, &data)?;
                }
            }
        }
        remember(home, &id, Facts::default())?;
        refresh_pi_mirrors(home)?;
    }
    // A default may name it either way.
    for provider in [id.clone(), format!("custom:{id}")] {
        crate::settings::forget_provider(home, caller, &provider)?;
    }
    Ok(json!({"provider": id, "configured": false}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn addresses_must_be_plain_http_urls() {
        assert_eq!(
            normalize(" http://127.0.0.1:11434/v1/ ").unwrap(),
            "http://127.0.0.1:11434/v1"
        );
        for bad in [
            "",
            "localhost:11434",
            "ftp://host/v1",
            "http://user:pass@host/v1",
            "http://host/v1?x=1",
            "http://host/v1#models",
        ] {
            assert!(normalize(bad).is_err(), "{bad}");
        }
    }

    #[test]
    fn ids_never_shadow_built_in_providers_or_each_other() {
        let cfg = json!({"custom_providers":[{"name":"my-box","base_url":"http://a/v1"}]});
        assert_eq!(new_id(&cfg, "Studio GPU #2"), "studio-gpu-2");
        // `ollama` is an alias of the built-in custom provider.
        assert_eq!(new_id(&cfg, "Ollama"), "ollama-2");
        assert_eq!(new_id(&cfg, "OpenAI"), "openai-2");
        // Pi's own providers, even those Hexbot does not list.
        assert_eq!(new_id(&cfg, "Together"), "together-2");
        assert_eq!(new_id(&cfg, "My box"), "my-box-2");
        assert_eq!(new_id(&cfg, "🙂"), "server");
        assert_eq!(key_env("studio-gpu-2"), "HEXBOT_SERVER_STUDIO_GPU_2_KEY");
    }

    #[test]
    fn a_saved_key_stays_with_its_address() {
        let home = tempfile::tempdir().unwrap();
        std::fs::write(home.path().join(".env"), "HEXBOT_SERVER_BOX_KEY='secret'\n").unwrap();
        common::update_config(home.path(), |cfg| {
            cfg["custom_providers"] = json!([{"name":"box","base_url":"https://box.example/v1","key_env":"HEXBOT_SERVER_BOX_KEY"}]);
            Ok(())
        })
        .unwrap();
        let p = json!({"id":"box"});
        assert_eq!(
            key_for(home.path(), &p, "https://box.example/v2").unwrap(),
            Some("secret".into())
        );
        assert_eq!(
            key_for(home.path(), &p, "https://other.example/v1").unwrap(),
            None
        );
        assert_eq!(
            key_for(
                home.path(),
                &json!({"id":"box","api_key":"typed"}),
                "https://other.example/v1"
            )
            .unwrap(),
            Some("typed".into())
        );
        assert_eq!(
            key_for(
                home.path(),
                &json!({"id":"box","api_key":""}),
                "https://box.example/v1"
            )
            .unwrap(),
            None
        );
    }

    #[tokio::test]
    async fn a_server_with_its_own_certificate_is_trusted_by_fingerprint() {
        use std::sync::{
            Arc,
            atomic::{AtomicUsize, Ordering},
        };
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        use tokio_rustls::rustls::{self, pki_types::pem::PemObject};
        let pem = include_bytes!("../../pi-runtime/fixtures/own-certificate.crt.txt");
        let key = include_bytes!("../../pi-runtime/fixtures/own-certificate.key.txt");
        let tls = rustls::ServerConfig::builder_with_provider(Arc::new(
            rustls::crypto::ring::default_provider(),
        ))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![rustls::pki_types::CertificateDer::from_pem_slice(pem).unwrap()],
            rustls::pki_types::PrivateKeyDer::from_pem_slice(key).unwrap(),
        )
        .unwrap();
        let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(tls));
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("https://{}/v1", listener.local_addr().unwrap());
        // Requests that got past the handshake, with the key in them.
        let asked = Arc::new(AtomicUsize::new(0));
        let count = asked.clone();
        let server = tokio::spawn(async move {
            loop {
                let (tcp, _) = listener.accept().await.unwrap();
                let Ok(mut stream) = acceptor.accept(tcp).await else {
                    continue;
                };
                let mut request = [0; 4096];
                if stream.read(&mut request).await.unwrap_or(0) == 0 {
                    continue;
                }
                count.fetch_add(1, Ordering::SeqCst);
                let body = r#"{"data":[{"id":"qwen"}]}"#;
                let reply = format!(
                    "HTTP/1.1 200 OK\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
                let _ = stream.write_all(reply.as_bytes()).await;
                let _ = stream.shutdown().await;
            }
        });
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();

        let mut p = json!({"name": "Box", "base_url": base, "api_key": "secret"});
        let error = test(home.path(), &p).await.unwrap_err();
        assert!(error.message.contains("does not recognize"), "{error}");
        let shown = error.data.unwrap()["certificate"].clone();
        let trusted = shown.as_str().unwrap().to_owned();
        p["certificate"] = json!(format!("00{}", &trusted[2..]));
        let error = save(home.path(), &p).await.unwrap_err();
        assert!(error.message.contains("not the one you trusted"), "{error}");
        assert_eq!(error.data.unwrap()["certificate"], shown);
        assert_eq!(asked.load(Ordering::SeqCst), 0);

        p["certificate"] = shown.clone();
        save(home.path(), &p).await.unwrap();
        // Kept for later requests to this address, and for no other.
        let saved = json!({"id": "box", "base_url": base});
        assert_eq!(
            test(home.path(), &saved).await.unwrap()["models"],
            json!(["qwen"])
        );
        let listed = super::super::list_models(home.path(), &json!({"provider": "box"}))
            .await
            .unwrap();
        assert_eq!(listed["error"], Value::Null);
        let sent = |base: &str| {
            headers(
                home.path(),
                &home.path().join("profiles/owl"),
                "box",
                Some(base),
            )
            .unwrap()
            .unwrap()["certificate"]
                .clone()
        };
        assert_eq!(sent(&base), shown);
        assert_eq!(sent("https://127.0.0.1:9/v1"), Value::Null);
        // Forgotten, the server is a stranger again.
        let mut forget = saved.clone();
        forget["certificate"] = json!("");
        assert!(test(home.path(), &forget).await.is_err());
        server.abort();
    }

    #[tokio::test]
    async fn a_saved_server_tells_pi_what_its_models_take() {
        // A llama.cpp server: its chat template offers no medium, minimal or max.
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let base = format!("http://{}/v1", listener.local_addr().unwrap());
        let app = axum::Router::new()
            .route(
                "/v1/models",
                axum::routing::get(|| async {
                    axum::Json(json!({
                        "models": [{"name": "qwen", "capabilities": ["completion", "multimodal"]}],
                        "data": [{"id": "qwen", "owned_by": "llamacpp"}]
                    }))
                }),
            )
            .route(
                "/v1/chat/completions",
                axum::routing::post(|axum::Json(body): axum::Json<Value>| async move {
                    let effort = body["reasoning_effort"].as_str().unwrap_or("");
                    if ["none", "low", "high", "xhigh"].contains(&effort) {
                        (
                            axum::http::StatusCode::OK,
                            axum::Json(json!({"choices": []})),
                        )
                    } else {
                        (
                            axum::http::StatusCode::BAD_REQUEST,
                            axum::Json(json!({"error": {}})),
                        )
                    }
                }),
            );
        let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let home = tempfile::tempdir().unwrap();
        crate::db::migrate(home.path()).unwrap();
        save(home.path(), &json!({"name": "Box", "base_url": base}))
            .await
            .unwrap();
        let picker_levels = |home: std::path::PathBuf| async move {
            let listed = super::super::list_models(&home, &json!({"provider": "box"}))
                .await
                .unwrap();
            listed["all"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| row["id"] == "qwen")
                .map(|row| row["reasoning_levels"].clone())
                .unwrap_or(Value::Null)
        };
        assert_eq!(
            picker_levels(home.path().to_owned()).await,
            json!(["off", "low", "high", "xhigh"])
        );
        server.abort();

        let profile = home.path().join("profiles/owl");
        std::fs::create_dir_all(&profile).unwrap();
        common::write_config(
            &profile,
            &json!({"model": {"provider": "box", "default": "qwen"}}),
        )
        .unwrap();
        // A provider kept from an earlier write lists an input Pi does not know.
        let dir = profile.join("pi");
        std::fs::create_dir_all(&dir).unwrap();
        write_json(
            &dir.join("models.json"),
            &json!({"providers": {"old": {"models": [{"id": "m", "input": ["text", "image", "video", "pdf"]}]}}}),
        )
        .unwrap();
        super::super::prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let models = read_json(&dir.join("models.json")).unwrap();
        let model = &models["providers"]["box"]["models"][0];
        assert_eq!(model["input"], json!(["text", "image"]));
        assert_eq!(model["reasoning"], true);
        assert_eq!(
            model["thinkingLevelMap"],
            json!({"off": "none", "minimal": null, "medium": null, "xhigh": "xhigh", "max": null})
        );
        assert_eq!(
            models["providers"]["old"]["models"][0]["input"],
            json!(["text", "image"])
        );

        // Moved by hand to another address, it answers for itself again.
        common::update_config(home.path(), |cfg| {
            cfg["custom_providers"][0]["base_url"] = json!("http://127.0.0.1:9/v1");
            Ok(())
        })
        .unwrap();
        super::super::prepare_pi_for_bot(home.path(), "owl", &dir).unwrap();
        let models = read_json(&dir.join("models.json")).unwrap();
        let model = &models["providers"]["box"]["models"][0];
        assert_eq!(model["reasoning"], false);
        assert_eq!(model["input"], json!(["text"]));
        assert_eq!(picker_levels(home.path().to_owned()).await, Value::Null);

        // Removing the server forgets what it said.
        remove(home.path(), "owner", &json!({"id": "box"})).unwrap();
        assert!(read_json(&home.path().join(SERVER_FACTS)).unwrap()["box"].is_null());
    }

    #[test]
    fn only_ollama_gets_ollama_fields() {
        assert!(is_ollama("http://127.0.0.1:11434/v1"));
        assert!(is_ollama("https://ollama.lan/v1"));
        assert!(!is_ollama("http://127.0.0.1:8000/v1"));
        assert!(!is_ollama("https://api.together.xyz/v1"));
    }
}
