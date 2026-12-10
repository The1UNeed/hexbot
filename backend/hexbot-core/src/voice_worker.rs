//! The voice worker: `hexbot voice-worker SPEC`, a child of the daemon that
//! keeps one local model in memory and transcribes what it is sent.
//!
//! It loads the pinned engine library Voice downloaded (sherpa-onnx's C API,
//! or whisper.cpp, which also runs Parakeet) and talks to the daemon over
//! its standard input and output, one line of JSON each way. It opens no
//! port, so nothing else on the computer can reach the model. The daemon
//! decides how long it lives; closing its input ends it.
//!
//! Protocol: once the model is loaded the worker writes `{"ready":true}`, or
//! `{"error":…}` and exits. Each request is `{"pcm":BASE64}`, 16 kHz mono
//! 16-bit little-endian samples, and each answer `{"text":…}` or
//! `{"error":…}`. Engine libraries print to standard output at times, so the
//! protocol keeps the real one and the libraries' output goes to stderr.
use base64::Engine as _;
use serde_json::{Value, json};
use std::{
    ffi::{CStr, CString, c_char, c_float, c_int, c_void},
    io::{BufRead, Write},
    path::Path,
    sync::atomic::{AtomicBool, Ordering},
};

/// The C layouts below are those of the pinned engines in `voice.json`
/// (sherpa-onnx 2.0.3 and whisper.cpp b5907), on 64-bit Unix. A new engine
/// version means checking them again against its headers.
pub fn run(args: &[String]) -> crate::Result<()> {
    let spec: Value = args
        .first()
        .and_then(|spec| serde_json::from_str(spec).ok())
        .ok_or_else(|| crate::Error::new(4200, "voice-worker takes one JSON argument"))?;
    let mut out = protocol_output()?;
    let engine = match Engine::load(&spec) {
        Ok(engine) => engine,
        Err(error) => {
            let _ = writeln!(out, "{}", json!({"error": error}));
            std::process::exit(1);
        }
    };
    writeln!(out, "{}", json!({"ready": true}))?;
    out.flush()?;
    let stdin = std::io::stdin();
    for line in stdin.lock().lines() {
        let line = line?;
        if line.trim().is_empty() {
            continue;
        }
        let answer = match request(&line) {
            Ok(samples) => match engine.transcribe(&samples) {
                Ok(text) => json!({"text": text.trim()}),
                Err(error) => json!({"error": error}),
            },
            Err(error) => json!({"error": error}),
        };
        writeln!(out, "{answer}")?;
        out.flush()?;
    }
    Ok(())
}

fn request(line: &str) -> Result<Vec<f32>, String> {
    let value: Value = serde_json::from_str(line).map_err(|_| "bad request".to_owned())?;
    let pcm = base64::engine::general_purpose::STANDARD
        .decode(value["pcm"].as_str().ok_or("bad request")?)
        .map_err(|_| "bad request".to_owned())?;
    Ok(pcm
        .chunks_exact(2)
        .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0)
        .collect())
}

/// The real standard output, for the protocol alone. Whatever the engine
/// libraries print to standard output lands in stderr instead.
#[cfg(unix)]
fn protocol_output() -> crate::Result<std::fs::File> {
    use std::os::fd::FromRawFd;
    // SAFETY: plain descriptor calls on this process's own descriptors.
    unsafe {
        let saved = libc::dup(1);
        if saved < 0 || libc::dup2(2, 1) < 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        Ok(std::fs::File::from_raw_fd(saved))
    }
}
#[cfg(not(unix))]
fn protocol_output() -> crate::Result<std::fs::File> {
    Err(crate::Error::new(
        4209,
        "The voice worker needs a Unix system.",
    ))
}

// --- Loading a library ----------------------------------------------------

struct Library(*mut c_void);
impl Library {
    #[cfg(unix)]
    fn open(path: &str) -> Result<Self, String> {
        let name = CString::new(path).map_err(|_| "bad library path".to_owned())?;
        // SAFETY: dlopen with a valid C string; the handle is kept for the
        // life of the process, so no symbol outlives it.
        let handle = unsafe { libc::dlopen(name.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
        if handle.is_null() {
            return Err("The voice engine could not be loaded.".into());
        }
        Ok(Self(handle))
    }
    #[cfg(not(unix))]
    fn open(_: &str) -> Result<Self, String> {
        Err("The voice engine needs a Unix system.".into())
    }
    /// # Safety
    /// `T` must be the function pointer type of the C symbol `name`.
    #[cfg(unix)]
    unsafe fn get<T: Copy>(&self, name: &str) -> Result<T, String> {
        let symbol = CString::new(name).expect("symbol names have no NUL");
        // SAFETY: dlsym on a live handle; the caller vouches for the type.
        let found = unsafe { libc::dlsym(self.0, symbol.as_ptr()) };
        if found.is_null() {
            return Err(format!("The voice engine has no {name}."));
        }
        // SAFETY: a function pointer is pointer-sized on every Unix target.
        Ok(unsafe { std::mem::transmute_copy(&found) })
    }
    #[cfg(not(unix))]
    unsafe fn get<T: Copy>(&self, _: &str) -> Result<T, String> {
        Err("The voice engine needs a Unix system.".into())
    }
}

fn path(spec: &Value, key: &str) -> Result<CString, String> {
    spec["files"][key]
        .as_str()
        .and_then(|path| CString::new(path).ok())
        .ok_or_else(|| format!("missing model file: {key}"))
}

enum Engine {
    Sherpa(Sherpa),
    Whisper(Whisper),
    Parakeet(Parakeet),
}
impl Engine {
    fn load(spec: &Value) -> Result<Self, String> {
        let library = spec["library"].as_str().ok_or("missing engine library")?;
        let threads = spec["threads"].as_i64().unwrap_or(2).clamp(1, 16) as c_int;
        let gpu = spec["gpu"].as_bool().unwrap_or(true);
        if matches!(spec["engine"].as_str(), Some("whisper" | "parakeet")) {
            load_backends(Path::new(library))?;
        }
        let library = Library::open(library)?;
        match spec["engine"].as_str() {
            Some("sherpa") => Sherpa::load(library, spec, threads).map(Self::Sherpa),
            Some("whisper") => {
                let coreml = spec["coreml"].as_bool().unwrap_or(false);
                Whisper::load(library, spec, threads, gpu, coreml).map(Self::Whisper)
            }
            Some("parakeet") => Parakeet::load(library, spec, threads, gpu).map(Self::Parakeet),
            _ => Err("unknown voice engine".into()),
        }
    }
    fn transcribe(&self, samples: &[f32]) -> Result<String, String> {
        if samples.is_empty() {
            return Ok(String::new());
        }
        match self {
            Self::Sherpa(engine) => engine.transcribe(samples),
            Self::Whisper(engine) => engine.transcribe(samples),
            Self::Parakeet(engine) => engine.transcribe(samples),
        }
    }
}

/// whisper.cpp's Linux builds keep the processor's code in libraries of its
/// own beside `libggml.so`, which ggml finds only when asked to look, as
/// whisper.cpp's own programs do. Without them it has no device and aborts.
/// The Mac framework has everything built in and no `libggml.so`.
fn load_backends(library: &Path) -> Result<(), String> {
    let Some(dir) = library.parent() else {
        return Ok(());
    };
    let ggml = dir.join("libggml.so");
    if !ggml.is_file() {
        return Ok(());
    }
    let ggml = Library::open(&ggml.to_string_lossy())?;
    let folder = CString::new(dir.to_string_lossy().as_bytes()).map_err(|_| "bad library path")?;
    // SAFETY: the C signatures of these symbols in ggml-backend.h; the
    // handle stays open for the life of the process.
    unsafe {
        let load: unsafe extern "C" fn(*const c_char) =
            ggml.get("ggml_backend_load_all_from_path")?;
        load(folder.as_ptr());
        let count: unsafe extern "C" fn() -> usize = ggml.get("ggml_backend_dev_count")?;
        if count() == 0 {
            return Err("The voice engine found nothing on this computer to run on.".into());
        }
    }
    Ok(())
}

fn text(ptr: *const c_char) -> String {
    if ptr.is_null() {
        return String::new();
    }
    // SAFETY: the engines return NUL-terminated strings they own.
    unsafe { CStr::from_ptr(ptr) }
        .to_string_lossy()
        .into_owned()
}

// --- sherpa-onnx ----------------------------------------------------------

/// `SherpaOnnxOfflineRecognizerConfig`: 624 bytes, and zero means each
/// field's default, so only the fields set here are named, by offset.
const SHERPA_CONFIG: usize = 624;
mod sherpa_at {
    pub const SAMPLE_RATE: usize = 0;
    pub const FEATURE_DIM: usize = 4;
    pub const TRANSDUCER_ENCODER: usize = 8;
    pub const TRANSDUCER_DECODER: usize = 16;
    pub const TRANSDUCER_JOINER: usize = 24;
    pub const WHISPER_ENCODER: usize = 48;
    pub const WHISPER_DECODER: usize = 56;
    pub const WHISPER_LANGUAGE: usize = 64;
    pub const WHISPER_TASK: usize = 72;
    pub const TOKENS: usize = 104;
    pub const NUM_THREADS: usize = 112;
    pub const PROVIDER: usize = 120;
    pub const MODEL_TYPE: usize = 128;
    pub const SENSE_VOICE_MODEL: usize = 160;
    pub const SENSE_VOICE_LANGUAGE: usize = 168;
    pub const SENSE_VOICE_ITN: usize = 176;
    pub const MOONSHINE_PREPROCESSOR: usize = 184;
    pub const MOONSHINE_ENCODER: usize = 192;
    pub const MOONSHINE_UNCACHED: usize = 200;
    pub const MOONSHINE_CACHED: usize = 208;
    pub const DECODING_METHOD: usize = 528;
}

#[repr(C, align(8))]
struct SherpaConfig([u8; SHERPA_CONFIG]);
impl SherpaConfig {
    fn put<T: Copy>(&mut self, at: usize, value: T) {
        assert!(at + std::mem::size_of::<T>() <= SHERPA_CONFIG);
        // SAFETY: in bounds, checked above; unaligned writes are allowed.
        unsafe { std::ptr::write_unaligned(self.0.as_mut_ptr().add(at).cast::<T>(), value) }
    }
}

type SherpaCreate = unsafe extern "C" fn(*const SherpaConfig) -> *mut c_void;
type SherpaStream = unsafe extern "C" fn(*const c_void) -> *mut c_void;
type SherpaAccept = unsafe extern "C" fn(*mut c_void, c_int, *const c_float, c_int);
type SherpaDecode = unsafe extern "C" fn(*const c_void, *mut c_void);
type SherpaResult = unsafe extern "C" fn(*const c_void) -> *const *const c_char;
type SherpaFree = unsafe extern "C" fn(*const c_void);

struct Sherpa {
    _library: Library,
    /// The strings the config points at, kept alive with the recognizer.
    _strings: Vec<CString>,
    recognizer: *mut c_void,
    stream: SherpaStream,
    accept: SherpaAccept,
    decode: SherpaDecode,
    result: SherpaResult,
    free_result: SherpaFree,
    free_stream: SherpaFree,
}
impl Sherpa {
    fn load(library: Library, spec: &Value, threads: c_int) -> Result<Self, String> {
        use sherpa_at::*;
        let mut config = SherpaConfig([0; SHERPA_CONFIG]);
        let mut strings = vec![];
        let mut text = |config: &mut SherpaConfig, at: usize, value: CString| {
            config.put(at, value.as_ptr());
            strings.push(value);
        };
        config.put(SAMPLE_RATE, 16_000i32);
        config.put(FEATURE_DIM, 80i32);
        config.put(NUM_THREADS, threads);
        text(&mut config, PROVIDER, c"cpu".to_owned());
        text(&mut config, DECODING_METHOD, c"greedy_search".to_owned());
        if spec["files"]["tokens"].is_string() {
            text(&mut config, TOKENS, path(spec, "tokens")?);
        }
        match spec["kind"].as_str() {
            Some("nemo_transducer") => {
                text(&mut config, TRANSDUCER_ENCODER, path(spec, "encoder")?);
                text(&mut config, TRANSDUCER_DECODER, path(spec, "decoder")?);
                text(&mut config, TRANSDUCER_JOINER, path(spec, "joiner")?);
                text(&mut config, MODEL_TYPE, c"nemo_transducer".to_owned());
            }
            Some("whisper") => {
                text(&mut config, WHISPER_ENCODER, path(spec, "encoder")?);
                text(&mut config, WHISPER_DECODER, path(spec, "decoder")?);
                // An empty language detects it.
                text(&mut config, WHISPER_LANGUAGE, c"".to_owned());
                text(&mut config, WHISPER_TASK, c"transcribe".to_owned());
            }
            Some("sense_voice") => {
                text(&mut config, SENSE_VOICE_MODEL, path(spec, "model")?);
                text(&mut config, SENSE_VOICE_LANGUAGE, c"auto".to_owned());
                config.put(SENSE_VOICE_ITN, 1i32);
            }
            Some("moonshine") => {
                text(
                    &mut config,
                    MOONSHINE_PREPROCESSOR,
                    path(spec, "preprocessor")?,
                );
                text(&mut config, MOONSHINE_ENCODER, path(spec, "encoder")?);
                text(
                    &mut config,
                    MOONSHINE_UNCACHED,
                    path(spec, "uncached_decoder")?,
                );
                text(&mut config, MOONSHINE_CACHED, path(spec, "cached_decoder")?);
            }
            _ => return Err("unknown model type".into()),
        }
        // SAFETY: each type below is the C signature of its symbol in
        // sherpa-onnx's c-api.h.
        let create: SherpaCreate = unsafe { library.get("SherpaOnnxCreateOfflineRecognizer")? };
        let recognizer = unsafe { create(&config) };
        if recognizer.is_null() {
            return Err("The model could not be loaded.".into());
        }
        Ok(Self {
            stream: unsafe { library.get("SherpaOnnxCreateOfflineStream")? },
            accept: unsafe { library.get("SherpaOnnxAcceptWaveformOffline")? },
            decode: unsafe { library.get("SherpaOnnxDecodeOfflineStream")? },
            result: unsafe { library.get("SherpaOnnxGetOfflineStreamResult")? },
            free_result: unsafe { library.get("SherpaOnnxDestroyOfflineRecognizerResult")? },
            free_stream: unsafe { library.get("SherpaOnnxDestroyOfflineStream")? },
            _library: library,
            _strings: strings,
            recognizer,
        })
    }
    fn transcribe(&self, samples: &[f32]) -> Result<String, String> {
        // SAFETY: the recognizer lives as long as `self`; each stream and
        // result is freed before this returns.
        unsafe {
            let stream = (self.stream)(self.recognizer);
            if stream.is_null() {
                return Err("The voice engine stopped.".into());
            }
            (self.accept)(stream, 16_000, samples.as_ptr(), samples.len() as c_int);
            (self.decode)(self.recognizer, stream);
            let result = (self.result)(stream);
            // The result's first field is its text.
            let said = if result.is_null() {
                String::new()
            } else {
                text(*result)
            };
            if !result.is_null() {
                (self.free_result)(result.cast());
            }
            (self.free_stream)(stream);
            Ok(said)
        }
    }
}

// --- whisper.cpp ----------------------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct WhisperAheads {
    n_heads: usize,
    heads: *const c_void,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct WhisperContextParams {
    use_gpu: bool,
    flash_attn: bool,
    gpu_device: c_int,
    dtw_token_timestamps: bool,
    dtw_aheads_preset: c_int,
    dtw_n_top: c_int,
    dtw_aheads: WhisperAheads,
    dtw_mem_size: usize,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct WhisperVadParams {
    threshold: c_float,
    min_speech_duration_ms: c_int,
    min_silence_duration_ms: c_int,
    max_speech_duration_s: c_float,
    speech_pad_ms: c_int,
    samples_overlap: c_float,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct WhisperFullParams {
    strategy: c_int,
    n_threads: c_int,
    n_max_text_ctx: c_int,
    offset_ms: c_int,
    duration_ms: c_int,
    translate: bool,
    no_context: bool,
    no_timestamps: bool,
    single_segment: bool,
    print_special: bool,
    print_progress: bool,
    print_realtime: bool,
    print_timestamps: bool,
    token_timestamps: bool,
    thold_pt: c_float,
    thold_ptsum: c_float,
    max_len: c_int,
    split_on_word: bool,
    max_tokens: c_int,
    debug_mode: bool,
    audio_ctx: c_int,
    tdrz_enable: bool,
    suppress_regex: *const c_char,
    initial_prompt: *const c_char,
    carry_initial_prompt: bool,
    prompt_tokens: *const c_int,
    prompt_n_tokens: c_int,
    language: *const c_char,
    detect_language: bool,
    suppress_blank: bool,
    suppress_nst: bool,
    temperature: c_float,
    max_initial_ts: c_float,
    length_penalty: c_float,
    temperature_inc: c_float,
    entropy_thold: c_float,
    logprob_thold: c_float,
    no_speech_thold: c_float,
    greedy_best_of: c_int,
    beam_size: c_int,
    beam_patience: c_float,
    new_segment_callback: *const c_void,
    new_segment_callback_user_data: *mut c_void,
    progress_callback: *const c_void,
    progress_callback_user_data: *mut c_void,
    encoder_begin_callback: *const c_void,
    encoder_begin_callback_user_data: *mut c_void,
    abort_callback: *const c_void,
    abort_callback_user_data: *mut c_void,
    logits_filter_callback: *const c_void,
    logits_filter_callback_user_data: *mut c_void,
    grammar_rules: *const c_void,
    n_grammar_rules: usize,
    i_start_rule: usize,
    grammar_penalty: c_float,
    vad: bool,
    vad_model_path: *const c_char,
    vad_params: WhisperVadParams,
}
const _: () = assert!(std::mem::size_of::<WhisperContextParams>() == 48);
const _: () = assert!(std::mem::size_of::<WhisperFullParams>() == 304);
const _: () = assert!(std::mem::offset_of!(WhisperFullParams, language) == 104);
const _: () = assert!(std::mem::offset_of!(WhisperFullParams, vad_params) == 280);

type Log = unsafe extern "C" fn(c_int, *const c_char, *mut c_void);
type LogSet = unsafe extern "C" fn(Option<Log>, *mut c_void);
unsafe extern "C" fn quiet(_: c_int, _: *const c_char, _: *mut c_void) {}

/// whisper.cpp logs this exact line once the Neural Engine's model is in
/// (b5907, `whisper_init_state`), and otherwise carries on without it. The
/// whole line is compared, as other lines carry the model's path. The log is
/// read for that line alone; the rest stays unprinted.
const COREML_LINE: &str = "whisper_init_state: Core ML model loaded";
static COREML_LOADED: AtomicBool = AtomicBool::new(false);
unsafe extern "C" fn watch_coreml(_: c_int, text: *const c_char, _: *mut c_void) {
    if !text.is_null()
        // SAFETY: whisper.cpp logs NUL-terminated strings.
        && unsafe { CStr::from_ptr(text) }.to_bytes().trim_ascii_end() == COREML_LINE.as_bytes()
    {
        COREML_LOADED.store(true, Ordering::SeqCst);
    }
}

type WhisperContextDefaults = unsafe extern "C" fn() -> WhisperContextParams;
type WhisperInit = unsafe extern "C" fn(*const c_char, WhisperContextParams) -> *mut c_void;
type WhisperFullDefaults = unsafe extern "C" fn(c_int) -> WhisperFullParams;
type WhisperFull =
    unsafe extern "C" fn(*mut c_void, WhisperFullParams, *const c_float, c_int) -> c_int;
type Segments = unsafe extern "C" fn(*mut c_void) -> c_int;
type SegmentText = unsafe extern "C" fn(*mut c_void, c_int) -> *const c_char;

struct Whisper {
    _library: Library,
    context: *mut c_void,
    params: WhisperFullParams,
    full: WhisperFull,
    segments: Segments,
    segment: SegmentText,
}
impl Whisper {
    fn load(
        library: Library,
        spec: &Value,
        threads: c_int,
        gpu: bool,
        coreml: bool,
    ) -> Result<Self, String> {
        let model = path(spec, "model")?;
        // SAFETY: each type is the C signature of its symbol in whisper.h.
        unsafe {
            let log: LogSet = library.get("whisper_log_set")?;
            log(
                Some(if coreml { watch_coreml } else { quiet }),
                std::ptr::null_mut(),
            );
            let defaults: WhisperContextDefaults = library.get("whisper_context_default_params")?;
            let mut context_params = defaults();
            context_params.use_gpu = gpu;
            context_params.flash_attn = gpu;
            let init: WhisperInit = library.get("whisper_init_from_file_with_params")?;
            let context = init(model.as_ptr(), context_params);
            if context.is_null() {
                return Err("The model could not be loaded.".into());
            }
            log(Some(quiet), std::ptr::null_mut());
            if coreml && !COREML_LOADED.load(Ordering::SeqCst) {
                return Err(
                    "The Neural Engine could not load this model. Delete it and download it again."
                        .into(),
                );
            }
            let defaults: WhisperFullDefaults = library.get("whisper_full_default_params")?;
            // Greedy decoding, the way the other engines decode.
            let mut params = defaults(0);
            params.n_threads = threads;
            params.no_timestamps = true;
            params.print_progress = false;
            params.print_realtime = false;
            params.print_timestamps = false;
            params.print_special = false;
            params.suppress_nst = true;
            // "auto" detects the language; detect_language would stop there.
            params.language = c"auto".as_ptr();
            params.detect_language = false;
            Ok(Self {
                full: library.get("whisper_full")?,
                segments: library.get("whisper_full_n_segments")?,
                segment: library.get("whisper_full_get_segment_text")?,
                _library: library,
                context,
                params,
            })
        }
    }
    fn transcribe(&self, samples: &[f32]) -> Result<String, String> {
        // SAFETY: the context lives as long as `self`, and the parameters
        // point only at static strings.
        unsafe {
            if (self.full)(
                self.context,
                self.params,
                samples.as_ptr(),
                samples.len() as c_int,
            ) != 0
            {
                return Err("The voice engine could not transcribe this.".into());
            }
            let n = (self.segments)(self.context);
            Ok((0..n)
                .map(|i| text((self.segment)(self.context, i)))
                .collect::<String>())
        }
    }
}

// --- Parakeet in whisper.cpp ---------------------------------------------

#[repr(C)]
#[derive(Clone, Copy)]
struct ParakeetContextParams {
    use_gpu: bool,
    gpu_device: c_int,
}
#[repr(C)]
#[derive(Clone, Copy)]
struct ParakeetFullParams {
    strategy: c_int,
    n_threads: c_int,
    offset_ms: c_int,
    duration_ms: c_int,
    no_context: bool,
    audio_ctx: c_int,
    new_segment_callback: *const c_void,
    new_segment_callback_user_data: *mut c_void,
    new_token_callback: *const c_void,
    new_token_callback_user_data: *mut c_void,
    progress_callback: *const c_void,
    progress_callback_user_data: *mut c_void,
    encoder_begin_callback: *const c_void,
    encoder_begin_callback_user_data: *mut c_void,
    abort_callback: *const c_void,
    abort_callback_user_data: *mut c_void,
}
const _: () = assert!(std::mem::size_of::<ParakeetContextParams>() == 8);
const _: () = assert!(std::mem::size_of::<ParakeetFullParams>() == 104);

type ParakeetContextDefaults = unsafe extern "C" fn() -> ParakeetContextParams;
type ParakeetInit = unsafe extern "C" fn(*const c_char, ParakeetContextParams) -> *mut c_void;
type ParakeetFullDefaults = unsafe extern "C" fn(c_int) -> ParakeetFullParams;
type ParakeetFull =
    unsafe extern "C" fn(*mut c_void, ParakeetFullParams, *const c_float, c_int) -> c_int;

struct Parakeet {
    _library: Library,
    context: *mut c_void,
    params: ParakeetFullParams,
    full: ParakeetFull,
    segments: Segments,
    segment: SegmentText,
}
impl Parakeet {
    fn load(library: Library, spec: &Value, threads: c_int, gpu: bool) -> Result<Self, String> {
        let model = path(spec, "model")?;
        // SAFETY: each type is the C signature of its symbol in parakeet.h.
        unsafe {
            if let Ok(log) = library.get::<LogSet>("parakeet_log_set") {
                log(Some(quiet), std::ptr::null_mut());
            }
            let defaults: ParakeetContextDefaults =
                library.get("parakeet_context_default_params")?;
            let mut context_params = defaults();
            context_params.use_gpu = gpu;
            let init: ParakeetInit = library.get("parakeet_init_from_file_with_params")?;
            let context = init(model.as_ptr(), context_params);
            if context.is_null() {
                return Err("The model could not be loaded.".into());
            }
            let defaults: ParakeetFullDefaults = library.get("parakeet_full_default_params")?;
            let mut params = defaults(0);
            params.n_threads = threads;
            Ok(Self {
                full: library.get("parakeet_full")?,
                segments: library.get("parakeet_full_n_segments")?,
                segment: library.get("parakeet_full_get_segment_text")?,
                _library: library,
                context,
                params,
            })
        }
    }
    fn transcribe(&self, samples: &[f32]) -> Result<String, String> {
        // SAFETY: the context lives as long as `self`.
        unsafe {
            if (self.full)(
                self.context,
                self.params,
                samples.as_ptr(),
                samples.len() as c_int,
            ) != 0
            {
                return Err("The voice engine could not transcribe this.".into());
            }
            let n = (self.segments)(self.context);
            Ok((0..n)
                .map(|i| text((self.segment)(self.context, i)))
                .collect::<Vec<_>>()
                .join(" "))
        }
    }
}
