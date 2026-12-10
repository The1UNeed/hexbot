//! Voice: what the user says into the microphone button becomes text in the
//! composer. It is the user's and no bot's. It is installed from Settings,
//! Plugins, then set up in Settings, Voice, and its keys stay in the daemon's
//! own `.env`.
//!
//! Every app sends the same thing, a 16 kHz mono 16-bit WAV, which each
//! service and model here reads, so nothing is converted. Audio goes only to
//! the provider the user chose. A failure is reported, never retried with
//! another provider: choosing this computer means audio stays off the cloud.
//!
//! Local models run in the runtime the user picks (`voice_local.rs`), in a
//! worker that keeps the model in memory as long as the user chose. Nothing
//! local comes with Hexbot: each runtime and model is pinned and
//! checksum-verified, and downloads only when chosen.
use crate::{Error, Result, common, connectors};
use base64::Engine as _;
use serde_json::{Value, json};
use std::{collections::BTreeMap, path::Path, sync::OnceLock};

#[path = "voice_local.rs"]
mod local;
pub use local::stop;
use local::{Unload, assets, model};

const RATE: usize = 16_000;
/// When apps stop recording, which is 9.6 MB of audio. They never cut what
/// they heard, so the last moments past it are taken too.
const MAX_SECONDS: usize = 300;
const MAX_WAV: usize = (MAX_SECONDS + 10) * RATE * 2 + 4096;
/// The local Whisper drops everything after 30 seconds and still reports
/// success, so long audio is cut before that, at a pause in its last seconds.
const CHUNK: usize = 28 * RATE;
const PAUSE_SEARCH: usize = 10 * RATE;
const FRAME: usize = RATE / 50;
/// The loudest 20 ms below this (about -50 dBFS) is silence. Whisper hears
/// "Thank you." in silence, so silence never reaches a model.
const SILENCE: f64 = 0.003;

fn failed(message: impl Into<String>) -> Error {
    Error::new(5244, message.into())
}

// --- Audio ----------------------------------------------------------------

fn bad_audio() -> Error {
    Error::new(4202, "The recording must be a 16 kHz mono 16-bit WAV file.")
}
/// The samples of a 16 kHz mono 16-bit WAV, the one format apps send.
fn samples(wav: &[u8]) -> Result<Vec<i16>> {
    if wav.len() > MAX_WAV {
        return Err(Error::new(
            4202,
            format!("Recordings can be up to {} minutes.", MAX_SECONDS / 60),
        ));
    }
    if wav.len() < 12 || &wav[..4] != b"RIFF" || &wav[8..12] != b"WAVE" {
        return Err(bad_audio());
    }
    let mut at = 12;
    let mut format = false;
    while let Some(head) = wav.get(at..at + 8) {
        let size = u32::from_le_bytes(head[4..8].try_into().expect("four bytes")) as usize;
        let body = wav
            .get(at + 8..(at + 8).saturating_add(size))
            .ok_or_else(bad_audio)?;
        match &head[..4] {
            b"fmt " => {
                let short = |i: usize| body.get(i..i + 2).map(|b| u16::from_le_bytes([b[0], b[1]]));
                let rate = body
                    .get(4..8)
                    .map(|b| u32::from_le_bytes(b.try_into().expect("four bytes")));
                format = short(0) == Some(1)
                    && short(2) == Some(1)
                    && rate == Some(RATE as u32)
                    && short(14) == Some(16);
            }
            b"data" if format => {
                return Ok(body
                    .chunks_exact(2)
                    .map(|b| i16::from_le_bytes([b[0], b[1]]))
                    .collect());
            }
            _ => {}
        }
        // Chunks are padded to an even length.
        at += 8 + size + size % 2;
    }
    Err(bad_audio())
}
fn wav(samples: &[i16]) -> Vec<u8> {
    let size = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + size as usize);
    out.extend(b"RIFF");
    out.extend((36 + size).to_le_bytes());
    out.extend(b"WAVEfmt ");
    out.extend(16u32.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend(1u16.to_le_bytes());
    out.extend((RATE as u32).to_le_bytes());
    out.extend((RATE as u32 * 2).to_le_bytes());
    out.extend(2u16.to_le_bytes());
    out.extend(16u16.to_le_bytes());
    out.extend(b"data");
    out.extend(size.to_le_bytes());
    for sample in samples {
        out.extend(sample.to_le_bytes());
    }
    out
}
fn loudness(frame: &[i16]) -> f64 {
    let sum: f64 = frame
        .iter()
        .map(|s| (f64::from(*s) / 32768.0).powi(2))
        .sum();
    (sum / frame.len().max(1) as f64).sqrt()
}
fn silent(samples: &[i16]) -> bool {
    samples.chunks(FRAME).all(|frame| loudness(frame) < SILENCE)
}
/// The audio in pieces the local models read whole, each cut at the quietest
/// moment near its end. Every sample is in exactly one piece.
fn pieces(mut rest: &[i16]) -> Vec<&[i16]> {
    let mut out = vec![];
    while rest.len() > CHUNK {
        let from = CHUNK - PAUSE_SEARCH;
        // A tenth of a second at a time: a gap between words, not inside one.
        let window = RATE / 10;
        let quietest = (from..=CHUNK - window)
            .step_by(FRAME)
            .min_by(|a, b| {
                loudness(&rest[*a..*a + window]).total_cmp(&loudness(&rest[*b..*b + window]))
            })
            .unwrap_or(from);
        let (piece, after) = rest.split_at(quietest + window / 2);
        out.push(piece);
        rest = after;
    }
    out.push(rest);
    out
}
/// Joins the pieces' text, with a space except beside Chinese and Japanese,
/// which are written without one.
fn join(texts: &[String]) -> String {
    let unspaced = |c: char| matches!(c, '\u{3000}'..='\u{30ff}' | '\u{3400}'..='\u{9fff}' | '\u{ff00}'..='\u{ffef}');
    let mut out = String::new();
    for text in texts.iter().map(|t| t.trim()).filter(|t| !t.is_empty()) {
        if let (Some(last), Some(first)) = (out.chars().last(), text.chars().next())
            && !unspaced(last)
            && !unspaced(first)
        {
            out.push(' ');
        }
        out.push_str(text);
    }
    out
}

// --- Services -------------------------------------------------------------

struct Service {
    id: &'static str,
    name: &'static str,
    url: &'static str,
    key: &'static str,
    key_header: &'static str,
    key_prefix: &'static str,
    fields: &'static [(&'static str, &'static str)],
    /// The model as people know it.
    model: &'static str,
    /// Where the user makes a key.
    keys_url: &'static str,
}
// The keys are Voice's own. A key shared with a model provider would go when
// Voice's keys are removed, and one saved for another address
// (OPENAI_BASE_URL) would be sent to OpenAI.
const SERVICES: &[Service] = &[
    Service {
        id: "openai",
        name: "OpenAI",
        url: "https://api.openai.com/v1/audio/transcriptions",
        key: "HEXBOT_VOICE_OPENAI_KEY",
        key_header: "authorization",
        key_prefix: "Bearer ",
        fields: &[("model", "gpt-transcribe")],
        model: "GPT Transcribe",
        keys_url: "https://platform.openai.com/api-keys",
    },
    Service {
        id: "groq",
        name: "Groq",
        url: "https://api.groq.com/openai/v1/audio/transcriptions",
        key: "HEXBOT_VOICE_GROQ_KEY",
        key_header: "authorization",
        key_prefix: "Bearer ",
        fields: &[("model", "whisper-large-v3-turbo")],
        model: "Whisper large-v3-turbo",
        keys_url: "https://console.groq.com/keys",
    },
    Service {
        id: "elevenlabs",
        name: "ElevenLabs",
        url: "https://api.elevenlabs.io/v1/speech-to-text",
        key: "HEXBOT_VOICE_ELEVENLABS_KEY",
        key_header: "xi-api-key",
        key_prefix: "",
        // Only words: no "(laughter)" in the message.
        fields: &[("model_id", "scribe_v2"), ("tag_audio_events", "false")],
        model: "Scribe v2",
        keys_url: "https://elevenlabs.io/app/settings/api-keys",
    },
    Service {
        id: "mistral",
        name: "Mistral",
        url: "https://api.mistral.ai/v1/audio/transcriptions",
        key: "HEXBOT_VOICE_MISTRAL_KEY",
        key_header: "authorization",
        key_prefix: "Bearer ",
        fields: &[("model", "voxtral-mini-transcribe-3")],
        model: "Voxtral Mini Transcribe 3",
        keys_url: "https://console.mistral.ai/api-keys",
    },
];
const SERVER_URL: &str = "HEXBOT_VOICE_SERVER_URL";
const SERVER_MODEL: &str = "HEXBOT_VOICE_SERVER_MODEL";
const SERVER_KEY: &str = "HEXBOT_VOICE_SERVER_KEY";

struct Request {
    name: String,
    url: url::Url,
    auth: Option<(&'static str, String)>,
    fields: Vec<(String, String)>,
    /// A Unix socket to send it over instead of the network, as vLLM's.
    socket: Option<std::path::PathBuf>,
}

/// `http://127.0.0.1:11434/v1` as its transcriptions address.
fn server_url(base: &str) -> Result<url::Url> {
    let wrong = || {
        Error::new(
            4202,
            "The server address must start with http:// or https://, like http://127.0.0.1:11434/v1.",
        )
    };
    let url = url::Url::parse(base.trim()).map_err(|_| wrong())?;
    if !matches!(url.scheme(), "http" | "https")
        || url.host_str().is_none()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(wrong());
    }
    let base = url.as_str().trim_end_matches('/');
    let full = if base.ends_with("/audio/transcriptions") {
        base.to_owned()
    } else {
        format!("{base}/audio/transcriptions")
    };
    url::Url::parse(&full).map_err(|_| wrong())
}

/// Voice's saved values, all read at once: an address and its key always come
/// from the same save. Only the daemon's own `.env` counts, so a key that was
/// removed is gone, whatever the daemon's environment holds.
type Saved = BTreeMap<String, String>;
fn saved(home: &Path) -> Result<Saved> {
    let mut values = common::env_values(home)?;
    values.retain(|key, value| key.starts_with("HEXBOT_VOICE_") && !value.is_empty());
    Ok(values)
}
/// One change to them at a time, from what it read to what it saves.
fn settings_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(Default::default)
}

fn request_for(values: &Saved, provider: &str) -> Result<Request> {
    let value = |key: &str| values.get(key).cloned();
    if provider == "server" {
        let (Some(base), Some(model)) = (value(SERVER_URL), value(SERVER_MODEL)) else {
            return Err(Error::new(4209, "Enter your server's address and model."));
        };
        return Ok(Request {
            name: "Your server".into(),
            url: server_url(&base)?,
            auth: value(SERVER_KEY).map(|key| ("authorization", format!("Bearer {key}"))),
            fields: vec![("model".into(), model)],
            socket: None,
        });
    }
    let service = SERVICES
        .iter()
        .find(|service| service.id == provider)
        .ok_or_else(not_chosen)?;
    let key = value(service.key)
        .ok_or_else(|| Error::new(4209, format!("Enter your {} API key.", service.name)))?;
    Ok(Request {
        name: service.name.into(),
        url: url::Url::parse(service.url).expect("static address"),
        auth: Some((service.key_header, format!("{}{key}", service.key_prefix))),
        fields: service
            .fields
            .iter()
            .map(|(k, v)| ((*k).into(), (*v).into()))
            .collect(),
        socket: None,
    })
}

/// A multipart form: the fields, then the recording.
fn form(fields: &[(String, String)], audio: &[u8], boundary: &str) -> Vec<u8> {
    let mut out = Vec::with_capacity(audio.len() + 1024);
    for (name, value) in fields {
        out.extend(
            format!(
                "--{boundary}\r\nContent-Disposition: form-data; name=\"{name}\"\r\n\r\n{value}\r\n"
            )
            .bytes(),
        );
    }
    out.extend(
        format!("--{boundary}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"voice.wav\"\r\nContent-Type: audio/wav\r\n\r\n")
            .bytes(),
    );
    out.extend(audio);
    out.extend(format!("\r\n--{boundary}--\r\n").bytes());
    out
}

async fn send(request: Request, audio: &[i16]) -> Result<String> {
    let name = &request.name;
    let boundary = format!("hexbot-{}", common::id());
    // No redirects: the recording and the key go to this address alone.
    // A server on this computer (Ollama, or vLLM over its socket) is reached
    // directly, so no proxy sees the recording or the key.
    let local = match request.url.host() {
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        Some(url::Host::Domain(name)) => name.eq_ignore_ascii_case("localhost"),
        None => false,
    };
    let client = if let Some(socket) = &request.socket {
        crate::http::socket_client(socket, 120)
    } else if local {
        crate::http::direct_client(120)
    } else {
        crate::http::client(120, 0)
    };
    let mut call = client
        .map_err(|e| failed(e.to_string()))?
        .post(request.url)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={boundary}"),
        )
        .body(form(&request.fields, &wav(audio), &boundary));
    if let Some((header, value)) = request.auth {
        let mut value = reqwest::header::HeaderValue::from_str(&value)
            .map_err(|_| Error::new(4202, "The key has a character that can't be sent."))?;
        value.set_sensitive(true);
        call = call.header(header, value);
    }
    let timed_out = format!("{name} took too long to answer.");
    let unreachable = format!("Could not reach {name}.");
    let interrupted = format!("The connection to {name} was interrupted.");
    let transport = |e| crate::http::error(e, 5244, [&timed_out, &unreachable, &interrupted]);
    let response = call.send().await.map_err(transport)?;
    let status = response.status().as_u16();
    if !response.status().is_success() {
        // Its own words could repeat the key or the recording, so they stay here.
        return Err(failed(match status {
            401 | 403 => format!("{name} refused the key ({status})."),
            402 | 429 => {
                format!("{name} is at its limit ({status}). Check your plan, or try again later.")
            }
            404 => format!("{name} doesn't have this model or address (404)."),
            413 => format!("The recording is too long for {name}."),
            _ => format!("{name} could not transcribe this ({status})."),
        }));
    }
    let unreadable = || failed(format!("{name} gave an answer Hexbot can't read."));
    let answer = crate::http::json(
        response,
        4 * 1024 * 1024,
        transport,
        unreadable(),
        unreadable(),
    )
    .await?;
    Ok(answer["text"]
        .as_str()
        .ok_or_else(unreadable)?
        .trim()
        .to_owned())
}

// --- Settings -------------------------------------------------------------

fn not_chosen() -> Error {
    Error::new(4209, "Set up Voice in Settings first.")
}
fn not_installed() -> Error {
    Error::new(4209, "Install Voice in Settings, Plugins first.")
}
fn not_ready(home: &Path, id: &str, runtime: &str) -> Error {
    let label = model(id).map_or("The model", |model| model.label.as_str());
    let error = local::with_downloads(|map| {
        map.get(home)
            .filter(|d| d.model == id && d.runtime == runtime)
            .map(|d| d.error.clone())
    });
    Error::new(
        4209,
        match error {
            Some(None) => format!("{label} is still downloading."),
            Some(Some(error)) => format!("{label} could not be downloaded. {error}"),
            None => format!("Download {label} in Settings, Voice first."),
        },
    )
}
fn is_model(provider: &str) -> bool {
    model(provider).is_ok()
}
fn known(provider: &str) -> bool {
    is_model(provider) || provider == "server" || SERVICES.iter().any(|s| s.id == provider)
}
fn voice_config(home: &Path) -> Result<Value> {
    Ok(common::read_config(home)?["voice_input"].clone())
}
/// The provider the user chose. A saved key never chooses one.
fn chosen(home: &Path) -> Result<Option<String>> {
    Ok(voice_config(home)?["provider"]
        .as_str()
        .filter(|provider| known(provider))
        .map(str::to_owned))
}
/// The runtime the chosen model runs in. Before runtimes, every local model
/// ran in ONNX Runtime.
fn chosen_runtime(home: &Path) -> Result<String> {
    Ok(voice_config(home)?["runtime"]
        .as_str()
        .filter(|runtime| local::runtime(runtime).is_ok())
        .unwrap_or("onnx")
        .to_owned())
}
/// Voice was installed from Plugins. An install that set Voice up before it
/// was a plugin has it.
fn installed(home: &Path) -> Result<bool> {
    let config = voice_config(home)?;
    Ok(match config["installed"].as_bool() {
        Some(installed) => installed,
        None => chosen(home)?.is_some(),
    })
}
/// Changes Voice's settings. An install from before Voice was a plugin
/// writes down that it has it first, so turning Voice off keeps it.
fn change(home: &Path, apply: impl FnOnce(&mut Value)) -> Result<()> {
    let had = installed(home)?;
    common::update_config(home, |config| {
        if !config["voice_input"].is_object() {
            config["voice_input"] = json!({});
        }
        let voice = &mut config["voice_input"];
        if voice["installed"].is_null() {
            voice["installed"] = json!(had);
        }
        apply(voice);
        Ok(())
    })
}
async fn choose(home: &Path, provider: Option<&str>, runtime: Option<&str>) -> Result<()> {
    change(home, |voice| {
        voice["provider"] = json!(provider);
        if let Some(runtime) = runtime {
            voice["runtime"] = json!(runtime);
        }
    })?;
    local::settle(home).await;
    Ok(())
}
/// The local model in use, as `(runtime, model)`, both from one reading of
/// the settings, so a change between them never pairs one choice's model
/// with another's runtime.
pub(super) fn chosen_model(home: &Path) -> Option<(String, String)> {
    let voice = voice_config(home).ok()?;
    let provider = voice["provider"]
        .as_str()
        .filter(|provider| known(provider) && is_model(provider))?;
    let runtime = voice["runtime"]
        .as_str()
        .filter(|runtime| local::runtime(runtime).is_ok())
        .unwrap_or("onnx");
    Some((runtime.to_owned(), provider.to_owned()))
}
/// Whether `provider` can transcribe now. A model chosen in a runtime this
/// computer can no longer run is not, though its files are here.
fn provider_ready(home: &Path, provider: &str) -> bool {
    if is_model(provider) {
        chosen_runtime(home).is_ok_and(|runtime| {
            local::ready(home, &runtime, provider) && local::runs_here(provider, &runtime).is_ok()
        })
    } else {
        saved(home).is_ok_and(|values| request_for(&values, provider).is_ok())
    }
}

struct Field {
    key: &'static str,
    label: &'static str,
    secret: bool,
    optional: bool,
}
fn fields(provider: &str) -> Vec<Field> {
    let field = |key, label, secret, optional| Field {
        key,
        label,
        secret,
        optional,
    };
    if provider == "server" {
        return vec![
            field(SERVER_URL, "Address", false, false),
            field(SERVER_MODEL, "Model", false, false),
            field(SERVER_KEY, "API key", true, true),
        ];
    }
    SERVICES
        .iter()
        .filter(|service| service.id == provider)
        .map(|service| field(service.key, "API key", true, false))
        .collect()
}
/// A provider as Settings shows it: its fields, with a secret's last four
/// characters at most.
fn provider_row(values: &Saved, id: &str, label: &str, model: Value, url: Value) -> Value {
    let mut shown = vec![];
    for field in fields(id) {
        let value = values.get(field.key);
        let length = value.map_or(0, |v| v.chars().count());
        shown.push(json!({
            "key": field.key,
            "label": field.label,
            "secret": field.secret,
            "optional": field.optional,
            "set": value.is_some(),
            "hint": value.filter(|_| field.secret && length >= 8).map(|v| {
                format!("…{}", v.chars().skip(length - 4).collect::<String>())
            }),
            "value": value.filter(|_| !field.secret),
        }));
    }
    json!({
        "id": id,
        "label": label,
        "model": model,
        "keys_url": url,
        "configured": request_for(values, id).is_ok(),
        "fields": shown,
    })
}

fn status(home: &Path) -> Result<Value> {
    local::migrate(home);
    let provider = chosen(home)?;
    let runtime = chosen_runtime(home)?;
    let ready = provider.as_deref().is_some_and(|p| provider_ready(home, p));
    let runtimes = assets()
        .runtimes
        .iter()
        .map(|rt| {
            let why = local::unavailable(rt);
            json!({
                "id": rt.id,
                "label": rt.label,
                "description": rt.description,
                "available": why.is_none(),
                "reason": why,
                "installed": local::runtime_installed(home, rt),
            })
        })
        .collect::<Vec<_>>();
    let models = assets()
        .models
        .iter()
        .map(|model| {
            let builds = assets()
                .runtimes
                .iter()
                .filter(|rt| model.builds.contains_key(&rt.id))
                .map(|rt| {
                    json!({
                        "runtime": rt.id,
                        "size": model.builds[&rt.id].files.iter().map(|f| f.size).sum::<u64>(),
                        "download": local::to_download(home, &rt.id, &model.id).unwrap_or(0),
                        "installed": local::ready(home, &rt.id, &model.id),
                        "reason": local::model_unavailable(model, rt),
                    })
                })
                .collect::<Vec<_>>();
            // Apps from before runtimes read the ONNX build here.
            let onnx = model.builds.get("onnx");
            json!({
                "id": model.id,
                "label": model.label,
                "description": model.description,
                "size": onnx.map_or(0, |b| b.files.iter().map(|f| f.size).sum::<u64>()),
                "installed": onnx.is_some() && local::ready(home, "onnx", &model.id),
                "builds": builds,
            })
        })
        .collect::<Vec<_>>();
    let download = local::with_downloads(|map| {
        map.get(home).map(|d| {
            json!({
                "model": d.model,
                "runtime": d.runtime,
                "stage": d.stage,
                "percent": (d.received * 100 / d.total.max(1)).min(99),
                "error": d.error,
            })
        })
    });
    let (unload, idle_minutes) = match local::unload(home) {
        Unload::AfterUse => ("after_use", 30),
        Unload::Idle(minutes) => ("idle", minutes),
        Unload::Never => ("never", 30),
    };
    let values = saved(home)?;
    let services = SERVICES
        .iter()
        .map(|s| provider_row(&values, s.id, s.name, json!(s.model), json!(s.keys_url)))
        .collect::<Vec<_>>();
    Ok(json!({
        "installed": installed(home)?,
        "provider": provider,
        "runtime": runtime,
        "ready": ready,
        "local": provider.as_deref().is_some_and(is_model),
        "supported": local::runtime("onnx").is_ok_and(|rt| local::unavailable(rt).is_none()),
        "recommended": local::recommended(),
        "max_seconds": MAX_SECONDS,
        "unload": unload,
        "idle_minutes": idle_minutes,
        "idle_choices": local::IDLE_MINUTES,
        "loaded": local::loaded(home),
        "runtimes": runtimes,
        "models": models,
        "download": download,
        "server": provider_row(&values, "server", "Your server", Value::Null, Value::Null),
        "services": services,
    }))
}

/// One second of sound, which tests a provider for real.
fn tone() -> Vec<i16> {
    (0..RATE)
        .map(|i| ((i as f64 * 440.0 * std::f64::consts::TAU / RATE as f64).sin() * 3000.0) as i16)
        .collect()
}

/// The runtime a request names. Apps from before runtimes name none, and
/// know only ONNX Runtime's builds.
fn runtime_param(p: &Value) -> Result<String> {
    let runtime = p["runtime"].as_str().unwrap_or("onnx");
    local::runtime(runtime)?;
    Ok(runtime.to_owned())
}

/// Puts a provider in use. A server or service transcribes one second of
/// sound first, with the values as typed. Nothing is saved until that works,
/// so a wrong key never replaces a provider that works. A model that is
/// missing downloads, but only takes over from a provider that can't
/// transcribe; otherwise it is downloaded first (`install`), then chosen.
async fn setup(home: &Path, p: &Value) -> Result<()> {
    let provider = common::required(p, "provider")?;
    if !known(provider) {
        return Err(Error::new(
            4202,
            format!("unknown voice provider: {provider}"),
        ));
    }
    let _guard = settings_lock().lock().await;
    if !installed(home)? {
        return Err(not_installed());
    }
    if is_model(provider) {
        let runtime = runtime_param(p)?;
        local::runs_here(provider, &runtime)?;
        if !local::ready(home, &runtime, provider) {
            if chosen(home)?.is_some_and(|now| provider_ready(home, &now)) {
                return Err(not_ready(home, provider, &runtime));
            }
            local::install(home, provider, &runtime)?;
        }
        return choose(home, Some(provider), Some(&runtime)).await;
    }
    let allowed = fields(provider);
    let mut values = BTreeMap::new();
    if !p["values"].is_null() {
        let given = p["values"]
            .as_object()
            .ok_or_else(|| Error::new(4202, "values must be an object"))?;
        for (key, value) in given {
            if !allowed.iter().any(|field| field.key == key) {
                return Err(Error::new(4201, format!("unknown field: {key}")));
            }
            let value = value
                .as_str()
                .ok_or_else(|| Error::new(4202, "values must be strings"))?
                .trim();
            if !value.is_empty() {
                values.insert(key.clone(), value.to_owned());
            }
        }
    }
    let mut tried = saved(home)?;
    let mut clear = vec![];
    // A key belongs to the server it was saved for, never to another one.
    if let (Some(next), Some(before)) = (values.get(SERVER_URL), tried.get(SERVER_URL))
        && !values.contains_key(SERVER_KEY)
        && !server_url(before)
            .is_ok_and(|before| server_url(next).is_ok_and(|next| next.origin() == before.origin()))
    {
        tried.remove(SERVER_KEY);
        clear.push(SERVER_KEY.to_owned());
    }
    tried.extend(values.clone());
    send(request_for(&tried, provider)?, &tone()).await?;
    connectors::write_env(&[home.to_owned()], &values, &clear)?;
    // A model in memory is no longer needed.
    choose(home, Some(provider), None).await
}

/// How long a local model stays in memory after a recording.
async fn configure(home: &Path, p: &Value) -> Result<()> {
    let unload = common::required(p, "unload")?;
    if !matches!(unload, "after_use" | "idle" | "never") {
        return Err(Error::new(4202, "unload must be after_use, idle or never"));
    }
    let minutes = match p["idle_minutes"].as_u64() {
        Some(minutes) if local::IDLE_MINUTES.contains(&minutes) => Some(minutes),
        Some(_) => return Err(Error::new(4202, "idle_minutes must be 5, 15, 30 or 60")),
        None => None,
    };
    let _guard = settings_lock().lock().await;
    // One queued behind Uninstall would leave its choice for a reinstall.
    if !installed(home)? {
        return Err(not_installed());
    }
    change(home, |voice| {
        voice["unload"] = json!(unload);
        if let Some(minutes) = minutes {
            voice["idle_minutes"] = json!(minutes);
        }
    })?;
    // A change takes effect now, not after the next recording.
    local::settle(home).await;
    Ok(())
}

/// Transcribes one second of sound with the provider in use: the local
/// runtime and model run, or the server or service answers.
async fn test(home: &Path) -> Result<Value> {
    let provider = chosen(home)?.ok_or_else(not_chosen)?;
    if is_model(&provider) {
        let runtime = chosen_runtime(home)?;
        local::runs_here(&provider, &runtime)?;
        local::transcribe(home, &runtime, &provider, &[&tone()]).await?;
    } else {
        send(request_for(&saved(home)?, &provider)?, &tone()).await?;
    }
    Ok(json!({"ok": true}))
}

/// Voice's keys and server, from every folder: an earlier build copied them
/// to each bot's.
fn clear_keys(home: &Path) -> Result<()> {
    let keys = SERVICES
        .iter()
        .map(|service| service.key)
        .chain([SERVER_URL, SERVER_MODEL, SERVER_KEY])
        .map(str::to_owned)
        .collect::<Vec<_>>();
    connectors::write_env(&connectors::targets(home)?, &BTreeMap::new(), &keys)
}

/// Turns Voice off: its keys and choice go, its downloads stay.
async fn clear(home: &Path) -> Result<()> {
    let _guard = settings_lock().lock().await;
    clear_keys(home)?;
    local::release(home).await;
    change(home, |voice| voice["provider"] = Value::Null)
}

/// Installs Voice from Plugins: the microphone button and Settings, Voice
/// appear. Nothing downloads until a model is picked.
async fn add(home: &Path) -> Result<()> {
    let _guard = settings_lock().lock().await;
    change(home, |voice| voice["installed"] = json!(true))
}

/// Uninstalls Voice: its keys, its choices, and every runtime and model it
/// downloaded go.
async fn uninstall(home: &Path) -> Result<()> {
    let _guard = settings_lock().lock().await;
    clear_keys(home)?;
    local::remove_all(home).await?;
    common::update_config(home, |config| {
        config["voice_input"] = json!({"installed": false});
        Ok(())
    })
}

/// Downloads a model, with its runtime when that is missing, while Voice is
/// installed: Uninstall waits for the same lock.
async fn install(home: &Path, p: &Value) -> Result<()> {
    let id = common::required(p, "model")?;
    model(id)?;
    let runtime = runtime_param(p)?;
    let _guard = settings_lock().lock().await;
    if !installed(home)? {
        return Err(not_installed());
    }
    local::install(home, id, &runtime)
}

async fn transcribe(home: &Path, p: &Value) -> Result<Value> {
    if !installed(home)? {
        return Err(not_installed());
    }
    let provider = chosen(home)?.ok_or_else(not_chosen)?;
    let encoded = common::required(p, "audio")?;
    // Base64 is a third longer than what it holds.
    if encoded.len() > MAX_WAV / 3 * 4 + 8 {
        return Err(Error::new(
            4202,
            format!("Recordings can be up to {} minutes.", MAX_SECONDS / 60),
        ));
    }
    let audio = base64::engine::general_purpose::STANDARD
        .decode(encoded)
        .map_err(|_| bad_audio())?;
    let audio = samples(&audio)?;
    if silent(&audio) {
        return Err(Error::new(
            4202,
            "No sound was recorded. Check your microphone.",
        ));
    }
    let text = if is_model(&provider) {
        let audible = pieces(&audio)
            .into_iter()
            .filter(|piece| !silent(piece))
            .collect::<Vec<_>>();
        let runtime = chosen_runtime(home)?;
        local::runs_here(&provider, &runtime)?;
        join(&local::transcribe(home, &runtime, &provider, &audible).await?)
    } else {
        send(request_for(&saved(home)?, &provider)?, &audio).await?
    };
    if text.is_empty() {
        return Err(Error::new(4202, "No words were heard."));
    }
    Ok(json!({"text": text}))
}

/// Starts Voice with the daemon: moves an earlier layout, and loads the
/// model now when the user keeps it in memory always.
pub fn attach(home: &Path, events: crate::events::EventHub) {
    local::attach_events(home, events);
    local::migrate(home);
    if tokio::runtime::Handle::try_current().is_ok() {
        local::preload(home);
    }
}

/// The methods after which every open Voice page reads `status` again.
pub const CHANGES: &[&str] = &[
    "hexbot.voice.setup",
    "hexbot.voice.clear",
    "hexbot.voice.install",
    "hexbot.voice.remove",
    "hexbot.voice.configure",
    "hexbot.voice.add",
    "hexbot.voice.uninstall",
    "hexbot.voice.unload",
];

pub async fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    if !method.starts_with("hexbot.voice.") {
        return None;
    }
    if let Err(error) = common::user(home, caller) {
        return Some(Err(error));
    }
    let model_and_runtime = |p: &Value| -> Result<(String, String)> {
        let id = common::required(p, "model")?;
        model(id)?;
        Ok((id.to_owned(), runtime_param(p)?))
    };
    Some(match method {
        "hexbot.voice.status" => status(home),
        "hexbot.voice.transcribe" => transcribe(home, p).await,
        "hexbot.voice.setup" => setup(home, p).await.and_then(|()| status(home)),
        "hexbot.voice.test" => test(home).await,
        "hexbot.voice.clear" => clear(home).await.and_then(|()| status(home)),
        "hexbot.voice.configure" => configure(home, p).await.and_then(|()| status(home)),
        "hexbot.voice.add" => add(home).await.and_then(|()| status(home)),
        "hexbot.voice.uninstall" => uninstall(home).await.and_then(|()| status(home)),
        "hexbot.voice.unload" => {
            local::release(home).await;
            status(home)
        }
        "hexbot.voice.install" => install(home, p).await.and_then(|()| status(home)),
        "hexbot.voice.remove" => match model_and_runtime(p) {
            Ok((id, runtime)) => local::remove(home, &id, &runtime)
                .await
                .and_then(|()| status(home)),
            Err(error) => Err(error),
        },
        _ => Err(Error::new(-32601, "method not found")),
    })
}

#[cfg(test)]
#[path = "voice_tests.rs"]
mod tests;
