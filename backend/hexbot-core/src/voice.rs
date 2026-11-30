//! Voice: what the user says into the microphone button becomes text in the
//! composer. It is the user's, set up in Settings, Voice, and no bot's: it
//! is no connector, and its keys stay in the daemon's own `.env`.
//!
//! Every app sends the same thing, a 16 kHz mono 16-bit WAV, which each
//! service and model here reads, so nothing is converted. Audio goes only to
//! the provider the user chose. A failure is reported, never retried with
//! another provider: choosing this computer means audio stays off the cloud.
//!
//! The local models run in sherpa-onnx, one short-lived child process at a
//! time. Its own server is not used: it listens on every network interface
//! without a sign-in, and keeps over 1 GB in memory. The engine and models
//! are pinned and checksum-verified, and download only when chosen.
use crate::{Error, Result, common, connectors};
use base64::Engine as _;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    io::{Read, Write},
    path::{Path, PathBuf},
    process::Stdio,
    sync::{Mutex, OnceLock},
    time::Duration,
};

const RATE: usize = 16_000;
/// When apps stop recording, which is 9.6 MB of audio. They never cut what
/// they heard, so the last moments past it are taken too.
const MAX_SECONDS: usize = 300;
const MAX_WAV: usize = (MAX_SECONDS + 10) * RATE * 2 + 4096;
/// The local Whisper drops everything after 30 seconds and still reports
/// success, so long audio is cut before that, at a pause in its last seconds.
const CHUNK: usize = 28 * RATE;
const PAUSE_SEARCH: usize = 10 * RATE;
/// Parakeet decodes the files of one run together: a 5 minute recording took
/// 4.5 GB in one run. Two pieces a run keep it small.
const CHUNKS_PER_RUN: usize = 2;
const RUN_WAIT: Duration = Duration::from_secs(180);
const FRAME: usize = RATE / 50;
/// The loudest 20 ms below this (about -50 dBFS) is silence. Whisper hears
/// "Thank you." in silence, so silence never reaches a model.
const SILENCE: f64 = 0.003;

fn failed(message: impl Into<String>) -> Error {
    Error::new(5244, message.into())
}

// --- Pinned files ---------------------------------------------------------

#[derive(Deserialize)]
struct Assets {
    engine: EngineRelease,
    models: BTreeMap<String, Model>,
}
#[derive(Deserialize)]
struct EngineRelease {
    version: String,
    url: String,
    targets: BTreeMap<String, EngineBuild>,
}
#[derive(Deserialize)]
struct EngineBuild {
    name: String,
    library: String,
    size: u64,
    sha256: String,
}
#[derive(Deserialize)]
struct Model {
    label: String,
    description: String,
    url: String,
    /// Each flag with the model file it names; none means the model's type.
    args: Vec<(String, Option<String>)>,
    #[serde(rename = "type")]
    kind: String,
    files: Vec<Pinned>,
}
#[derive(Deserialize)]
struct Pinned {
    name: String,
    size: u64,
    sha256: String,
}
fn assets() -> &'static Assets {
    static ASSETS: OnceLock<Assets> = OnceLock::new();
    ASSETS.get_or_init(|| {
        serde_json::from_str(include_str!("../assets/voice.json")).expect("static voice assets")
    })
}
fn build() -> Result<&'static EngineBuild> {
    assets()
        .engine
        .targets
        .get(&crate::setup::target())
        .ok_or_else(|| {
            Error::new(
                4209,
                "Local voice doesn't run on this kind of computer. Choose a cloud service or your own server.",
            )
        })
}
fn model(id: &str) -> Result<&'static Model> {
    assets()
        .models
        .get(id)
        .ok_or_else(|| Error::new(4202, format!("unknown voice model: {id}")))
}
fn root(home: &Path) -> PathBuf {
    home.join("voice")
}
fn engine_dir(home: &Path) -> PathBuf {
    root(home).join("engine").join(&assets().engine.version)
}
fn model_dir(home: &Path, id: &str) -> PathBuf {
    root(home).join("models").join(id)
}
fn engine_installed(home: &Path) -> bool {
    let dir = engine_dir(home);
    build().is_ok_and(|build| {
        dir.join("bin/sherpa-onnx-offline").is_file()
            && dir.join("lib").join(&build.library).is_file()
    })
}
/// A model is moved into place whole, so right sizes mean a verified model.
fn model_installed(home: &Path, id: &str) -> bool {
    model(id).is_ok_and(|model| {
        model.files.iter().all(|file| {
            fs::metadata(model_dir(home, id).join(&file.name))
                .is_ok_and(|found| found.len() == file.size)
        })
    })
}

// --- Downloads ------------------------------------------------------------

struct Download {
    /// Tells a replaced download from the one that replaced it.
    id: String,
    model: String,
    received: u64,
    total: u64,
    error: Option<String>,
    task: Option<tokio::task::AbortHandle>,
}
fn downloads() -> &'static Mutex<HashMap<PathBuf, Download>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, Download>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
fn with_downloads<T>(f: impl FnOnce(&mut HashMap<PathBuf, Download>) -> T) -> T {
    f(&mut downloads().lock().unwrap_or_else(|e| e.into_inner()))
}
/// Local runs, and changes to the files they use, one at a time.
fn local_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(Default::default)
}

/// The only hosts a pinned file may come from. GitHub and Hugging Face both
/// redirect to their own storage.
fn allowed(url: &url::Url) -> bool {
    url.scheme() == "https"
        && url.username().is_empty()
        && url.port().is_none()
        && url.host_str().is_some_and(|host| {
            matches!(
                host,
                "github.com"
                    | "objects.githubusercontent.com"
                    | "release-assets.githubusercontent.com"
                    | "huggingface.co"
            ) || host.ends_with(".hf.co")
        })
}
async fn fetch(
    url: &str,
    path: &Path,
    size: u64,
    sha256: &str,
    mut progress: impl FnMut(u64),
) -> Result<()> {
    // A large file takes as long as it takes; only a stalled one fails.
    let http = reqwest::Client::builder()
        .connect_timeout(Duration::from_secs(30))
        .read_timeout(Duration::from_secs(60))
        .redirect(reqwest::redirect::Policy::custom(|attempt| {
            if attempt.previous().len() > 5 || !allowed(attempt.url()) {
                attempt.error("redirect refused")
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|_| failed("The download could not start."))?;
    let url = url::Url::parse(url).map_err(|_| failed("The download address is wrong."))?;
    if !allowed(&url) {
        return Err(failed("The download address is not allowed."));
    }
    let interrupted = |_| failed("The download was interrupted. Try again.");
    let mut response = http.get(url).send().await.map_err(interrupted)?;
    if !response.status().is_success() {
        return Err(failed(format!(
            "The download failed ({}). Try again later.",
            response.status().as_u16()
        )));
    }
    let mut file = fs::File::create(path)?;
    let mut hash = Sha256::new();
    let mut received = 0u64;
    while let Some(bytes) = response.chunk().await.map_err(interrupted)? {
        received += bytes.len() as u64;
        if received > size {
            return Err(failed("The download is not the expected file."));
        }
        hash.update(&bytes);
        file.write_all(&bytes)?;
        progress(bytes.len() as u64);
    }
    file.sync_all()?;
    if received != size || format!("{:x}", hash.finalize()) != sha256 {
        return Err(failed("The download is not the expected file."));
    }
    Ok(())
}

/// Takes only the transcriber and its library out of the engine's archive,
/// never the servers that come with them.
fn unpack_engine(archive: &Path, build: &EngineBuild, to: &Path) -> Result<()> {
    let wanted = [
        (
            PathBuf::from(&build.name).join("bin/sherpa-onnx-offline"),
            to.join("bin/sherpa-onnx-offline"),
            0o755,
        ),
        (
            PathBuf::from(&build.name).join("lib").join(&build.library),
            to.join("lib").join(&build.library),
            0o644,
        ),
    ];
    fs::create_dir_all(to.join("bin"))?;
    fs::create_dir_all(to.join("lib"))?;
    let mut tar = tar::Archive::new(bzip2::read::BzDecoder::new(fs::File::open(archive)?));
    let mut found = 0;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let Some((_, target, mode)) = wanted.iter().find(|(name, _, _)| *name == path) else {
            continue;
        };
        if !entry.header().entry_type().is_file() {
            return Err(failed("The voice engine's archive is not as expected."));
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(target)?;
        std::io::copy(&mut entry.by_ref().take(256 * 1024 * 1024), &mut file)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(target, fs::Permissions::from_mode(*mode))?;
        }
        #[cfg(not(unix))]
        let _ = mode;
        found += 1;
    }
    if found != wanted.len() {
        return Err(failed("The voice engine's archive is not as expected."));
    }
    Ok(())
}

/// Moves a finished folder into place, over a broken one left there.
fn place(from: &Path, to: &Path) -> Result<()> {
    fs::create_dir_all(to.parent().expect("inside the voice folder"))?;
    if to.exists() {
        fs::remove_dir_all(to)?;
    }
    fs::rename(from, to)?;
    Ok(())
}

async fn download(home: &Path, id: &str, progress: impl Fn(u64)) -> Result<()> {
    fs::create_dir_all(root(home))?;
    let staging = tempfile::Builder::new()
        .prefix("download-")
        .tempdir_in(root(home))?;
    if !engine_installed(home) {
        let build = build()?;
        let archive = staging.path().join("engine.tar.bz2");
        let url = format!("{}/{}.tar.bz2", assets().engine.url, build.name);
        fetch(&url, &archive, build.size, &build.sha256, &progress).await?;
        let to = staging.path().join("engine");
        let unpacked = to.clone();
        tokio::task::spawn_blocking(move || unpack_engine(&archive, build, &unpacked))
            .await
            .map_err(|_| failed("The voice engine could not be unpacked."))??;
        let _guard = local_lock().lock().await;
        place(&to, &engine_dir(home))?;
    }
    let model = model(id)?;
    let to = staging.path().join("model");
    fs::create_dir(&to)?;
    for file in &model.files {
        let url = format!("{}/{}", model.url, file.name);
        fetch(
            &url,
            &to.join(&file.name),
            file.size,
            &file.sha256,
            &progress,
        )
        .await?;
    }
    let _guard = local_lock().lock().await;
    place(&to, &model_dir(home, id))
}

/// Starts downloading a model, with the engine when it is missing. One runs
/// at a time; asking for the one already running changes nothing.
fn install(home: &Path, id: &str) -> Result<()> {
    let total_model: u64 = model(id)?.files.iter().map(|file| file.size).sum();
    let build = build()?;
    if engine_installed(home) && model_installed(home, id) {
        return Ok(());
    }
    let total = total_model
        + if engine_installed(home) {
            0
        } else {
            build.size
        };
    with_downloads(|map| {
        if let Some(current) = map.get(home).filter(|d| d.error.is_none()) {
            if current.model == id {
                return Ok(());
            }
            return Err(Error::new(
                4209,
                format!(
                    "{} is still downloading. Wait for it, or cancel it first.",
                    model(&current.model)?.label
                ),
            ));
        }
        let run = common::id();
        map.insert(
            home.to_owned(),
            Download {
                id: run.clone(),
                model: id.to_owned(),
                received: 0,
                total,
                error: None,
                task: None,
            },
        );
        let (owned, name, mine) = (home.to_owned(), id.to_owned(), run.clone());
        let task = tokio::spawn(async move {
            let result = download(&owned, &name, |bytes| {
                with_downloads(|map| {
                    if let Some(d) = map.get_mut(&owned).filter(|d| d.id == mine) {
                        d.received += bytes;
                    }
                })
            })
            .await;
            with_downloads(|map| {
                if map.get(&owned).is_none_or(|d| d.id != mine) {
                    return;
                }
                match result {
                    Ok(()) => {
                        map.remove(&owned);
                    }
                    Err(error) => {
                        if let Some(d) = map.get_mut(&owned) {
                            d.error = Some(error.message);
                            d.task = None;
                        }
                    }
                }
            });
        });
        // The task needs this map to finish, so it is still there.
        if let Some(d) = map.get_mut(home) {
            d.task = Some(task.abort_handle());
        }
        Ok(())
    })
}

fn cancel(home: &Path, id: &str) {
    let task = with_downloads(|map| {
        if map.get(home).is_some_and(|d| d.model == id) {
            map.remove(home).and_then(|d| d.task)
        } else {
            None
        }
    });
    if let Some(task) = task {
        task.abort();
    }
}

/// Cancels a model's download or deletes it. The engine goes with the last
/// model. What is transcribing now finishes first.
async fn remove(home: &Path, id: &str) -> Result<()> {
    model(id)?;
    cancel(home, id);
    let _guard = local_lock().lock().await;
    let gone = |path: PathBuf| match fs::remove_dir_all(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Error::from(e)),
        _ => Ok(()),
    };
    gone(model_dir(home, id))?;
    let downloading = with_downloads(|map| map.get(home).is_some_and(|d| d.error.is_none()));
    if !downloading && !assets().models.keys().any(|id| model_installed(home, id)) {
        gone(root(home).join("engine"))?;
    }
    Ok(())
}

/// Stops a download as the daemon stops.
pub fn stop(home: &Path) {
    if let Some(task) = with_downloads(|map| map.remove(home)).and_then(|d| d.task) {
        task.abort();
    }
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

// --- On this computer -----------------------------------------------------

/// What one run printed: a line of JSON for each file, in order. A missing
/// line is an error, so lost words never look like a whole transcript.
fn texts(stdout: &[u8], files: usize) -> Result<Vec<String>> {
    let found = String::from_utf8_lossy(stdout)
        .lines()
        .filter_map(|line| serde_json::from_str::<Value>(line).ok())
        .filter_map(|line| line["text"].as_str().map(str::to_owned))
        .collect::<Vec<_>>();
    if found.len() != files {
        return Err(failed(
            "Part of the recording could not be transcribed. Try again.",
        ));
    }
    Ok(found)
}

async fn local(home: &Path, id: &str, audio: &[i16]) -> Result<String> {
    let _guard = local_lock().lock().await;
    let model = model(id)?;
    if !engine_installed(home) || !model_installed(home, id) {
        return Err(not_ready(home, id));
    }
    // Only one run uses this folder, so anything in it was left by a daemon
    // that stopped in the middle of one.
    let work = root(home).join("audio");
    if work.exists() {
        fs::remove_dir_all(&work)?;
    }
    fs::create_dir_all(&work)?;
    let threads = std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(1, 4));
    let audible = pieces(audio)
        .into_iter()
        .filter(|piece| !silent(piece))
        .collect::<Vec<_>>();
    let mut out = vec![];
    for run in audible.chunks(CHUNKS_PER_RUN) {
        // Readable by this user alone, and deleted however the run ends.
        let dir = tempfile::tempdir_in(&work)?;
        let mut command =
            tokio::process::Command::new(engine_dir(home).join("bin/sherpa-onnx-offline"));
        for (flag, file) in &model.args {
            let mut arg = std::ffi::OsString::from(format!("{flag}="));
            match file {
                Some(file) => arg.push(model_dir(home, id).join(file)),
                None => arg.push(&model.kind),
            }
            command.arg(arg);
        }
        command.arg(format!("--num-threads={threads}"));
        for (at, piece) in run.iter().enumerate() {
            let path = dir.path().join(format!("{at}.wav"));
            fs::write(&path, wav(piece))?;
            command.arg(path);
        }
        // Its log repeats what was said, so it is dropped.
        command
            .current_dir(dir.path())
            .env_clear()
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        let output = tokio::time::timeout(RUN_WAIT, command.output())
            .await
            .map_err(|_| failed("Transcribing took too long on this computer."))?
            .map_err(|_| failed("The voice engine could not start."))?;
        if !output.status.success() {
            return Err(failed(
                "The voice engine stopped. This computer may be short of memory.",
            ));
        }
        out.extend(texts(&output.stdout, run.len())?);
    }
    Ok(join(&out))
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
    let mut call = crate::http::client(120, 0)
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
fn not_ready(home: &Path, id: &str) -> Error {
    let label = model(id).map_or("The model", |model| model.label.as_str());
    let error = with_downloads(|map| {
        map.get(home)
            .filter(|d| d.model == id)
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
    assets().models.contains_key(provider)
}
fn known(provider: &str) -> bool {
    is_model(provider) || provider == "server" || SERVICES.iter().any(|s| s.id == provider)
}
/// The provider the user chose. A saved key never chooses one.
fn chosen(home: &Path) -> Result<Option<String>> {
    Ok(common::read_config(home)?["voice_input"]["provider"]
        .as_str()
        .filter(|provider| known(provider))
        .map(str::to_owned))
}
fn choose(home: &Path, provider: Option<&str>) -> Result<()> {
    common::update_config(home, |config| {
        if !config["voice_input"].is_object() {
            config["voice_input"] = json!({});
        }
        config["voice_input"]["provider"] = json!(provider);
        Ok(())
    })
}
/// Whether `provider` can transcribe now.
fn provider_ready(home: &Path, provider: &str) -> bool {
    if is_model(provider) {
        engine_installed(home) && model_installed(home, provider)
    } else {
        saved(home).is_ok_and(|values| request_for(&values, provider).is_ok())
    }
}
fn percent(received: u64, total: u64) -> u64 {
    (received * 100 / total.max(1)).min(99)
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
    let provider = chosen(home)?;
    let ready = provider.as_deref().is_some_and(|p| provider_ready(home, p));
    let models = assets()
        .models
        .iter()
        .map(|(id, model)| {
            json!({
                "id": id,
                "label": model.label,
                "description": model.description,
                "size": model.files.iter().map(|file| file.size).sum::<u64>(),
                "installed": engine_installed(home) && model_installed(home, id),
            })
        })
        .collect::<Vec<_>>();
    let download = with_downloads(|map| {
        map.get(home).map(|d| {
            json!({
                "model": d.model,
                "percent": percent(d.received, d.total),
                "error": d.error,
            })
        })
    });
    let values = saved(home)?;
    let services = SERVICES
        .iter()
        .map(|s| provider_row(&values, s.id, s.name, json!(s.model), json!(s.keys_url)))
        .collect::<Vec<_>>();
    Ok(json!({
        "provider": provider,
        "ready": ready,
        "local": provider.as_deref().is_some_and(is_model),
        "supported": build().is_ok(),
        "max_seconds": MAX_SECONDS,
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
    if is_model(provider) {
        if !provider_ready(home, provider) {
            if chosen(home)?.is_some_and(|now| now != provider && provider_ready(home, &now)) {
                return Err(not_ready(home, provider));
            }
            install(home, provider)?;
        }
        return choose(home, Some(provider));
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
    choose(home, Some(provider))
}

/// Transcribes one second of sound with the provider in use: the local
/// engine and model run, or the server or service answers.
async fn test(home: &Path) -> Result<Value> {
    let provider = chosen(home)?.ok_or_else(not_chosen)?;
    if is_model(&provider) {
        local(home, &provider, &tone()).await?;
    } else {
        send(request_for(&saved(home)?, &provider)?, &tone()).await?;
    }
    Ok(json!({"ok": true}))
}

/// Turns Voice off: its keys and choice go, its downloads stay.
async fn clear(home: &Path) -> Result<()> {
    let _guard = settings_lock().lock().await;
    let keys = SERVICES
        .iter()
        .map(|service| service.key)
        .chain([SERVER_URL, SERVER_MODEL, SERVER_KEY])
        .map(str::to_owned)
        .collect::<Vec<_>>();
    // Every folder: an earlier build copied them to each bot's.
    connectors::write_env(&connectors::targets(home)?, &BTreeMap::new(), &keys)?;
    choose(home, None)
}

async fn transcribe(home: &Path, p: &Value) -> Result<Value> {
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
        local(home, &provider, &audio).await?
    } else {
        send(request_for(&saved(home)?, &provider)?, &audio).await?
    };
    if text.is_empty() {
        return Err(Error::new(4202, "No words were heard."));
    }
    Ok(json!({"text": text}))
}

/// The methods after which every open Voice page reads `status` again.
pub const CHANGES: &[&str] = &[
    "hexbot.voice.setup",
    "hexbot.voice.clear",
    "hexbot.voice.install",
    "hexbot.voice.remove",
];

pub async fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Option<Result<Value>> {
    if !method.starts_with("hexbot.voice.") {
        return None;
    }
    if let Err(error) = common::user(home, caller) {
        return Some(Err(error));
    }
    Some(match method {
        "hexbot.voice.status" => status(home),
        "hexbot.voice.transcribe" => transcribe(home, p).await,
        "hexbot.voice.setup" => setup(home, p).await.and_then(|()| status(home)),
        "hexbot.voice.test" => test(home).await,
        "hexbot.voice.clear" => clear(home).await.and_then(|()| status(home)),
        "hexbot.voice.install" => common::required(p, "model")
            .and_then(|id| install(home, id))
            .and_then(|()| status(home)),
        "hexbot.voice.remove" => match common::required(p, "model") {
            Ok(id) => remove(home, id).await.and_then(|()| status(home)),
            Err(error) => Err(error),
        },
        _ => Err(Error::new(-32601, "method not found")),
    })
}

#[cfg(test)]
#[path = "voice_tests.rs"]
mod tests;
