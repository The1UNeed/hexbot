use super::*;
use crate::{db, plugins};
use axum::{
    Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::post,
};
use std::{
    fs,
    sync::{Arc, Mutex},
};

fn fixture() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','admin',0); INSERT INTO bots(name,owner_id) VALUES ('owl','alice');").unwrap();
    fs::create_dir_all(home.path().join("profiles/owl")).unwrap();
    home
}
async fn rpc(home: &Path, method: &str, p: Value) -> Result<Value> {
    call(home, "alice", method, &p)
        .await
        .expect("recognized method")
}
fn pick(home: &Path, provider: &str) {
    common::update_config(home, |config| {
        config["voice_input"] = json!({"provider": provider});
        Ok(())
    })
    .unwrap();
}
fn loud(samples: usize) -> Vec<i16> {
    (0..samples)
        .map(|i| if i % 40 < 20 { 4000 } else { -4000 })
        .collect()
}
fn encoded(samples: &[i16]) -> Value {
    json!({"audio": base64::engine::general_purpose::STANDARD.encode(wav(samples))})
}

#[derive(Default)]
struct Seen {
    calls: Vec<(HeaderMap, Vec<u8>)>,
}
type Shared = Arc<Mutex<Seen>>;
/// A transcription server at `/v1`, one that redirects to it at `/moved`,
/// and one that repeats the key in a refusal at `/refuse`.
async fn server() -> (String, Shared) {
    let seen = Shared::default();
    let app = Router::new()
        .route(
            "/v1/audio/transcriptions",
            post(
                |State(seen): State<Shared>, headers: HeaderMap, body: Bytes| async move {
                    seen.lock().unwrap().calls.push((headers, body.to_vec()));
                    axum::Json(json!({"text": "  Hello there.  "}))
                },
            ),
        )
        .route(
            "/moved/audio/transcriptions",
            post(|| async {
                (
                    StatusCode::TEMPORARY_REDIRECT,
                    [("location", "/v1/audio/transcriptions")],
                )
                    .into_response()
            }),
        )
        .route(
            "/refuse/audio/transcriptions",
            post(|headers: HeaderMap| async move {
                let key = headers["authorization"].to_str().unwrap().to_owned();
                (StatusCode::UNAUTHORIZED, key)
            }),
        )
        .with_state(seen.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (base, seen)
}
fn own_server(home: &Path, url: &str) {
    fs::write(
        home.join(".env"),
        format!("{SERVER_URL}={url}\n{SERVER_MODEL}=speech\n{SERVER_KEY}=sk-voice-secret\n"),
    )
    .unwrap();
    pick(home, "server");
}

#[test]
fn long_audio_is_cut_at_pauses_and_loses_nothing() {
    let mut audio = loud(70 * RATE);
    // Half-second pauses at 24 and 49 seconds.
    for second in [24, 49] {
        audio[second * RATE..second * RATE + RATE / 2].fill(0);
    }
    let cut = pieces(&audio);
    assert_eq!(cut.concat(), audio);
    assert!(cut.iter().all(|piece| piece.len() <= CHUNK));
    let mut at = 0;
    let cuts = cut[..cut.len() - 1]
        .iter()
        .map(|piece| {
            at += piece.len();
            at
        })
        .collect::<Vec<_>>();
    for (cut, second) in cuts.iter().zip([24, 49]) {
        assert!(
            (second * RATE..=second * RATE + RATE / 2).contains(cut),
            "{cut}"
        );
    }
    // Without any pause it is still cut before 30 seconds, whole.
    let steady = loud(65 * RATE + 7);
    let cut = pieces(&steady);
    assert!(cut.iter().all(|piece| piece.len() <= CHUNK));
    assert_eq!(cut.concat(), steady);
    assert_eq!(pieces(&steady[..CHUNK]).len(), 1);
}

#[test]
fn only_16_khz_mono_16_bit_wav_is_read() {
    let good = wav(&[1, -2, 3]);
    assert_eq!(samples(&good).unwrap(), [1, -2, 3]);
    // Another chunk before the audio, padded to an even length.
    let mut listed = good[..36].to_vec();
    listed.extend(b"LIST\x03\0\0\0abc\0");
    listed.extend(&good[36..]);
    assert_eq!(samples(&listed).unwrap(), [1, -2, 3]);
    for (at, value) in [(20, 3), (22, 2), (34, 8)] {
        let mut bad = good.clone();
        bad[at] = value;
        assert_eq!(samples(&bad).unwrap_err().code, 4202, "{at}");
    }
    let mut rate = good.clone();
    rate[24..28].copy_from_slice(&48_000u32.to_le_bytes());
    let mut huge = good.clone();
    huge[40..44].copy_from_slice(&u32::MAX.to_le_bytes());
    for bad in [&rate[..], &huge[..], &good[..40], b"", b"RIFF"] {
        assert_eq!(samples(bad).unwrap_err().code, 4202);
    }
    assert!(
        samples(&vec![0; MAX_WAV + 1])
            .unwrap_err()
            .message
            .contains("5 minutes")
    );
}

#[test]
fn pieces_join_as_they_are_written() {
    let join = |texts: &[&str]| join(&texts.iter().map(|t| t.to_string()).collect::<Vec<_>>());
    assert_eq!(join(&[" One.", "", "Two. "]), "One. Two.");
    assert_eq!(join(&["你好。", "再见。"]), "你好。再见。");
    assert_eq!(join(&["안녕", "세상"]), "안녕 세상");
}

#[test]
fn files_download_only_from_their_own_hosts() {
    let ok = |url: &str| local::allowed(&url::Url::parse(url).unwrap());
    // What each native engine needs to be told, by model type.
    let roles = |engine: &str, kind: &str| -> &'static [&'static str] {
        match (engine, kind) {
            ("sherpa", "nemo_transducer") => &["encoder", "decoder", "joiner", "tokens"],
            ("sherpa", "whisper") => &["encoder", "decoder", "tokens"],
            ("sherpa", "sense_voice") => &["model", "tokens"],
            ("sherpa", "moonshine") => &[
                "preprocessor",
                "encoder",
                "uncached_decoder",
                "cached_decoder",
                "tokens",
            ],
            ("whisper_cpp", "whisper" | "parakeet") => &["model"],
            _ => panic!("no engine runs {kind} in {engine}"),
        }
    };
    for model in &assets().models {
        assert!(!model.builds.is_empty(), "{}", model.id);
        for (runtime, build) in &model.builds {
            let rt = local::runtime(runtime).unwrap();
            assert!(ok(&build.url), "{}", build.url);
            assert!(
                build
                    .files
                    .iter()
                    .all(|f| f.sha256.len() == 64 && f.size > 0)
            );
            if let Some(engine) = &rt.engine {
                let mut have = build
                    .files
                    .iter()
                    .filter_map(|f| f.role.as_deref())
                    .collect::<Vec<_>>();
                let mut want = roles(engine, &build.kind).to_vec();
                have.sort();
                want.sort();
                assert_eq!(have, want, "{} in {runtime}", model.id);
            }
            // Core ML models sit beside whisper.cpp's, as it looks for them.
            let coreml = build.files.iter().filter(|f| f.unzip).count();
            assert_eq!(coreml, usize::from(runtime == "neural_engine"));
        }
    }
    for (engine, release) in &assets().engines {
        assert!(ok(&release.url));
        for build in release.targets.values() {
            assert_eq!(build.sha256.len(), 64, "{engine}");
        }
    }
    // Every computer a runtime names has its engine.
    for rt in &assets().runtimes {
        assert!(rt.engine.is_some() != rt.python.is_some(), "{}", rt.id);
        if let Some(engine) = &rt.engine {
            for target in &rt.targets {
                assert!(assets().engines[engine].targets.contains_key(target));
            }
        }
    }
    // Every computer Hexbot is released for runs ONNX Runtime.
    let onnx = local::runtime("onnx").unwrap();
    for target in ["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64"] {
        assert!(onnx.targets.iter().any(|t| t == target));
    }
    assert!(ok("https://us.aws.cdn.hf.co/xet-bridge-us/a"));
    for bad in [
        "http://huggingface.co/a",
        "https://huggingface.co:8443/a",
        "https://me@huggingface.co/a",
        "https://evilhf.co/a",
        "https://hf.co.evil.test/a",
        "https://127.0.0.1/a",
    ] {
        assert!(!ok(bad), "{bad}");
    }
}

#[test]
fn python_runtimes_install_only_hash_pinned_packages() {
    for name in ["voice-mlx", "voice-vllm"] {
        let text = match name {
            "voice-mlx" => include_str!("../assets/voice-mlx.requirements.txt"),
            _ => include_str!("../assets/voice-vllm.requirements.txt"),
        };
        let mut packages = 0;
        let lines = text.lines().collect::<Vec<_>>();
        for (at, line) in lines.iter().enumerate() {
            if line.starts_with(|c: char| c.is_ascii_alphanumeric()) {
                packages += 1;
                assert!(line.contains("=="), "{name}: {line}");
                assert!(
                    lines
                        .get(at + 1)
                        .is_some_and(|next| next.trim_start().starts_with("--hash=sha256:")),
                    "{name}: {line} has no hash"
                );
            }
        }
        assert!(packages > 10, "{name}");
    }
    let mlx = include_str!("../assets/voice-mlx.requirements.txt");
    assert!(mlx.contains("\nparakeet-mlx==") && mlx.contains("\nmlx-whisper=="));
    // mlx loads only with the same version of mlx-metal, and `--no-deps` skips
    // the check an installer would make.
    let version = |package: &str| {
        mlx.lines()
            .find_map(|line| line.strip_prefix(package)?.strip_prefix("=="))
            .unwrap()
    };
    assert_eq!(version("mlx"), version("mlx-metal"));
    // Only model conversion uses torch; the worker never imports it.
    assert!(!mlx.contains("\ntorch=="));
    assert!(include_str!("../assets/voice-vllm.requirements.txt").contains("\nvllm=="));
}

fn archive(path: &Path, entries: &[(&str, tar::EntryType, &str)]) {
    let file = fs::File::create(path).unwrap();
    let mut tar = tar::Builder::new(bzip2::write::BzEncoder::new(
        file,
        bzip2::Compression::fast(),
    ));
    for (name, kind, link) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(*kind);
        header.set_mode(0o755);
        if kind.is_file() {
            header.set_size(4);
            tar.append_data(&mut header, name, &b"data"[..]).unwrap();
        } else {
            header.set_size(0);
            tar.append_link(&mut header, name, link).unwrap();
        }
    }
    tar.into_inner().unwrap().finish().unwrap();
}

#[test]
fn only_the_libraries_come_out_of_an_engine_archive() {
    let dir = tempfile::tempdir().unwrap();
    let build = |file: &str| local::EngineBuild {
        file: file.into(),
        folder: "engine/lib".into(),
        size: 0,
        sha256: String::new(),
    };
    let file = tar::EntryType::Regular;
    let link = tar::EntryType::Symlink;
    let path = dir.path().join("a.tar.bz2");
    archive(
        &path,
        &[
            ("engine/bin/sherpa-onnx-offline-websocket-server", file, ""),
            ("engine/lib/libsherpa-onnx-c-api.so", file, ""),
            ("engine/lib/libsherpa-onnx-cxx-api.so", file, ""),
            ("engine/lib/libonnxruntime.so", file, ""),
            ("engine/libonnxruntime.so", file, ""),
        ],
    );
    let names = |to: &Path| {
        let mut names = fs::read_dir(to.join("lib"))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        names.sort();
        names
    };
    let to = dir.path().join("sherpa");
    local::unpack_libraries(&path, "sherpa", &build("e.tar.bz2"), &to).unwrap();
    assert_eq!(names(&to), ["libonnxruntime.so", "libsherpa-onnx-c-api.so"]);
    use std::os::unix::fs::PermissionsExt;
    let library = fs::metadata(to.join("lib/libonnxruntime.so")).unwrap();
    assert_eq!(library.permissions().mode() & 0o777, 0o644);

    // whisper.cpp's libraries, with the links between them; never its server.
    archive(
        &path,
        &[
            ("engine/lib/whisper-server", file, ""),
            ("engine/lib/libwhisper.so.1.9.6", file, ""),
            ("engine/lib/libwhisper.so", link, "libwhisper.so.1.9.6"),
        ],
    );
    let to = dir.path().join("whisper");
    local::unpack_libraries(&path, "whisper_cpp", &build("e.tar.bz2"), &to).unwrap();
    assert_eq!(names(&to), ["libwhisper.so", "libwhisper.so.1.9.6"]);
    assert_eq!(fs::read(to.join("lib/libwhisper.so")).unwrap(), b"data");

    // A link out of the folder, and an archive without libraries.
    for (at, entries) in [
        vec![("engine/lib/libwhisper.so", link, "/etc/passwd")],
        vec![("engine/lib/libwhisper.so", link, "../../libwhisper.so")],
        vec![("engine/bin/whisper-cli", file, "")],
    ]
    .iter()
    .enumerate()
    {
        archive(&path, entries);
        let to = dir.path().join(format!("bad{at}"));
        assert!(local::unpack_libraries(&path, "whisper_cpp", &build("e.tar.bz2"), &to).is_err());
    }
}

#[tokio::test]
async fn a_recording_goes_to_the_chosen_server_once_and_nowhere_else() {
    let home = fixture();
    let h = home.path();
    let (base, seen) = server().await;
    own_server(h, &format!("{base}/v1/"));
    let audio = loud(RATE);
    let out = rpc(h, "hexbot.voice.transcribe", encoded(&audio))
        .await
        .unwrap();
    assert_eq!(out, json!({"text": "Hello there."}));
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.calls.len(), 1);
        let (headers, body) = &seen.calls[0];
        assert_eq!(headers["authorization"], "Bearer sk-voice-secret");
        let sent = wav(&audio);
        assert!(body.windows(sent.len()).any(|part| part == sent));
        let text = String::from_utf8_lossy(body);
        assert!(text.contains("name=\"model\"\r\n\r\nspeech\r\n"));
        assert!(text.contains("filename=\"voice.wav\""));
    }
    // A redirect would take the recording and the key somewhere else.
    own_server(h, &format!("{base}/moved"));
    assert!(
        rpc(h, "hexbot.voice.transcribe", encoded(&audio))
            .await
            .is_err()
    );
    assert_eq!(seen.lock().unwrap().calls.len(), 1);
    // What a server says is not repeated: it can hold the key.
    own_server(h, &format!("{base}/refuse"));
    let error = rpc(h, "hexbot.voice.transcribe", encoded(&audio))
        .await
        .unwrap_err();
    assert_eq!(error.message, "Your server refused the key (401).");
}

#[tokio::test]
async fn silence_never_reaches_a_provider() {
    let home = fixture();
    let (base, seen) = server().await;
    own_server(home.path(), &format!("{base}/v1"));
    // Two seconds of a microphone's faint hiss.
    let hiss = (0..2 * RATE)
        .map(|i| if i % 2 == 0 { 20 } else { -20 })
        .collect::<Vec<_>>();
    for quiet in [vec![], vec![0; 2 * RATE], hiss] {
        let error = rpc(home.path(), "hexbot.voice.transcribe", encoded(&quiet))
            .await
            .unwrap_err();
        assert!(error.message.contains("No sound"), "{}", error.message);
    }
    assert!(seen.lock().unwrap().calls.is_empty());
}

#[tokio::test]
async fn a_saved_key_never_chooses_where_audio_goes() {
    let home = fixture();
    let h = home.path();
    let (base, seen) = server().await;
    own_server(h, &format!("{base}/v1"));
    let audio = encoded(&loud(RATE));
    // Everything for the server is saved, but nothing is chosen.
    common::update_config(h, |config| {
        config["voice_input"] = json!({});
        Ok(())
    })
    .unwrap();
    let error = rpc(h, "hexbot.voice.transcribe", audio.clone())
        .await
        .unwrap_err();
    assert_eq!(error.code, 4209);
    assert_eq!(
        rpc(h, "hexbot.voice.status", json!({})).await.unwrap()["ready"],
        false
    );
    // The local model is chosen and missing: it fails rather than using the server.
    pick(h, "parakeet");
    let error = rpc(h, "hexbot.voice.transcribe", audio).await.unwrap_err();
    assert!(error.message.contains("Parakeet v3"), "{}", error.message);
    assert!(seen.lock().unwrap().calls.is_empty());
}

#[tokio::test]
async fn bots_never_hold_voice_keys() {
    let home = fixture();
    let h = home.path();
    rpc(h, "hexbot.voice.add", json!({})).await.unwrap();
    let (base, _) = server().await;
    let saved = rpc(
        h,
        "hexbot.voice.setup",
        json!({"provider":"server","values":{SERVER_URL:format!("{base}/v1"),SERVER_MODEL:"speech",SERVER_KEY:"sk-voice-secret"}}),
    )
    .await
    .unwrap();
    assert_eq!(saved["provider"], "server");
    assert_eq!(saved["ready"], true);
    for list in [
        connectors::list(h, None).unwrap(),
        connectors::list(h, Some("owl")).unwrap(),
        plugins::list(h, "alice", None).unwrap(),
    ] {
        assert!(!list["connectors"].to_string().contains("HEXBOT_VOICE"));
    }
    assert!(
        fs::read_to_string(h.join(".env"))
            .unwrap()
            .contains("sk-voice-secret")
    );
    assert!(!h.join("profiles/owl/.env").exists());
    // Settings shows the address to edit, and only the end of the key.
    let fields = saved["server"]["fields"].as_array().unwrap();
    assert_eq!(fields[0]["value"], format!("{base}/v1"));
    assert_eq!(fields[2]["hint"], "…cret");
    assert_eq!(fields[2]["value"], Value::Null);
    assert!(!saved.to_string().contains("sk-voice-secret"));
}

#[test]
fn voice_keys_are_never_a_model_providers() {
    let providers = include_str!("providers.json");
    for provider in SERVICES.iter().map(|s| s.id).chain(["server"]) {
        for field in fields(provider) {
            assert!(field.key.starts_with("HEXBOT_VOICE_"));
            assert!(!providers.contains(field.key));
        }
    }
}

#[tokio::test]
async fn a_provider_that_fails_its_test_never_replaces_one_that_works() {
    let home = fixture();
    let h = home.path();
    let (base, seen) = server().await;
    own_server(h, &format!("{base}/v1"));
    let before = fs::read_to_string(h.join(".env")).unwrap();
    for values in [
        json!({SERVER_URL:format!("{base}/refuse"),SERVER_KEY:"sk-wrong"}),
        json!({SERVER_URL:"not an address"}),
        json!({"OPENAI_API_KEY":"sk-model-provider"}),
    ] {
        rpc(
            h,
            "hexbot.voice.setup",
            json!({"provider":"server","values":values}),
        )
        .await
        .unwrap_err();
        assert_eq!(fs::read_to_string(h.join(".env")).unwrap(), before);
    }
    // A service without a key, and one nobody knows.
    for provider in ["openai", "nobody"] {
        rpc(h, "hexbot.voice.setup", json!({"provider":provider}))
            .await
            .unwrap_err();
    }
    // A missing model can't take over either, and starts no download.
    let error = rpc(h, "hexbot.voice.setup", json!({"provider":"parakeet"}))
        .await
        .unwrap_err();
    assert_eq!(error.code, 4209);
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["provider"], "server");
    assert_eq!(status["download"], Value::Null);
    assert!(seen.lock().unwrap().calls.is_empty());
    assert_eq!(
        rpc(h, "hexbot.voice.test", json!({})).await.unwrap()["ok"],
        true
    );
    assert_eq!(seen.lock().unwrap().calls.len(), 1);
}

#[tokio::test]
async fn a_server_never_gets_the_key_of_another_one() {
    let home = fixture();
    let h = home.path();
    let (first, first_seen) = server().await;
    let (second, second_seen) = server().await;
    own_server(h, &format!("{first}/v1"));
    let save = |values: Value| {
        rpc(
            h,
            "hexbot.voice.setup",
            json!({"provider":"server","values":values}),
        )
    };
    // The same server with another model keeps its key.
    save(json!({SERVER_URL:format!("{first}/v1"),SERVER_MODEL:"better"}))
        .await
        .unwrap();
    assert_eq!(
        first_seen.lock().unwrap().calls[0].0["authorization"],
        "Bearer sk-voice-secret"
    );
    save(json!({SERVER_URL:format!("{second}/v1")}))
        .await
        .unwrap();
    rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap();
    let seen = second_seen.lock().unwrap();
    assert_eq!(seen.calls.len(), 2);
    assert!(
        seen.calls
            .iter()
            .all(|(headers, _)| !headers.contains_key("authorization"))
    );
    assert!(
        !fs::read_to_string(h.join(".env"))
            .unwrap()
            .contains("sk-voice-secret")
    );
}

#[tokio::test]
async fn nothing_else_changes_voice_while_a_server_is_tried() {
    let home = fixture();
    let h = home.path();
    let (entered, release) = (
        Arc::new(tokio::sync::Notify::new()),
        Arc::new(tokio::sync::Notify::new()),
    );
    let (seen, held) = (entered.clone(), release.clone());
    let app = Router::new().route(
        "/v1/audio/transcriptions",
        post(move || async move {
            seen.notify_one();
            held.notified().await;
            axum::Json(json!({"text": "tone"}))
        }),
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let slow = format!("http://{}/v1", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let (other, other_seen) = server().await;
    own_server(h, &slow);

    // One app changes the first server's model, which uses its saved key.
    // Before that server answers, another app moves to a second server.
    let first = rpc(
        h,
        "hexbot.voice.setup",
        json!({"provider":"server","values":{SERVER_URL:slow,SERVER_MODEL:"better"}}),
    );
    let second = async {
        entered.notified().await;
        assert!(settings_lock().try_lock().is_err());
        release.notify_one();
        rpc(
            h,
            "hexbot.voice.setup",
            json!({"provider":"server","values":{SERVER_URL:format!("{other}/v1"),SERVER_KEY:"sk-second"}}),
        )
        .await
    };
    let (first, second) = tokio::join!(first, second);
    first.unwrap();
    second.unwrap();
    let values = saved(h).unwrap();
    assert_eq!(values[SERVER_URL], format!("{other}/v1"));
    assert_eq!(values[SERVER_KEY], "sk-second");
    assert_eq!(
        other_seen.lock().unwrap().calls[0].0["authorization"],
        "Bearer sk-second"
    );
}

#[tokio::test]
async fn turning_voice_off_removes_its_keys_everywhere_and_no_others() {
    let home = fixture();
    let h = home.path();
    own_server(h, "http://127.0.0.1:9/v1");
    let copied = fs::read_to_string(h.join(".env")).unwrap();
    for folder in [h.to_owned(), h.join("profiles/owl")] {
        fs::write(
            folder.join(".env"),
            format!("{copied}OPENAI_API_KEY=sk-model-provider\n"),
        )
        .unwrap();
    }
    let off = rpc(h, "hexbot.voice.clear", json!({})).await.unwrap();
    assert_eq!(off["provider"], Value::Null);
    assert_eq!(off["server"]["configured"], false);
    for folder in [h.to_owned(), h.join("profiles/owl")] {
        let env = fs::read_to_string(folder.join(".env")).unwrap();
        assert!(
            env.contains("sk-model-provider") && !env.contains("HEXBOT_VOICE"),
            "{env}"
        );
    }
}

#[test]
fn a_server_address_is_plain_http_or_https() {
    for (given, full) in [
        (
            "http://127.0.0.1:11434/v1",
            "http://127.0.0.1:11434/v1/audio/transcriptions",
        ),
        (
            "https://voice.test/v1/",
            "https://voice.test/v1/audio/transcriptions",
        ),
        (
            "https://voice.test/v1/audio/transcriptions",
            "https://voice.test/v1/audio/transcriptions",
        ),
    ] {
        assert_eq!(server_url(given).unwrap().as_str(), full);
    }
    for bad in [
        "",
        "voice.test/v1",
        "file:///etc/passwd",
        "http://me:key@voice.test",
        "http://voice.test/?key=1",
    ] {
        assert!(server_url(bad).is_err(), "{bad}");
    }
}

/// Stands in for ONNX Runtime and a model: the engine's library and the
/// model's files, of the right sizes without their contents, and a worker
/// that answers each piece. It notes each load and each piece in `runs`.
fn fake_runtime(home: &Path, ids: &[&str]) {
    for id in ids {
        let build = local::build(id, "onnx").unwrap();
        let dir = local::model_dir(home, "onnx", id);
        fs::create_dir_all(&dir).unwrap();
        for file in &build.files {
            fs::File::create(dir.join(&file.name))
                .unwrap()
                .set_len(file.size)
                .unwrap();
        }
    }
    let lib = local::root(home).join("engines/sherpa/2.0.3/lib");
    fs::create_dir_all(&lib).unwrap();
    for name in ["libsherpa-onnx-c-api.dylib", "libsherpa-onnx-c-api.so"] {
        fs::write(lib.join(name), "").unwrap();
    }
    fake_worker(home, r#"{"text":" piece"}"#);
}
fn fake_worker(home: &Path, answer: &str) {
    let script = format!(
        "printf 'load %s\\n' \"$1\" >> runs\nexec awk 'BEGIN {{ print \"{{\\\"ready\\\":true}}\"; fflush() }} {{ print \"run\" >> \"runs\"; close(\"runs\"); print \"{}\"; fflush() }}'\n",
        answer.replace('"', "\\\"")
    );
    fs::write(local::root(home).join("test-worker.sh"), script).unwrap();
}
fn runs(home: &Path) -> (usize, usize) {
    let text = fs::read_to_string(local::root(home).join("runs")).unwrap_or_default();
    (
        text.lines().filter(|l| l.starts_with("load")).count(),
        text.lines().filter(|l| *l == "run").count(),
    )
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn local_runs_send_each_audible_piece_and_unload_after_use() {
    let home = fixture();
    let h = home.path();
    fake_runtime(h, &["parakeet"]);
    pick(h, "parakeet");
    // Five pieces, the middle of it silent.
    let mut audio = loud(5 * CHUNK - 5 * PAUSE_SEARCH);
    audio.extend(vec![0; 2 * CHUNK]);
    audio.extend(loud(RATE));
    let audible = pieces(&audio).iter().filter(|p| !silent(p)).count();
    let out = rpc(h, "hexbot.voice.transcribe", encoded(&audio))
        .await
        .unwrap();
    assert_eq!(out["text"], vec!["piece"; audible].join(" "));
    // The default: the model leaves memory once the recording is done.
    assert_eq!(runs(h), (1, audible));
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["unload"], "after_use");
    assert_eq!(status["loaded"], Value::Null);
    assert_eq!(status["runtime"], "onnx");
    assert!(!local::root(h).join("audio").exists());

    // Test runs the engine, not only a look at its files.
    rpc(h, "hexbot.voice.test", json!({})).await.unwrap();
    assert_eq!(runs(h), (2, audible + 1));

    // Removing the last model takes the engine too, and Voice stops being ready.
    let after = rpc(h, "hexbot.voice.remove", json!({"model":"parakeet"}))
        .await
        .unwrap();
    assert_eq!(after["ready"], false);
    assert!(!local::root(h).join("engines/sherpa").exists());
    assert!(
        rpc(h, "hexbot.voice.remove", json!({"model":"../.."}))
            .await
            .is_err()
    );
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_model_kept_in_memory_loads_once_until_another_is_chosen() {
    let home = fixture();
    let h = home.path();
    fake_runtime(h, &["parakeet", "moonshine"]);
    pick(h, "parakeet");
    for (bad, why) in [
        (json!({"unload":"sometimes"}), "unload"),
        (json!({"unload":"idle","idle_minutes":7}), "idle_minutes"),
    ] {
        let error = rpc(h, "hexbot.voice.configure", bad).await.unwrap_err();
        assert!(error.message.contains(why), "{}", error.message);
    }
    let set = rpc(
        h,
        "hexbot.voice.configure",
        json!({"unload":"idle","idle_minutes":15}),
    )
    .await
    .unwrap();
    assert_eq!(
        (set["unload"].clone(), set["idle_minutes"].clone()),
        (json!("idle"), json!(15))
    );
    for _ in 0..3 {
        rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
            .await
            .unwrap();
    }
    assert_eq!(runs(h), (1, 3));
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["loaded"], "onnx/parakeet");

    // Choosing another model frees the one in memory at once, without
    // waiting for its minutes to run out.
    let chosen = rpc(h, "hexbot.voice.setup", json!({"provider":"moonshine"}))
        .await
        .unwrap();
    assert_eq!(chosen["loaded"], Value::Null);
    rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap();
    assert_eq!(runs(h), (2, 4));
    let text = fs::read_to_string(local::root(h).join("runs")).unwrap();
    assert!(text.lines().nth(4).unwrap().contains("moonshine"), "{text}");

    // Unload frees it now; the next recording loads it again.
    let freed = rpc(h, "hexbot.voice.unload", json!({})).await.unwrap();
    assert_eq!(freed["loaded"], Value::Null);
    rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap();
    assert_eq!(runs(h), (3, 5));

    // Back to after each recording: what is in memory goes at once.
    let set = rpc(h, "hexbot.voice.configure", json!({"unload":"after_use"}))
        .await
        .unwrap();
    assert_eq!(set["loaded"], Value::Null);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_worker_that_fails_reports_it_and_starts_again() {
    let home = fixture();
    let h = home.path();
    fake_runtime(h, &["parakeet"]);
    pick(h, "parakeet");
    rpc(h, "hexbot.voice.configure", json!({"unload":"never"}))
        .await
        .unwrap();
    fake_worker(h, r#"{"error":"The model ran out of memory."}"#);
    let error = rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap_err();
    assert_eq!(error.message, "The model ran out of memory.");
    // It loads fresh instead of reusing a worker that failed.
    fake_worker(h, r#"{"text":"fine"}"#);
    let out = rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap();
    assert_eq!(out["text"], "fine");
    assert!(runs(h).0 >= 2);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn voice_installs_from_plugins_and_uninstall_takes_everything() {
    let home = fixture();
    let h = home.path();
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["installed"], false);
    let error = rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap_err();
    assert!(error.message.contains("Plugins"), "{}", error.message);
    // Nothing is chosen or downloaded around Plugins either.
    for (method, p) in [
        ("hexbot.voice.setup", json!({"provider":"parakeet"})),
        ("hexbot.voice.install", json!({"model":"parakeet"})),
        ("hexbot.voice.configure", json!({"unload":"never"})),
    ] {
        let error = rpc(h, method, p).await.unwrap_err();
        assert!(
            error.message.contains("Plugins"),
            "{method}: {}",
            error.message
        );
    }
    let added = rpc(h, "hexbot.voice.add", json!({})).await.unwrap();
    assert_eq!(added["installed"], true);
    // Installing chooses nothing and downloads nothing.
    assert_eq!(added["provider"], Value::Null);
    assert!(!local::root(h).exists());

    fake_runtime(h, &["parakeet"]);
    let (base, _) = server().await;
    own_server(h, &format!("{base}/v1"));
    rpc(h, "hexbot.voice.setup", json!({"provider":"parakeet"}))
        .await
        .unwrap();
    let gone = rpc(h, "hexbot.voice.uninstall", json!({})).await.unwrap();
    assert_eq!(gone["installed"], false);
    assert_eq!(gone["provider"], Value::Null);
    assert!(!local::root(h).exists());
    assert!(
        !fs::read_to_string(h.join(".env"))
            .unwrap_or_default()
            .contains("HEXBOT_VOICE")
    );
    let error = rpc(h, "hexbot.voice.install", json!({"model":"parakeet"}))
        .await
        .unwrap_err();
    assert!(error.message.contains("Plugins"), "{}", error.message);
    // A change of memory queued behind Uninstall leaves no choice behind
    // for the next install.
    let error = rpc(h, "hexbot.voice.configure", json!({"unload":"never"}))
        .await
        .unwrap_err();
    assert!(error.message.contains("Plugins"), "{}", error.message);
    let again = rpc(h, "hexbot.voice.add", json!({})).await.unwrap();
    assert_eq!(again["unload"], "after_use");
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn a_recording_dropped_midway_never_answers_the_next_one() {
    let home = fixture();
    let h = home.path();
    fake_runtime(h, &["parakeet"]);
    pick(h, "parakeet");
    rpc(h, "hexbot.voice.configure", json!({"unload":"never"}))
        .await
        .unwrap();
    // The first recording's answer comes late; the app that asked is gone by then.
    fs::write(
        local::root(h).join("test-worker.sh"),
        "printf 'load %s\\n' \"$1\" >> runs\necho '{\"ready\":true}'\nwhile IFS= read -r line; do\n  echo run >> runs\n  if [ -e slow ]; then rm slow; sleep 5; echo '{\"text\":\"old\"}'; else echo '{\"text\":\"new\"}'; fi\ndone\n",
    )
    .unwrap();
    fs::write(local::root(h).join("slow"), "").unwrap();
    let dropped = tokio::time::timeout(
        std::time::Duration::from_millis(500),
        rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE))),
    )
    .await;
    assert!(dropped.is_err());
    // Nothing stays in memory for it either.
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["loaded"], Value::Null);
    let next = rpc(h, "hexbot.voice.transcribe", encoded(&loud(RATE)))
        .await
        .unwrap();
    assert_eq!(next["text"], "new");
    assert_eq!(runs(h), (2, 2));
}

#[tokio::test]
async fn an_app_from_before_runtimes_deletes_only_onnx_builds() {
    let home = fixture();
    let h = home.path();
    pick(h, "whisper");
    common::update_config(h, |config| {
        config["voice_input"]["runtime"] = json!("mlx");
        Ok(())
    })
    .unwrap();
    for runtime in ["onnx", "mlx"] {
        fs::create_dir_all(local::model_dir(h, runtime, "whisper")).unwrap();
    }
    rpc(h, "hexbot.voice.remove", json!({"model":"whisper"}))
        .await
        .unwrap();
    assert!(!local::model_dir(h, "onnx", "whisper").exists());
    assert!(local::model_dir(h, "mlx", "whisper").exists());
}

#[tokio::test]
async fn voice_set_up_before_plugins_counts_as_installed_and_keeps_its_models() {
    let home = fixture();
    let h = home.path();
    pick(h, "parakeet");
    assert!(installed(h).unwrap());
    // Where an earlier build kept the ONNX models and its engine.
    let old = local::root(h).join("models/parakeet");
    fs::create_dir_all(&old).unwrap();
    fs::write(old.join("tokens.txt"), "tokens").unwrap();
    fs::create_dir_all(local::root(h).join("engine/2.0.3/bin")).unwrap();
    // And a recording an interrupted run of it left behind.
    fs::create_dir_all(local::root(h).join("audio/run")).unwrap();
    fs::write(local::root(h).join("audio/run/0.wav"), "RIFF").unwrap();
    local::migrate(h);
    assert!(!local::root(h).join("audio").exists());
    assert!(
        local::model_dir(h, "onnx", "parakeet")
            .join("tokens.txt")
            .is_file()
    );
    assert!(!old.exists());
    assert!(!local::root(h).join("engine").exists());
    assert_eq!(chosen_runtime(h).unwrap(), "onnx");
    // Turning it off keeps it installed, with the microphone and Settings, Voice.
    let off = rpc(h, "hexbot.voice.clear", json!({})).await.unwrap();
    assert_eq!(off["provider"], Value::Null);
    assert_eq!(off["installed"], true);
}

#[cfg(any(target_os = "macos", target_os = "linux"))]
#[tokio::test]
async fn each_runtime_says_what_it_needs_and_what_runs_in_it() {
    let home = fixture();
    let h = home.path();
    rpc(h, "hexbot.voice.add", json!({})).await.unwrap();
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    let runtimes = status["runtimes"].as_array().unwrap();
    let ids = runtimes
        .iter()
        .map(|r| r["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["onnx", "whisper_cpp", "neural_engine", "mlx", "vllm"]);
    let available =
        |id: &str| runtimes.iter().find(|r| r["id"] == id).unwrap()["available"] == true;
    // On a Mac, each runtime has its own oldest macOS.
    let since = |needed: (u32, u32)| local::macos().is_none_or(|here| here >= needed);
    assert!(available("onnx"));
    assert_eq!(available("whisper_cpp"), since((13, 3)));
    let apple = cfg!(all(target_os = "macos", target_arch = "aarch64"));
    assert_eq!(available("mlx"), apple && since((13, 5)));
    assert_eq!(available("neural_engine"), apple && since((13, 3)));
    if cfg!(target_os = "macos") {
        assert!(local::macos().is_some(), "this Mac's version can be read");
    }
    if !available("vllm") {
        let vllm = runtimes.iter().find(|r| r["id"] == "vllm").unwrap();
        assert!(vllm["reason"].as_str().unwrap().contains("NVIDIA"));
    }
    // A model offers only the runtimes it has a build for.
    let models = status["models"].as_array().unwrap();
    let builds = |id: &str| {
        models.iter().find(|m| m["id"] == id).unwrap()["builds"]
            .as_array()
            .unwrap()
            .iter()
            .map(|b| b["runtime"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(builds("sense_voice"), ["onnx"]);
    assert_eq!(builds("whisper_nvfp4"), ["vllm"]);
    assert!(builds("whisper").contains(&"neural_engine".to_owned()));
    // Apps from before runtimes read the ONNX build and download into it.
    let parakeet = models.iter().find(|m| m["id"] == "parakeet").unwrap();
    assert_eq!(parakeet["size"], 670_576_784_u64);
    assert!(
        rpc(
            h,
            "hexbot.voice.install",
            json!({"model":"parakeet","runtime":"warp"})
        )
        .await
        .is_err()
    );
    // A runtime this computer can't run is never chosen, even with its
    // model already downloaded.
    if !available("vllm") {
        let error = rpc(
            h,
            "hexbot.voice.setup",
            json!({"provider":"whisper","runtime":"vllm"}),
        )
        .await
        .unwrap_err();
        assert!(error.message.contains("NVIDIA"), "{}", error.message);
    }
    let error = rpc(
        h,
        "hexbot.voice.install",
        json!({"model":"sense_voice","runtime":"whisper_cpp"}),
    )
    .await
    .unwrap_err();
    assert!(
        error.message.contains("doesn't run in whisper.cpp"),
        "{}",
        error.message
    );
}

#[test]
fn runtime_requirements_compare_as_versions() {
    assert_eq!(local::version("13.3"), Some((13, 3)));
    assert_eq!(local::version("13"), Some((13, 0)));
    assert_eq!(local::version("7.5"), Some((7, 5)));
    assert_eq!(local::version("12.7.6"), Some((12, 7)));
    assert_eq!(local::version("x"), None);
    assert!(local::version("12.7").unwrap() < local::version("13.3").unwrap());
    assert!(local::version("6.1").unwrap() < (7, 5));
    // What the pinned builds need, as voice.json says.
    let macos = |id: &str| local::runtime(id).unwrap().macos.clone();
    assert_eq!(macos("onnx"), None);
    assert_eq!(macos("whisper_cpp").as_deref(), Some("13.3"));
    assert_eq!(macos("neural_engine").as_deref(), Some("13.3"));
    assert_eq!(macos("mlx").as_deref(), Some("13.5"));
}

/// Stands in for vLLM: a Python server on the Unix socket `--uds` names,
/// which answers only with the run's key. With `engine`, it starts an engine
/// process in its group that holds a connection to that socket open, then
/// exits before it is ready, as vLLM does when the card is short of memory.
#[cfg(unix)]
fn fake_vllm(home: &Path, engine: Option<&Path>) {
    let build = local::build("whisper", "vllm").unwrap();
    let dir = local::model_dir(home, "vllm", "whisper");
    fs::create_dir_all(&dir).unwrap();
    for file in &build.files {
        fs::File::create(dir.join(&file.name))
            .unwrap()
            .set_len(file.size)
            .unwrap();
    }
    let env = local::python_dir(home, "vllm");
    fs::create_dir_all(env.join("env/bin")).unwrap();
    fs::create_dir_all(env.join("home")).unwrap();
    let runtime = local::runtime("vllm").unwrap();
    fs::write(
        env.join("requirements.txt"),
        local::python_requirements(runtime),
    )
    .unwrap();
    let server = env.join("fake_vllm.py");
    fs::write(
        &server,
        format!(
            r#"import http.server, json, os, socketserver, subprocess, sys
args = sys.argv[1:]
assert "--host" not in args and "--port" not in args, args
uds = args[args.index("--uds") + 1]
# The engine's own sockets go in the same private folder.
assert os.environ["VLLM_RPC_BASE_PATH"] == os.path.dirname(uds), os.environ["VLLM_RPC_BASE_PATH"]
engine = {engine}
if engine:
    import socket
    held = socket.socket(socket.AF_UNIX)
    held.connect(engine)
    subprocess.Popen(["sleep", "60"], stdout=held.fileno())
    held.close()
    sys.exit(1)
key = "Bearer " + os.environ["VLLM_API_KEY"]
class Handler(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a): pass
    def address_string(self): return "socket"
    def answer(self, code, body):
        data = json.dumps(body).encode()
        self.send_response(code)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)
    def do_GET(self):
        if self.headers.get("authorization") != key: return self.answer(401, {{}})
        self.answer(200, {{"data": [{{"id": "voice"}}]}})
    def do_POST(self):
        self.rfile.read(int(self.headers["content-length"]))
        if self.headers.get("authorization") != key: return self.answer(401, {{}})
        open("asked", "a").write(self.path + "\n")
        self.answer(200, {{"text": "over the socket"}})
class Server(socketserver.UnixStreamServer):
    def get_request(self):
        request, _ = super().get_request()
        return request, ("socket", 0)
Server(uds, Handler).serve_forever()
"#,
            engine = engine.map_or("None".to_owned(), |path| format!(
                "{:?}",
                path.display().to_string()
            ))
        ),
    )
    .unwrap();
    let python = env.join("env/bin/python");
    fs::write(
        &python,
        format!(
            "#!/bin/sh\nshift 2\nexec python3 {} \"$@\"\n",
            server.display()
        ),
    )
    .unwrap();
    use std::os::unix::fs::PermissionsExt;
    fs::set_permissions(&python, fs::Permissions::from_mode(0o755)).unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn vllm_answers_on_a_socket_of_its_own_with_the_runs_key() {
    let home = fixture();
    let h = home.path();
    fake_vllm(h, None);
    let out = local::transcribe(h, "vllm", "whisper", &[&loud(RATE)])
        .await
        .unwrap();
    assert_eq!(out, ["over the socket"]);
    let asked = fs::read_to_string(local::python_dir(h, "vllm").join("home/asked")).unwrap();
    assert_eq!(asked, "/v1/audio/transcriptions\n");
    // After each recording, the default, vLLM goes and its socket with it.
    assert_eq!(local::loaded(h), None);
}

/// A model downloaded and chosen before this computer could no longer run
/// its runtime, as after moving to a computer without an NVIDIA card.
#[cfg(unix)]
#[tokio::test]
async fn a_model_chosen_where_its_runtime_no_longer_runs_is_not_ready() {
    if local::unavailable(local::runtime("vllm").unwrap()).is_none() {
        return;
    }
    let home = fixture();
    let h = home.path();
    fake_vllm(h, None);
    common::update_config(h, |config| {
        config["voice_input"] =
            json!({"provider": "whisper", "runtime": "vllm", "installed": true});
        Ok(())
    })
    .unwrap();
    let status = rpc(h, "hexbot.voice.status", json!({})).await.unwrap();
    assert_eq!(status["ready"], false);
    for method in ["hexbot.voice.transcribe", "hexbot.voice.test"] {
        let error = rpc(h, method, encoded(&loud(RATE))).await.unwrap_err();
        assert!(
            error.message.contains("NVIDIA"),
            "{method}: {}",
            error.message
        );
    }
    // vLLM never started.
    assert!(!local::python_dir(h, "vllm").join("home/asked").exists());
}

#[cfg(unix)]
#[tokio::test]
async fn vllm_that_dies_while_loading_takes_its_engine_processes_with_it() {
    use tokio::io::AsyncReadExt;
    let home = fixture();
    let h = home.path();
    // The engine holds a connection to this socket; it ends only once the
    // engine has gone, killed with vLLM's group. A short folder keeps the
    // path within a socket's limit.
    let short = tempfile::Builder::new()
        .prefix("hx")
        .tempdir_in("/tmp")
        .unwrap();
    let path = short.path().join("engine.sock");
    let listener = tokio::net::UnixListener::bind(&path).unwrap();
    fake_vllm(h, Some(&path));
    let ended = tokio::spawn(async move {
        let (mut held, _) = listener.accept().await.unwrap();
        let mut out = vec![];
        held.read_to_end(&mut out).await.unwrap();
    });
    let error = local::transcribe(h, "vllm", "whisper", &[&loud(RATE)])
        .await
        .unwrap_err();
    assert!(
        error.message.contains("stopped while it loaded"),
        "{}",
        error.message
    );
    tokio::time::timeout(std::time::Duration::from_secs(30), ended)
        .await
        .expect("the engine process outlived vLLM")
        .unwrap();
}
