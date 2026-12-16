//! Voice on the daemon's computer: the runtimes a model can run in, their
//! pinned downloads, and the worker that keeps a model in memory.
//!
//! A runtime is an engine: sherpa-onnx (ONNX Runtime) and whisper.cpp, whose
//! libraries `hexbot voice-worker` loads, or MLX and vLLM, which run in a
//! Python environment of their own. Each downloads only when a model is
//! picked in it, pinned and checksum-verified like the models.
//!
//! One worker runs at a time, and talks to the daemon over its standard input
//! and output. vLLM is a server, so it listens on a Unix socket in a folder
//! only this user can open, never a port, with a key made for that run. How long a worker lives is the user's choice: until the
//! recording is done, until it has been unused for some minutes, or always.
use super::{Request, failed, send};
use crate::{Error, Result, common, events::EventHub};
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
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};

/// The longest one piece of a recording may take.
const RUN_WAIT: Duration = Duration::from_secs(180);
/// A worker's first load can take minutes: Core ML prepares a model for this
/// Mac the first time, and vLLM starts a whole server.
const LOAD_WAIT: Duration = Duration::from_secs(10 * 60);
const MLX_SCRIPT: &str = include_str!("../assets/voice_mlx.py");

// --- Pinned files ---------------------------------------------------------

#[derive(Deserialize)]
pub(super) struct Assets {
    pub(super) engines: BTreeMap<String, EngineRelease>,
    pub(super) runtimes: Vec<Runtime>,
    pub(super) models: Vec<Model>,
}
#[derive(Deserialize)]
pub(super) struct EngineRelease {
    pub(super) version: String,
    pub(super) url: String,
    pub(super) targets: BTreeMap<String, EngineBuild>,
}
#[derive(Deserialize)]
pub(super) struct EngineBuild {
    pub(super) file: String,
    /// The folder inside the archive that holds what is kept.
    pub(super) folder: String,
    pub(super) size: u64,
    pub(super) sha256: String,
}
#[derive(Deserialize)]
pub(super) struct Runtime {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) description: String,
    /// A native engine `hexbot voice-worker` loads.
    pub(super) engine: Option<String>,
    /// Or the hash-pinned Python packages it installs.
    pub(super) python: Option<String>,
    /// A graphics card it needs.
    #[serde(default)]
    pub(super) gpu: Option<String>,
    /// The oldest macOS its pinned build runs on, as "13.3".
    #[serde(default)]
    pub(super) macos: Option<String>,
    pub(super) targets: Vec<String>,
}
#[derive(Deserialize)]
pub(super) struct Model {
    pub(super) id: String,
    pub(super) label: String,
    pub(super) description: String,
    /// Weights in NVIDIA's 4-bit format, which only Blackwell cards run.
    #[serde(default)]
    pub(super) nvfp4: bool,
    pub(super) builds: BTreeMap<String, Build>,
}
#[derive(Deserialize)]
pub(super) struct Build {
    pub(super) url: String,
    #[serde(rename = "type")]
    pub(super) kind: String,
    pub(super) files: Vec<Pinned>,
}
#[derive(Deserialize)]
pub(super) struct Pinned {
    pub(super) name: String,
    pub(super) size: u64,
    pub(super) sha256: String,
    /// What the engine calls it, for the native engines.
    #[serde(default)]
    pub(super) role: Option<String>,
    /// A zip whose folder the engine reads (a Core ML model).
    #[serde(default)]
    pub(super) unzip: bool,
}
pub(super) fn assets() -> &'static Assets {
    static ASSETS: OnceLock<Assets> = OnceLock::new();
    ASSETS.get_or_init(|| {
        serde_json::from_str(include_str!("../assets/voice.json")).expect("static voice assets")
    })
}
pub(super) fn model(id: &str) -> Result<&'static Model> {
    assets()
        .models
        .iter()
        .find(|model| model.id == id)
        .ok_or_else(|| Error::new(4202, format!("unknown voice model: {id}")))
}
pub(super) fn runtime(id: &str) -> Result<&'static Runtime> {
    assets()
        .runtimes
        .iter()
        .find(|runtime| runtime.id == id)
        .ok_or_else(|| Error::new(4202, format!("unknown voice runtime: {id}")))
}
pub(super) fn build(id: &str, runtime: &str) -> Result<&'static Build> {
    let model = model(id)?;
    model.builds.get(runtime).ok_or_else(|| {
        Error::new(
            4202,
            format!("{} doesn't run in {}.", model.label, label(runtime)),
        )
    })
}
fn label(runtime: &str) -> &str {
    self::runtime(runtime).map_or(runtime, |r| r.label.as_str())
}
fn engine_build(engine: &str) -> Result<(&'static EngineRelease, &'static EngineBuild)> {
    let release = assets()
        .engines
        .get(engine)
        .ok_or_else(|| Error::new(4202, format!("unknown voice engine: {engine}")))?;
    let build = release
        .targets
        .get(&crate::setup::target())
        .ok_or_else(|| {
            Error::new(
                4209,
                "This runtime doesn't run on this kind of computer. Choose another one.",
            )
        })?;
    Ok((release, build))
}

// --- What this computer can run -------------------------------------------

/// An NVIDIA card with its driver loaded.
fn nvidia() -> bool {
    Path::new("/proc/driver/nvidia/version").exists()
}
/// The highest compute capability among the NVIDIA cards, as (7, 5), or
/// nothing when `nvidia-smi` can't say. Only an answer is kept: a driver
/// still loading at boot is asked again, at most once a minute.
fn compute_capability() -> Option<(u32, u32)> {
    static FOUND: OnceLock<(u32, u32)> = OnceLock::new();
    static FAILED: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);
    if let Some(found) = FOUND.get() {
        return Some(*found);
    }
    if !nvidia() {
        return None;
    }
    let mut failed = FAILED
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    // Another caller may have found it while this one waited.
    if let Some(found) = FOUND.get() {
        return Some(*found);
    }
    if failed.is_some_and(|at| at.elapsed() < std::time::Duration::from_secs(60)) {
        return None;
    }
    *failed = Some(std::time::Instant::now());
    let out = std::process::Command::new("nvidia-smi")
        .args(["--query-gpu=compute_cap", "--format=csv,noheader"])
        .stdin(Stdio::null())
        .stderr(Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())?;
    let found = String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|line| version(line.trim()))
        .max()?;
    *failed = None;
    Some(*FOUND.get_or_init(|| found))
}
/// "13.3" as (13, 3); a missing minor part is 0.
pub(super) fn version(text: &str) -> Option<(u32, u32)> {
    let mut parts = text.split('.');
    let major = parts.next()?.parse().ok()?;
    let minor = parts.next().map_or(Some(0), |minor| minor.parse().ok())?;
    Some((major, minor))
}
/// The macOS this daemon runs on, as (13, 3).
#[cfg(target_os = "macos")]
pub(super) fn macos() -> Option<(u32, u32)> {
    static FOUND: OnceLock<Option<(u32, u32)>> = OnceLock::new();
    *FOUND.get_or_init(|| {
        let bytes = crate::diagnostics::sysctl_bytes("kern.osproductversion")?;
        version(String::from_utf8_lossy(&bytes).trim_end_matches('\0'))
    })
}
#[cfg(not(target_os = "macos"))]
pub(super) fn macos() -> Option<(u32, u32)> {
    None
}
/// A Blackwell card or newer (compute capability 10), which NVFP4 needs.
fn blackwell() -> bool {
    compute_capability().is_some_and(|cap| cap >= (10, 0))
}
/// The oldest card vLLM runs on: compute capability 7.5, Turing.
const VLLM_COMPUTE: (u32, u32) = (7, 5);
/// Why a runtime can't run here, or nothing when it can.
pub(super) fn unavailable(runtime: &Runtime) -> Option<&'static str> {
    if !runtime.targets.contains(&crate::setup::target()) {
        return Some(match runtime.id.as_str() {
            "neural_engine" | "mlx" => "Needs a Mac with Apple silicon.",
            "vllm" => "Needs Linux on an Intel or AMD processor, with an NVIDIA graphics card.",
            _ => "Doesn't run on this kind of computer.",
        });
    }
    if let (Some(needed), Some(here)) = (runtime.macos.as_deref(), macos())
        && version(needed).is_some_and(|needed| here < needed)
    {
        return Some(match needed {
            "13.3" => "Needs macOS 13.3 or later.",
            "13.5" => "Needs macOS 13.5 or later.",
            _ => "Needs a newer macOS.",
        });
    }
    if runtime.gpu.as_deref() == Some("nvidia") {
        if !nvidia() {
            return Some("Needs an NVIDIA graphics card and its driver.");
        }
        // A card nvidia-smi can't describe might be too old: vLLM's
        // download is gigabytes, so it is offered only on one known to run it.
        match compute_capability() {
            None => {
                return Some(
                    "Needs nvidia-smi, from the NVIDIA driver, to check the graphics card.",
                );
            }
            Some(cap) if cap < VLLM_COMPUTE => {
                return Some(
                    "Needs a newer NVIDIA graphics card: Turing (RTX 20 series) or later.",
                );
            }
            Some(_) => {}
        }
    }
    None
}
/// Why a model can't run in a runtime here, or nothing when it can.
pub(super) fn model_unavailable(model: &Model, runtime: &Runtime) -> Option<&'static str> {
    if !model.builds.contains_key(&runtime.id) {
        return Some("Doesn't run in this runtime.");
    }
    if let Some(why) = unavailable(runtime) {
        return Some(why);
    }
    (model.nvfp4 && !blackwell()).then_some("Needs an NVIDIA Blackwell graphics card.")
}
/// The runtime to offer first on this computer: the NPU on a Mac with Apple
/// silicon, the graphics card on Linux with NVIDIA, otherwise ONNX Runtime.
pub(super) fn recommended() -> &'static str {
    assets()
        .runtimes
        .iter()
        .find(|r| matches!(r.id.as_str(), "neural_engine" | "vllm") && unavailable(r).is_none())
        .map_or("onnx", |r| r.id.as_str())
}

// --- Paths ----------------------------------------------------------------

pub(super) fn root(home: &Path) -> PathBuf {
    home.join("voice")
}
fn engine_dir(home: &Path, engine: &str) -> Result<PathBuf> {
    let (release, _) = engine_build(engine)?;
    Ok(root(home)
        .join("engines")
        .join(engine)
        .join(&release.version))
}
pub(super) fn python_dir(home: &Path, runtime: &str) -> PathBuf {
    root(home).join("runtimes").join(runtime)
}
pub(super) fn model_dir(home: &Path, runtime: &str, id: &str) -> PathBuf {
    root(home).join("models").join(runtime).join(id)
}
/// The engine library a worker loads for a model type.
fn library(home: &Path, engine: &str, kind: &str) -> Result<PathBuf> {
    let dir = engine_dir(home, engine)?;
    let mac = cfg!(target_os = "macos");
    Ok(match engine {
        "sherpa" => dir.join("lib").join(if mac {
            "libsherpa-onnx-c-api.dylib"
        } else {
            "libsherpa-onnx-c-api.so"
        }),
        _ if mac => dir.join("whisper.framework/Versions/A/whisper"),
        _ if kind == "parakeet" => dir.join("lib/libparakeet.so"),
        _ => dir.join("lib/libwhisper.so"),
    })
}
pub(super) fn python_requirements(runtime: &Runtime) -> &'static str {
    match runtime.python.as_deref() {
        Some("voice-mlx.requirements.txt") => {
            include_str!("../assets/voice-mlx.requirements.txt")
        }
        Some("voice-vllm.requirements.txt") => {
            include_str!("../assets/voice-vllm.requirements.txt")
        }
        _ => "",
    }
}

/// An earlier build kept the ONNX models in `voice/models/<model>` and the
/// command-line engine in `voice/engine`. The models move under `onnx`; the
/// old engine goes, as the worker needs the engine's library instead.
pub(super) fn migrate(home: &Path) {
    let old = root(home).join("engine");
    if old.is_dir() {
        let _ = fs::remove_dir_all(old);
    }
    // It also wrote each recording to `voice/audio` for its engine, and an
    // interrupted one stayed there. The worker reads recordings from a pipe.
    let _ = fs::remove_dir_all(root(home).join("audio"));
    for id in ["parakeet", "whisper"] {
        let from = root(home).join("models").join(id);
        let to = model_dir(home, "onnx", id);
        if from.join("tokens.txt").is_file() || from.join("turbo-tokens.txt").is_file() {
            let _ = fs::create_dir_all(to.parent().expect("inside models"));
            if !to.exists() {
                let _ = fs::rename(&from, &to);
            }
        }
    }
}

// --- Installed or not -----------------------------------------------------

/// The runtime's engine, or its Python environment, is in place.
pub(super) fn runtime_installed(home: &Path, runtime: &Runtime) -> bool {
    if let Some(engine) = &runtime.engine {
        let kinds: &[&str] = if engine == "sherpa" {
            &["sherpa"]
        } else {
            &["whisper", "parakeet"]
        };
        return kinds
            .iter()
            .all(|kind| library(home, engine, kind).is_ok_and(|path| path.is_file()));
    }
    let dir = python_dir(home, &runtime.id);
    dir.join("env/bin/python").exists()
        && fs::read_to_string(dir.join("requirements.txt"))
            .is_ok_and(|text| text == python_requirements(runtime))
}
fn file_installed(dir: &Path, file: &Pinned) -> bool {
    if file.unzip {
        return dir.join(file.name.trim_end_matches(".zip")).is_dir();
    }
    fs::metadata(dir.join(&file.name)).is_ok_and(|found| found.len() == file.size)
}
/// A model is moved into place whole, so right sizes mean a verified model.
pub(super) fn model_installed(home: &Path, runtime: &str, id: &str) -> bool {
    build(id, runtime).is_ok_and(|build| {
        let dir = model_dir(home, runtime, id);
        build.files.iter().all(|file| file_installed(&dir, file))
    })
}
/// The model and its runtime are both here, and its download is done:
/// MLX and the Neural Engine still prepare a model once its files are in
/// place.
pub(super) fn ready(home: &Path, runtime: &str, id: &str) -> bool {
    self::runtime(runtime).is_ok_and(|r| runtime_installed(home, r))
        && model_installed(home, runtime, id)
        && !with_downloads(|map| {
            map.get(home)
                .is_some_and(|d| d.error.is_none() && d.model == id && d.runtime == runtime)
        })
}
/// Bytes still to download for a model in a runtime: its files, and the
/// runtime's engine when that is missing. Python packages are not counted.
pub(super) fn to_download(home: &Path, runtime: &str, id: &str) -> Result<u64> {
    let build = build(id, runtime)?;
    let dir = model_dir(home, runtime, id);
    let mut total: u64 = build
        .files
        .iter()
        .filter(|file| !file_installed(&dir, file) && reusable(home, runtime, id, file).is_none())
        .map(|file| file.size)
        .sum();
    let rt = self::runtime(runtime)?;
    if let Some(engine) = &rt.engine
        && !runtime_installed(home, rt)
    {
        total += engine_build(engine)?.1.size;
    }
    Ok(total)
}

// --- Downloads ------------------------------------------------------------

pub(super) struct Download {
    /// Tells a replaced download from the one that replaced it.
    id: String,
    pub(super) model: String,
    pub(super) runtime: String,
    /// `download`, `packages` while a runtime's Python packages install (no
    /// byte count), or `preparing` while the model is first loaded.
    pub(super) stage: &'static str,
    pub(super) received: u64,
    pub(super) total: u64,
    pub(super) error: Option<String>,
    task: Option<tokio::task::AbortHandle>,
}
fn downloads() -> &'static Mutex<HashMap<PathBuf, Download>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, Download>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
pub(super) fn with_downloads<T>(f: impl FnOnce(&mut HashMap<PathBuf, Download>) -> T) -> T {
    f(&mut downloads().lock().unwrap_or_else(|e| e.into_inner()))
}

/// The only hosts a pinned file may come from. GitHub and Hugging Face both
/// redirect to their own storage.
pub(super) fn allowed(url: &url::Url) -> bool {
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

fn bad_archive() -> Error {
    failed("The voice engine's archive is not as expected.")
}
/// The file name of a library the worker needs, from an engine's archive.
fn wanted_library(engine: &str, name: &str) -> bool {
    if engine == "sherpa" {
        name.starts_with("libsherpa-onnx-c-api.") || name.starts_with("libonnxruntime.")
    } else {
        name.starts_with("lib") && name.contains(".so")
    }
}
/// Takes only the libraries out of an engine's archive, never the programs
/// and servers that come with them. Links stay links within the folder.
pub(super) fn unpack_libraries(
    archive: &Path,
    engine: &str,
    build: &EngineBuild,
    to: &Path,
) -> Result<()> {
    let reader: Box<dyn Read> = if build.file.ends_with(".tar.bz2") {
        Box::new(bzip2::read::BzDecoder::new(fs::File::open(archive)?))
    } else {
        Box::new(flate2::read::GzDecoder::new(fs::File::open(archive)?))
    };
    let lib = to.join("lib");
    fs::create_dir_all(&lib)?;
    let mut tar = tar::Archive::new(reader);
    let folder = Path::new(&build.folder);
    let mut found = 0;
    for entry in tar.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let (Some(parent), Some(name)) = (path.parent(), path.file_name().and_then(|n| n.to_str()))
        else {
            continue;
        };
        if parent != folder || !wanted_library(engine, name) {
            continue;
        }
        let target = lib.join(name);
        let kind = entry.header().entry_type();
        if kind.is_symlink() {
            let link = entry.link_name()?.ok_or_else(bad_archive)?.into_owned();
            // Only a link to a neighbour: nothing outside the folder.
            if link.components().count() != 1 || link.to_str().is_none_or(|l| l.starts_with('.')) {
                return Err(bad_archive());
            }
            #[cfg(unix)]
            std::os::unix::fs::symlink(&link, &target)?;
            continue;
        }
        if !kind.is_file() {
            return Err(bad_archive());
        }
        let mut file = fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        std::io::copy(&mut entry.by_ref().take(256 * 1024 * 1024), &mut file)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(0o644))?;
        }
        found += 1;
    }
    if found == 0 {
        return Err(bad_archive());
    }
    Ok(())
}
/// Unzips with the Mac's own `ditto`. Only Core ML models and whisper.cpp's
/// Apple framework come as zips, and both run only on a Mac.
async fn unzip(archive: &Path, to: &Path) -> Result<()> {
    let status = tokio::process::Command::new("/usr/bin/ditto")
        .arg("-x")
        .arg("-k")
        .arg(archive)
        .arg(to)
        .env_clear()
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .status()
        .await
        .map_err(|_| failed("The download could not be unpacked."))?;
    if !status.success() {
        return Err(failed("The download could not be unpacked."));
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

async fn install_engine(
    home: &Path,
    engine: &str,
    staging: &Path,
    progress: impl Fn(u64),
) -> Result<()> {
    let (release, build) = engine_build(engine)?;
    let archive = staging.join(&build.file);
    let url = format!("{}/{}", release.url, build.file);
    fetch(&url, &archive, build.size, &build.sha256, &progress).await?;
    let to = staging.join("engine");
    fs::create_dir(&to)?;
    if build.file.ends_with(".zip") {
        let unpacked = staging.join("unpacked");
        unzip(&archive, &unpacked).await?;
        let framework = unpacked.join(&build.folder);
        if !framework.join("Versions/A/whisper").is_file() {
            return Err(bad_archive());
        }
        fs::rename(framework, to.join("whisper.framework"))?;
    } else {
        let (archive, unpacked, engine) = (archive.clone(), to.clone(), engine.to_owned());
        tokio::task::spawn_blocking(move || unpack_libraries(&archive, &engine, build, &unpacked))
            .await
            .map_err(|_| failed("The voice engine could not be unpacked."))??;
    }
    let _guard = pool().lock().await;
    place(&to, &engine_dir(home, engine)?)
}

/// A Python runtime: its own environment, with exactly the pinned packages.
async fn install_python(home: &Path, runtime: &Runtime, staging: &Path) -> Result<()> {
    let installing = |e: Error| {
        failed(format!(
            "{} could not be installed. {}",
            runtime.label, e.message
        ))
    };
    crate::setup::managed_python(home)
        .await
        .map_err(installing)?;
    let python = home.join("bin/python3.11");
    let env = staging.join("env");
    let requirements = staging.join("requirements.txt");
    fs::write(&requirements, python_requirements(runtime))?;
    let path = |p: &Path| p.to_string_lossy().into_owned();
    crate::setup::uv(
        home,
        &[
            "venv",
            "--no-project",
            "--relocatable",
            "--python",
            &path(&python),
            &path(&env),
        ],
    )
    .await
    .map_err(installing)?;
    crate::setup::uv(
        home,
        &[
            "pip",
            "install",
            "--python",
            &path(&env.join("bin/python")),
            "--require-hashes",
            // Uninstall frees everything, so nothing stays in uv's cache.
            "--no-cache",
            "--no-deps",
            "--no-build",
            "--compile-bytecode",
            "-r",
            &path(&requirements),
        ],
    )
    .await
    .map_err(installing)?;
    if runtime.id == "mlx" {
        fs::write(staging.join("voice_mlx.py"), MLX_SCRIPT)?;
    }
    fs::create_dir_all(staging.join("home"))?;
    let _guard = pool().lock().await;
    place(staging, &python_dir(home, &runtime.id))
}

/// Another runtime's copy of the same file (whisper.cpp and the Neural
/// Engine share Whisper's weights), which a hard link reuses.
fn reusable(home: &Path, runtime: &str, id: &str, file: &Pinned) -> Option<PathBuf> {
    if file.unzip {
        return None;
    }
    assets()
        .runtimes
        .iter()
        .filter(|other| other.id != runtime && model_installed(home, &other.id, id))
        .map(|other| model_dir(home, &other.id, id).join(&file.name))
        .find(|path| fs::metadata(path).is_ok_and(|m| m.len() == file.size))
}

async fn download(
    home: &Path,
    id: &str,
    runtime: &str,
    progress: impl Fn(u64),
    stage: impl Fn(&'static str),
) -> Result<()> {
    let rt = self::runtime(runtime)?;
    let build = build(id, runtime)?;
    fs::create_dir_all(root(home))?;
    let staging = tempfile::Builder::new()
        .prefix("download-")
        .tempdir_in(root(home))?;
    if !runtime_installed(home, rt) {
        if let Some(engine) = &rt.engine {
            install_engine(home, engine, staging.path(), &progress).await?;
        } else {
            stage("packages");
            let dir = staging.path().join("runtime");
            fs::create_dir(&dir)?;
            install_python(home, rt, &dir).await?;
            stage("download");
        }
    }
    let to = staging.path().join("model");
    fs::create_dir(&to)?;
    let dir = model_dir(home, runtime, id);
    for file in &build.files {
        // A copy already here, or another runtime's, counts only with the
        // pinned checksum.
        let mine = (file_installed(&dir, file) && !file.unzip).then(|| dir.join(&file.name));
        if let Some(path) = mine.or_else(|| reusable(home, runtime, id, file))
            && checksum(&path).await.is_some_and(|sum| sum == file.sha256)
            && fs::hard_link(&path, to.join(&file.name)).is_ok()
        {
            continue;
        }
        let target = to.join(&file.name);
        let url = format!("{}/{}", build.url, file.name);
        fetch(&url, &target, file.size, &file.sha256, &progress).await?;
        if file.unzip {
            unzip(&target, &to).await?;
            fs::remove_file(&target)?;
            if !file_installed(&to, file) {
                return Err(failed("The download could not be unpacked."));
            }
        }
    }
    let loaded = {
        let workers = pool().lock().await;
        place(&to, &dir)?;
        workers.get(home).is_some_and(|w| w.key == key(runtime, id))
    };
    // MLX and Core ML prepare a model for this Mac the first time it loads,
    // which takes a minute or more: that happens now, not at the first
    // recording, in a worker of its own while recordings go on.
    if matches!(runtime, "neural_engine" | "mlx") && !loaded {
        stage("preparing");
        match start(home, runtime, id, next_generation(home)).await {
            Ok(mut worker) => {
                worker.kill();
                let _ = worker.child.wait().await;
            }
            // A model that can't load here is not installed.
            Err(error) => {
                let _guard = pool().lock().await;
                let _ = gone(dir);
                return Err(error);
            }
        }
    }
    Ok(())
}

async fn checksum(path: &Path) -> Option<String> {
    let path = path.to_owned();
    tokio::task::spawn_blocking(move || crate::services::file_sha256(&path).ok())
        .await
        .ok()
        .flatten()
}

/// Refuses a model in a runtime this computer can't run, such as one
/// downloaded before an update said so.
pub(super) fn runs_here(id: &str, runtime: &str) -> Result<()> {
    let model = model(id)?;
    let rt = self::runtime(runtime)?;
    build(id, runtime)?;
    match model_unavailable(model, rt) {
        Some(why) => Err(Error::new(
            4209,
            format!("{} in {}: {why}", model.label, rt.label),
        )),
        None => Ok(()),
    }
}

/// Starts downloading a model for a runtime, with the runtime when it is
/// missing. One runs at a time; asking for the one already running changes
/// nothing.
pub(super) fn install(home: &Path, id: &str, runtime: &str) -> Result<()> {
    runs_here(id, runtime)?;
    if ready(home, runtime, id) {
        return Ok(());
    }
    let total = to_download(home, runtime, id)?;
    with_downloads(|map| {
        if let Some(current) = map.get(home).filter(|d| d.error.is_none()) {
            if current.model == id && current.runtime == runtime {
                return Ok(());
            }
            return Err(Error::new(
                4209,
                format!(
                    "{} is still downloading. Wait for it, or cancel it first.",
                    self::model(&current.model)?.label
                ),
            ));
        }
        let run = common::id();
        map.insert(
            home.to_owned(),
            Download {
                id: run.clone(),
                model: id.to_owned(),
                runtime: runtime.to_owned(),
                stage: "download",
                received: 0,
                total,
                error: None,
                task: None,
            },
        );
        let (owned, name, runtime, mine) =
            (home.to_owned(), id.to_owned(), runtime.to_owned(), run);
        let task = tokio::spawn(async move {
            let update = |change: &dyn Fn(&mut Download)| {
                with_downloads(|map| {
                    if let Some(d) = map.get_mut(&owned).filter(|d| d.id == mine) {
                        change(d);
                    }
                })
            };
            let result = download(
                &owned,
                &name,
                &runtime,
                |bytes| update(&|d| d.received += bytes),
                |stage| update(&|d| d.stage = stage),
            )
            .await;
            with_downloads(|map| {
                if map.get(&owned).is_none_or(|d| d.id != mine) {
                    return;
                }
                match result {
                    Ok(()) => {
                        map.remove(&owned);
                        // The model chosen and kept always loads now. Any
                        // other download leaves memory as the user left it.
                        preload_if(&owned, Some((runtime.clone(), name.clone())));
                    }
                    Err(error) => {
                        if let Some(d) = map.get_mut(&owned) {
                            d.error = Some(error.message);
                            d.stage = "download";
                            d.task = None;
                        }
                    }
                }
            });
            changed(&owned);
        });
        // The task needs this map to finish, so it is still there.
        if let Some(d) = map.get_mut(home) {
            d.task = Some(task.abort_handle());
        }
        Ok(())
    })
}

fn cancel(home: &Path, id: &str, runtime: &str) {
    let task = with_downloads(|map| {
        if map
            .get(home)
            .is_some_and(|d| d.model == id && d.runtime == runtime)
        {
            map.remove(home).and_then(|d| d.task)
        } else {
            None
        }
    });
    if let Some(task) = task {
        task.abort();
    }
}

fn gone(path: PathBuf) -> Result<()> {
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() != std::io::ErrorKind::NotFound => Err(Error::from(e)),
        _ => Ok(()),
    }
}

/// Cancels a model's download or deletes it. A runtime goes with its last
/// model. What is transcribing now finishes first.
pub(super) async fn remove(home: &Path, id: &str, runtime: &str) -> Result<()> {
    build(id, runtime)?;
    cancel(home, id, runtime);
    let mut workers = pool().lock().await;
    if workers.get(home).is_some_and(|w| w.key == key(runtime, id)) {
        stop_worker(&mut workers, home);
    }
    gone(model_dir(home, runtime, id))?;
    let downloading = with_downloads(|map| map.get(home).is_some_and(|d| d.error.is_none()));
    if downloading {
        return Ok(());
    }
    let used = |runtime: &str| {
        assets()
            .models
            .iter()
            .any(|model| model_installed(home, runtime, &model.id))
    };
    for rt in &assets().runtimes {
        match &rt.engine {
            // whisper.cpp and the Neural Engine share their engine.
            Some(engine) => {
                let sharing = assets()
                    .runtimes
                    .iter()
                    .filter(|other| other.engine.as_ref() == Some(engine))
                    .any(|other| used(&other.id));
                if !sharing {
                    gone(root(home).join("engines").join(engine))?;
                }
            }
            None if !used(&rt.id) => gone(python_dir(home, &rt.id))?,
            None => {}
        }
    }
    Ok(())
}

/// Removes everything Voice downloaded, for Uninstall.
pub(super) async fn remove_all(home: &Path) -> Result<()> {
    if let Some(task) = with_downloads(|map| map.remove(home)).and_then(|d| d.task) {
        task.abort();
    }
    let mut workers = pool().lock().await;
    stop_worker(&mut workers, home);
    // An engine being unpacked can't be stopped midway; it ends in moments.
    for _ in 0..50 {
        match gone(root(home)) {
            Err(_) if root(home).exists() => {
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            done => return done,
        }
    }
    gone(root(home))
}

// --- The worker -----------------------------------------------------------

/// How long a model stays in memory after a recording.
#[derive(Clone, Copy, Debug, PartialEq)]
pub(super) enum Unload {
    AfterUse,
    Idle(u64),
    Never,
}
pub(super) const IDLE_MINUTES: &[u64] = &[5, 15, 30, 60];
pub(super) fn unload(home: &Path) -> Unload {
    let config = common::read_config(home).unwrap_or(Value::Null);
    let voice = &config["voice_input"];
    match voice["unload"].as_str() {
        Some("never") => Unload::Never,
        Some("idle") => Unload::Idle(
            voice["idle_minutes"]
                .as_u64()
                .filter(|m| IDLE_MINUTES.contains(m))
                .unwrap_or(30),
        ),
        _ => Unload::AfterUse,
    }
}

struct Worker {
    key: String,
    child: tokio::process::Child,
    io: Io,
    /// Changes with every use, so an idle timer knows it is still idle.
    generation: u64,
    /// When it last answered, or loaded, which an idle wait counts from.
    used: tokio::time::Instant,
    /// vLLM's process group, kept from the start: once vLLM itself has
    /// exited and been reaped, its engine processes still hold the card.
    group: Option<i32>,
}
impl Worker {
    fn new(key: String, child: tokio::process::Child, io: Io, generation: u64) -> Self {
        Self {
            key,
            child,
            io,
            generation,
            used: tokio::time::Instant::now(),
            group: None,
        }
    }
    /// Ends the worker. vLLM runs in a process group of its own, with the
    /// engine processes that hold the graphics card's memory, and they all go.
    fn kill(&mut self) {
        // Signalled once: a group whose processes are all gone may later
        // be another program's.
        #[cfg(unix)]
        if let Some(group) = self.group.take() {
            // SAFETY: a signal to the group this worker started.
            unsafe {
                libc::kill(-group, libc::SIGKILL);
            }
        }
        #[cfg(not(unix))]
        let _ = self.group;
        let _ = self.child.start_kill();
    }
}
/// A worker dropped mid-answer, as when the app that asked goes away, never
/// serves another recording: it could answer with this one's words.
impl Drop for Worker {
    fn drop(&mut self) {
        self.kill();
    }
}
enum Io {
    Lines {
        stdin: tokio::process::ChildStdin,
        stdout: tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    },
    Server {
        url: url::Url,
        key: String,
        /// vLLM's socket, in a folder only this user can open, which goes
        /// with the worker.
        socket: PathBuf,
        _folder: tempfile::TempDir,
    },
}
/// Local runs, and changes to the files they use, one at a time, with the
/// worker each daemon home keeps.
fn pool() -> &'static tokio::sync::Mutex<HashMap<PathBuf, Worker>> {
    static WORKERS: OnceLock<tokio::sync::Mutex<HashMap<PathBuf, Worker>>> = OnceLock::new();
    WORKERS.get_or_init(Default::default)
}
fn key(runtime: &str, id: &str) -> String {
    format!("{runtime}/{id}")
}
fn stop_worker(workers: &mut HashMap<PathBuf, Worker>, home: &Path) -> bool {
    let Some(mut worker) = workers.remove(home) else {
        return false;
    };
    set_loaded(home, None);
    worker.kill();
    let home = home.to_owned();
    tokio::spawn(async move {
        let _ = worker.child.wait().await;
        changed(&home);
    });
    true
}
/// The model in memory now, or loading for a recording, as
/// `runtime/model`. Kept apart from the pool, which a run holds.
pub(super) fn loaded(home: &Path) -> Option<String> {
    in_memory()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(home)
        .cloned()
}
fn set_loaded(home: &Path, key: Option<String>) {
    let mut map = in_memory().lock().unwrap_or_else(|e| e.into_inner());
    match key {
        Some(key) => map.insert(home.to_owned(), key),
        None => map.remove(home),
    };
}
fn in_memory() -> &'static Mutex<HashMap<PathBuf, String>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, String>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
/// Forgets the run's model unless it went back into the pool, also when
/// the run is dropped midway.
struct Run<'a> {
    home: &'a Path,
    kept: bool,
}
impl Drop for Run<'_> {
    fn drop(&mut self) {
        if !self.kept {
            set_loaded(self.home, None);
            changed(self.home);
        }
    }
}

fn spec(home: &Path, runtime: &Runtime, id: &str) -> Result<Value> {
    let build = build(id, &runtime.id)?;
    let dir = model_dir(home, &runtime.id, id);
    if runtime.engine.is_none() {
        return Ok(json!({"kind": build.kind, "folder": dir}));
    }
    let engine = runtime.engine.as_deref().expect("a native runtime");
    let files = build
        .files
        .iter()
        .filter_map(|file| Some((file.role.clone()?, dir.join(&file.name))))
        .collect::<BTreeMap<_, _>>();
    let threads = std::thread::available_parallelism().map_or(2, |n| (n.get() / 2).clamp(1, 8));
    Ok(json!({
        "engine": if engine == "sherpa" { "sherpa" } else { build.kind.as_str() },
        "kind": build.kind,
        "library": library(home, engine, &build.kind)?,
        "files": files,
        "threads": threads,
        "gpu": true,
        // The Neural Engine is whisper.cpp with Core ML, which would fall
        // back to the graphics chip without saying so; this makes it say.
        "coreml": runtime.id == "neural_engine",
    }))
}

fn worker_command(home: &Path, runtime: &Runtime, spec: &Value) -> Result<tokio::process::Command> {
    #[cfg(test)]
    {
        let fake = root(home).join("test-worker.sh");
        if fake.is_file() {
            let mut command = tokio::process::Command::new("/bin/sh");
            command
                .arg(fake)
                .arg(spec.to_string())
                .current_dir(root(home));
            return Ok(command);
        }
    }
    let mut command;
    if let Some(engine) = &runtime.engine {
        command = tokio::process::Command::new(std::env::current_exe()?);
        command
            .arg("voice-worker")
            .arg(spec.to_string())
            .env_clear();
        // whisper.cpp on Linux finds its processor backends beside it.
        let libraries = engine_dir(home, engine)?.join("lib");
        if libraries.is_dir() {
            command.current_dir(&libraries);
            if cfg!(target_os = "linux") {
                command.env("LD_LIBRARY_PATH", &libraries);
            }
        }
    } else {
        let dir = python_dir(home, &runtime.id);
        command = tokio::process::Command::new(dir.join("env/bin/python"));
        command
            .arg("-I")
            .arg(dir.join("voice_mlx.py"))
            .arg(spec.to_string())
            .env_clear()
            .env("HOME", dir.join("home"))
            .env("HF_HUB_OFFLINE", "1")
            .current_dir(dir.join("home"));
    }
    Ok(command)
}

async fn read_line(
    stdout: &mut tokio::io::Lines<BufReader<tokio::process::ChildStdout>>,
    wait: Duration,
    slow: &str,
) -> Result<Value> {
    let line = tokio::time::timeout(wait, stdout.next_line())
        .await
        .map_err(|_| failed(slow))?
        .ok()
        .flatten()
        .ok_or_else(|| failed("The voice engine stopped. This computer may be short of memory."))?;
    serde_json::from_str(&line)
        .map_err(|_| failed("The voice engine gave an answer Hexbot can't read."))
}

async fn start(home: &Path, runtime: &str, id: &str, generation: u64) -> Result<Worker> {
    let rt = self::runtime(runtime)?;
    if rt.id == "vllm" {
        return start_server(home, rt, id, generation).await;
    }
    let spec = spec(home, rt, id)?;
    let mut child = worker_command(home, rt, &spec)?
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        // Its log can repeat what was said, so it is dropped.
        .stderr(Stdio::null())
        .kill_on_drop(true)
        .spawn()
        .map_err(|_| failed("The voice engine could not start."))?;
    let stdin = child.stdin.take().expect("piped");
    let mut stdout = BufReader::new(child.stdout.take().expect("piped")).lines();
    let first = read_line(
        &mut stdout,
        LOAD_WAIT,
        "Loading the model took too long on this computer.",
    )
    .await?;
    if first["ready"] != true {
        let _ = child.start_kill();
        return Err(failed(
            first["error"]
                .as_str()
                .unwrap_or("The model could not be loaded.")
                .to_owned(),
        ));
    }
    Ok(Worker::new(
        key(runtime, id),
        child,
        Io::Lines { stdin, stdout },
        generation,
    ))
}

/// vLLM: a server on a Unix socket in a folder only this user can open,
/// never a port, with a key made for this run, that serves only the
/// downloaded model.
async fn start_server(home: &Path, runtime: &Runtime, id: &str, generation: u64) -> Result<Worker> {
    let dir = python_dir(home, &runtime.id);
    let mut folder = tempfile::Builder::new();
    folder.prefix("hexbot-vllm-");
    // Made owner-only at once, whatever the daemon's umask: no other user
    // may put a socket there before vLLM does.
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        folder.permissions(fs::Permissions::from_mode(0o700));
    }
    // Under /tmp, not the user's temporary folder, which may be long: vLLM's
    // engine sockets are named inside it and a socket's path is short.
    let folder = folder.tempdir_in(if cfg!(unix) {
        Path::new("/tmp").to_owned()
    } else {
        std::env::temp_dir()
    })?;
    let socket = folder.path().join("vllm.sock");
    let secret = format!("hexbot-{}", common::id());
    let mut command = tokio::process::Command::new(dir.join("env/bin/python"));
    command
        .args(["-m", "vllm.entrypoints.openai.api_server", "--model"])
        .arg(model_dir(home, &runtime.id, id))
        .args(["--served-model-name", "voice", "--uds"])
        .arg(&socket)
        .args(["--gpu-memory-utilization", "0.5", "--disable-log-requests"])
        .env("VLLM_API_KEY", &secret)
        // vLLM's engine talks to its server over sockets of its own, which
        // would otherwise be in the shared temporary folder without a key.
        .env("VLLM_RPC_BASE_PATH", folder.path())
        .env("TMPDIR", folder.path())
        .env("HOME", dir.join("home"))
        .env("HF_HUB_OFFLINE", "1")
        .env("VLLM_NO_USAGE_STATS", "1")
        .env("DO_NOT_TRACK", "1")
        .current_dir(dir.join("home"))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    command.process_group(0);
    let child = command
        .spawn()
        .map_err(|_| failed("vLLM could not start."))?;
    let group = child.id().map(|pid| pid as i32);
    // Dropped on any failure below, which stops what vLLM started.
    let mut worker = Worker::new(
        key(&runtime.id, id),
        child,
        Io::Server {
            url: url::Url::parse("http://localhost/v1/audio/transcriptions")
                .expect("a local address"),
            key: secret.clone(),
            socket: socket.clone(),
            _folder: folder,
        },
        generation,
    );
    worker.group = group;
    let http = crate::http::socket_client(&socket, 5).map_err(|e| failed(e.to_string()))?;
    let deadline = tokio::time::Instant::now() + LOAD_WAIT;
    loop {
        if let Ok(Some(_)) = worker.child.try_wait() {
            return Err(failed(
                "vLLM stopped while it loaded the model. The graphics card may be short of memory.",
            ));
        }
        if http
            .get("http://localhost/v1/models")
            .bearer_auth(&secret)
            .send()
            .await
            .is_ok_and(|r| r.status().is_success())
        {
            worker.used = tokio::time::Instant::now();
            return Ok(worker);
        }
        if tokio::time::Instant::now() > deadline {
            worker.kill();
            return Err(failed("vLLM took too long to load the model."));
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

async fn ask(worker: &mut Worker, piece: &[i16]) -> Result<String> {
    match &mut worker.io {
        Io::Lines { stdin, stdout } => {
            let pcm = piece
                .iter()
                .flat_map(|s| s.to_le_bytes())
                .collect::<Vec<_>>();
            let line = format!(
                "{}\n",
                json!({"pcm": base64::engine::general_purpose::STANDARD.encode(pcm)})
            );
            stdin.write_all(line.as_bytes()).await.map_err(|_| {
                failed("The voice engine stopped. This computer may be short of memory.")
            })?;
            stdin.flush().await?;
            let answer = read_line(
                stdout,
                RUN_WAIT,
                "Transcribing took too long on this computer.",
            )
            .await?;
            match answer["text"].as_str() {
                Some(text) => Ok(text.to_owned()),
                None => Err(failed(
                    answer["error"]
                        .as_str()
                        .unwrap_or("The voice engine could not transcribe this.")
                        .to_owned(),
                )),
            }
        }
        Io::Server {
            url, key, socket, ..
        } => {
            send(
                Request {
                    name: "vLLM".into(),
                    url: url.clone(),
                    auth: Some(("authorization", format!("Bearer {key}"))),
                    fields: vec![("model".into(), "voice".into())],
                    socket: Some(socket.clone()),
                },
                piece,
            )
            .await
        }
    }
}

fn generations() -> &'static Mutex<HashMap<PathBuf, u64>> {
    static MAP: OnceLock<Mutex<HashMap<PathBuf, u64>>> = OnceLock::new();
    MAP.get_or_init(Default::default)
}
fn next_generation(home: &Path) -> u64 {
    let mut map = generations().lock().unwrap_or_else(|e| e.into_inner());
    let next = map.get(home).copied().unwrap_or(0) + 1;
    map.insert(home.to_owned(), next);
    next
}

/// Transcribes the pieces with the model in the runtime, starting a worker
/// when the one running has another model, and keeping it afterwards as
/// long as the user chose.
pub(super) async fn transcribe(
    home: &Path,
    runtime: &str,
    id: &str,
    pieces: &[&[i16]],
) -> Result<Vec<String>> {
    let mut workers = pool().lock().await;
    if !ready(home, runtime, id) {
        return Err(super::not_ready(home, id, runtime));
    }
    let generation = next_generation(home);
    if workers.get(home).is_some_and(|w| w.key != key(runtime, id)) {
        stop_worker(&mut workers, home);
    }
    set_loaded(home, Some(key(runtime, id)));
    let mut run = Run { home, kept: false };
    // The worker is out of the pool while it answers, and goes back only
    // once it has: if this is dropped midway, so is the worker.
    let mut started = false;
    let result: Result<Vec<String>> = async {
        let mut worker = match workers.remove(home) {
            Some(worker) => worker,
            None => {
                started = true;
                start(home, runtime, id, generation).await?
            }
        };
        worker.generation = generation;
        let mut out = vec![];
        for piece in pieces {
            out.push(ask(&mut worker, piece).await?);
        }
        worker.used = tokio::time::Instant::now();
        workers.insert(home.to_owned(), worker);
        Ok(out)
    }
    .await;
    // A worker that failed is gone, and starts again next time.
    run.kept = result.is_ok();
    drop(run);
    if started && result.is_ok() {
        changed(home);
    }
    let out = result?;
    match unload(home) {
        Unload::AfterUse => {
            stop_worker(&mut workers, home);
        }
        Unload::Idle(_) => idle_timer(home, generation, tokio::time::Instant::now()),
        Unload::Never => {}
    }
    Ok(out)
}

/// Unloads the worker once it has gone unused for as long as the user
/// chose, counted from `since`, its last use, as they choose it now: a
/// longer or shorter wait chosen since counts, and Always or After each use
/// ends this timer.
fn idle_timer(home: &Path, generation: u64, since: tokio::time::Instant) {
    let home = home.to_owned();
    tokio::spawn(async move {
        loop {
            let Unload::Idle(minutes) = unload(&home) else {
                return;
            };
            let until = since + Duration::from_secs(minutes * 60);
            if tokio::time::Instant::now() >= until {
                break;
            }
            tokio::time::sleep_until(until).await;
        }
        let mut workers = pool().lock().await;
        // A longer wait may have been chosen while this took the pool.
        let due = match unload(&home) {
            Unload::Idle(minutes) => {
                tokio::time::Instant::now() >= since + Duration::from_secs(minutes * 60)
            }
            _ => false,
        };
        if due
            && workers
                .get(&home)
                .is_some_and(|w| w.generation == generation)
        {
            stop_worker(&mut workers, &home);
        }
    });
}

/// Loads the chosen model now, when the user keeps it in memory always. What
/// is chosen is read once this holds the pool, so a choice made since wins.
pub(super) fn preload(home: &Path) {
    preload_if(home, None);
}
/// Preloads only when `only` is still the choice once this holds the pool,
/// as for a download that finished: another model chosen since stays as
/// the user left it.
fn preload_if(home: &Path, only: Option<(String, String)>) {
    let home = home.to_owned();
    tokio::spawn(async move {
        let mut workers = pool().lock().await;
        let Some((runtime, id)) = super::chosen_model(&home) else {
            return;
        };
        if only.is_some_and(|only| only != (runtime.clone(), id.clone()))
            || unload(&home) != Unload::Never
            || !ready(&home, &runtime, &id)
            || runs_here(&id, &runtime).is_err()
            || workers
                .get(&home)
                .is_some_and(|w| w.key == key(&runtime, &id))
        {
            return;
        }
        stop_worker(&mut workers, &home);
        match start(&home, &runtime, &id, next_generation(&home)).await {
            Ok(worker) => {
                set_loaded(&home, Some(worker.key.clone()));
                workers.insert(home.clone(), worker);
                changed(&home);
            }
            Err(error) => eprintln!("Voice could not load its model: {}", error.message),
        }
    });
}

/// After the choice or how long a model stays in memory changed: a model in
/// memory that is no longer the one chosen lets go of its memory now,
/// whatever the user keeps, after any recording it is transcribing; the one
/// chosen follows the new rule at once.
pub(super) async fn settle(home: &Path) {
    {
        let mut workers = pool().lock().await;
        let wanted = super::chosen_model(home).map(|(runtime, id)| key(&runtime, &id));
        if let Some(worker) = workers.get(home) {
            let (generation, used) = (worker.generation, worker.used);
            if Some(&worker.key) != wanted.as_ref() {
                stop_worker(&mut workers, home);
            } else {
                match unload(home) {
                    Unload::AfterUse => {
                        stop_worker(&mut workers, home);
                    }
                    Unload::Idle(_) => idle_timer(home, generation, used),
                    Unload::Never => {}
                }
            }
        }
    }
    preload(home);
}

/// Frees the memory the model holds now.
pub(super) async fn release(home: &Path) -> bool {
    let mut workers = pool().lock().await;
    stop_worker(&mut workers, home)
}

/// Stops downloads and the worker as the daemon stops.
pub fn stop(home: &Path) {
    if let Some(task) = with_downloads(|map| map.remove(home)).and_then(|d| d.task) {
        task.abort();
    }
    // A worker in use is the run's, which ends with the daemon's tasks.
    if let Ok(mut workers) = pool().try_lock() {
        workers.remove(home);
    }
    set_loaded(home, None);
}

// --- Events ---------------------------------------------------------------

fn hubs() -> &'static Mutex<HashMap<PathBuf, EventHub>> {
    static HUBS: OnceLock<Mutex<HashMap<PathBuf, EventHub>>> = OnceLock::new();
    HUBS.get_or_init(Default::default)
}
pub(super) fn attach_events(home: &Path, events: EventHub) {
    hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .insert(home.to_owned(), events);
}
/// Tells every open Voice page to read its status again: a download ended,
/// or a model came into memory or left it.
pub(super) fn changed(home: &Path) {
    let Some(events) = hubs()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get(home)
        .cloned()
    else {
        return;
    };
    let users = crate::db::open(home)
        .and_then(|conn| common::rows(&conn, "SELECT id FROM users", &[]))
        .unwrap_or_default();
    for user in users {
        if let Some(id) = user["id"].as_str() {
            events.emit(id, None, "hexbot.voice.changed", json!({}));
        }
    }
}
