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
use std::sync::Arc;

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
fn a_missing_piece_is_an_error_and_pieces_join_as_they_are_written() {
    assert_eq!(
        texts(b"{\"text\":\"one\"}\n{\"text\":\"two\"}\n", 2).unwrap(),
        ["one", "two"]
    );
    assert!(texts(b"{\"text\":\"one\"}\n", 2).is_err());
    assert!(texts(b"log line\n", 1).is_err());
    let join = |texts: &[&str]| join(&texts.iter().map(|t| t.to_string()).collect::<Vec<_>>());
    assert_eq!(join(&[" One.", "", "Two. "]), "One. Two.");
    assert_eq!(join(&["你好。", "再见。"]), "你好。再见。");
    assert_eq!(join(&["안녕", "세상"]), "안녕 세상");
}

#[test]
fn files_download_only_from_their_own_hosts() {
    let ok = |url: &str| allowed(&url::Url::parse(url).unwrap());
    for model in assets().models.values() {
        assert!(ok(&model.url));
        assert!(
            model
                .files
                .iter()
                .all(|f| f.sha256.len() == 64 && f.size > 0)
        );
        assert!(
            model
                .args
                .iter()
                .filter_map(|(_, file)| file.as_ref())
                .all(|file| model.files.iter().any(|f| &f.name == file))
        );
    }
    assert!(ok(&assets().engine.url));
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
    // Every computer Hexbot is released for has an engine.
    for target in ["darwin-arm64", "darwin-x64", "linux-x64"] {
        assert_eq!(assets().engine.targets[target].sha256.len(), 64);
    }
}

fn archive(path: &Path, entries: &[(&str, tar::EntryType)]) {
    let file = fs::File::create(path).unwrap();
    let mut tar = tar::Builder::new(bzip2::write::BzEncoder::new(
        file,
        bzip2::Compression::fast(),
    ));
    for (name, kind) in entries {
        let mut header = tar::Header::new_gnu();
        header.set_entry_type(*kind);
        header.set_mode(0o755);
        if kind.is_file() {
            header.set_size(4);
            tar.append_data(&mut header, name, &b"data"[..]).unwrap();
        } else {
            header.set_size(0);
            tar.append_link(&mut header, name, "/etc/passwd").unwrap();
        }
    }
    tar.into_inner().unwrap().finish().unwrap();
}

#[test]
fn only_the_transcriber_comes_out_of_the_engine_archive() {
    let dir = tempfile::tempdir().unwrap();
    let build = EngineBuild {
        name: "engine".into(),
        library: "libonnxruntime.so".into(),
        size: 0,
        sha256: String::new(),
    };
    let (program, library) = (
        "engine/bin/sherpa-onnx-offline",
        "engine/lib/libonnxruntime.so",
    );
    let file = tar::EntryType::Regular;
    let path = dir.path().join("a.tar.bz2");
    archive(
        &path,
        &[
            ("engine/bin/sherpa-onnx-offline-websocket-server", file),
            (program, file),
            (library, file),
        ],
    );
    let to = dir.path().join("out");
    unpack_engine(&path, &build, &to).unwrap();
    let names = |folder: &str| {
        fs::read_dir(to.join(folder))
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>()
    };
    assert_eq!(names("bin"), ["sherpa-onnx-offline"]);
    assert_eq!(names("lib"), ["libonnxruntime.so"]);
    use std::os::unix::fs::PermissionsExt;
    let engine = fs::metadata(to.join("bin/sherpa-onnx-offline")).unwrap();
    assert_eq!(engine.permissions().mode() & 0o777, 0o755);
    for (at, entries) in [
        vec![(program, file)],
        vec![(program, tar::EntryType::Symlink), (library, file)],
    ]
    .iter()
    .enumerate()
    {
        archive(&path, entries);
        let to = dir.path().join(format!("bad{at}"));
        assert!(unpack_engine(&path, &build, &to).is_err());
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
async fn voice_is_no_plugin_and_bots_never_hold_its_keys() {
    let home = fixture();
    let h = home.path();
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

/// Stands in for the engine and Parakeet: files of the right sizes, without
/// their contents, and a script that prints a line for each recording.
fn fake_engine(home: &Path) {
    let model = &assets().models["parakeet"];
    fs::create_dir_all(model_dir(home, "parakeet")).unwrap();
    for file in &model.files {
        fs::File::create(model_dir(home, "parakeet").join(&file.name))
            .unwrap()
            .set_len(file.size)
            .unwrap();
    }
    let dir = engine_dir(home);
    fs::create_dir_all(dir.join("bin")).unwrap();
    fs::create_dir_all(dir.join("lib")).unwrap();
    fs::write(dir.join("lib").join(&build().unwrap().library), "").unwrap();
    // Written by a child, so no other test's child can hold it open for
    // writing as it runs ("text file busy").
    let script = r#"#!/bin/sh
files=0
for arg in "$@"; do case "$arg" in *.wav) files=$((files + 1));; esac; done
[ "$files" -le 2 ] || exit 9
[ -z "$HOME" ] || exit 8
echo run >> ../../runs
for arg in "$@"; do case "$arg" in *.wav) [ -f "$arg" ] && echo '{"text": " piece"}';; esac; done
"#;
    let written = std::process::Command::new("/bin/sh")
        .args([
            "-c",
            "printf '%s' \"$1\" > \"$2\" && chmod 755 \"$2\"",
            "sh",
            script,
        ])
        .arg(dir.join("bin/sherpa-onnx-offline"))
        .status()
        .unwrap();
    assert!(written.success());
}

#[cfg(any(target_os = "macos", all(target_os = "linux", target_arch = "x86_64")))]
#[tokio::test]
async fn local_runs_take_two_pieces_and_leave_no_audio() {
    let home = fixture();
    let h = home.path();
    fake_engine(h);
    pick(h, "parakeet");
    // Left by a daemon that stopped while transcribing.
    fs::create_dir_all(root(h).join("audio/old")).unwrap();
    fs::write(root(h).join("audio/old/0.wav"), "speech").unwrap();
    // Five pieces, the middle of it silent.
    let mut audio = loud(5 * CHUNK - 5 * PAUSE_SEARCH);
    audio.extend(vec![0; 2 * CHUNK]);
    audio.extend(loud(RATE));
    let audible = pieces(&audio).iter().filter(|p| !silent(p)).count();
    let out = rpc(h, "hexbot.voice.transcribe", encoded(&audio))
        .await
        .unwrap();
    assert_eq!(out["text"], vec!["piece"; audible].join(" "));
    let runs = fs::read_to_string(root(h).join("runs")).unwrap();
    assert_eq!(runs.lines().count(), audible.div_ceil(CHUNKS_PER_RUN));
    assert_eq!(fs::read_dir(root(h).join("audio")).unwrap().count(), 0);

    // Test runs the engine, not only a look at its files.
    rpc(h, "hexbot.voice.test", json!({})).await.unwrap();
    let after = fs::read_to_string(root(h).join("runs")).unwrap();
    assert_eq!(after.lines().count(), runs.lines().count() + 1);

    // Removing the last model takes the engine too, and Voice stops being ready.
    let after = rpc(h, "hexbot.voice.remove", json!({"model":"parakeet"}))
        .await
        .unwrap();
    assert_eq!(after["ready"], false);
    assert!(!root(h).join("engine").exists());
    assert!(
        rpc(h, "hexbot.voice.remove", json!({"model":"../.."}))
            .await
            .is_err()
    );
}
