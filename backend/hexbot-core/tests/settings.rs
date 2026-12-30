use hexbot_core::{db, settings};
use serde_json::json;
use std::fs;

// Interleave an unrelated committed write after an incident's reads (attribution
// and dedup, or resolution), immediately before its first write. No scheduler
// timing needed.
mod incident_write_contention {
    use rusqlite::{Connection, ErrorCode, ffi};
    use std::{
        cell::RefCell,
        ffi::{CStr, c_char, c_int, c_uint, c_void},
        sync::Once,
        time::Duration,
    };

    thread_local! {
        static WRITER: RefCell<Option<Connection>> = const { RefCell::new(None) };
        static RESULT: RefCell<Option<rusqlite::Result<usize>>> = const { RefCell::new(None) };
    }

    unsafe extern "C" fn install(
        db: *mut ffi::sqlite3,
        _: *mut *mut c_char,
        _: *const ffi::sqlite3_api_routines,
    ) -> c_int {
        unsafe {
            ffi::sqlite3_trace_v2(
                db,
                ffi::SQLITE_TRACE_STMT,
                Some(trace),
                std::ptr::null_mut(),
            )
        }
    }

    unsafe extern "C" fn trace(
        _: c_uint,
        _: *mut c_void,
        statement: *mut c_void,
        _: *mut c_void,
    ) -> c_int {
        let sql = unsafe { ffi::sqlite3_sql(statement.cast()) };
        if !sql.is_null() {
            let sql = unsafe { CStr::from_ptr(sql) }.to_bytes();
            if sql.starts_with(b"INSERT INTO bot_incidents")
                || sql.starts_with(b"UPDATE bot_incidents SET text=")
                || sql.starts_with(b"UPDATE bot_incidents SET resolved_at=")
            {
                // Take the connection before executing, since it is traced too.
                if let Some(writer) = WRITER.with_borrow_mut(Option::take) {
                    RESULT.with_borrow_mut(|result| {
                        *result = Some(writer.execute(
                            "UPDATE settings SET value='true' WHERE key='lan_enabled'",
                            [],
                        ))
                    });
                }
            }
        }
        0
    }

    fn register() {
        static REGISTER: Once = Once::new();
        REGISTER.call_once(|| {
            assert_eq!(
                unsafe { ffi::sqlite3_auto_extension(Some(install)) },
                ffi::SQLITE_OK,
            )
        });
    }

    fn home() -> tempfile::TempDir {
        register();
        let home = super::setup();
        super::db::open(home.path())
            .unwrap()
            .execute(
                "INSERT INTO settings(key,value) VALUES('lan_enabled','false')",
                [],
            )
            .unwrap();
        home
    }

    /// Arm a competing writer that fails at once instead of waiting.
    fn compete(home: &std::path::Path) {
        let writer = super::db::open(home).unwrap();
        writer.busy_timeout(Duration::ZERO).unwrap();
        WRITER.with_borrow_mut(|slot| *slot = Some(writer));
    }

    fn competed() -> rusqlite::Result<usize> {
        WRITER.with_borrow_mut(|slot| *slot = None);
        RESULT
            .with_borrow_mut(Option::take)
            .expect("competing write attempted")
    }

    fn lan_enabled(home: &std::path::Path) -> String {
        super::db::open(home)
            .unwrap()
            .query_row(
                "SELECT value FROM settings WHERE key='lan_enabled'",
                [],
                |row| row.get(0),
            )
            .unwrap()
    }

    #[test]
    fn incident_insert_and_dedup_reserve_the_write_before_reading() {
        let home = home();
        let mut incident_id = None;
        for text in ["First failure", "Repeated failure"] {
            compete(home.path());
            let incident = super::settings::record_incident(
                home.path(),
                "owl",
                "turn_failed",
                text,
                &super::json!({"section_id":"a"}),
            );
            let competed = competed();
            let incident = incident.expect("incident survives the competing write");
            assert_eq!(
                competed.unwrap_err().sqlite_error_code(),
                Some(ErrorCode::DatabaseBusy)
            );
            assert_eq!(incident["text"], text);
            if let Some(id) = &incident_id {
                assert_eq!(&incident["id"], id);
            }
            incident_id = Some(incident["id"].clone());
        }
        assert_eq!(
            super::db::open(home.path())
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM bot_incidents WHERE resolved_at IS NULL",
                    [],
                    |row| row.get::<_, i64>(0),
                )
                .unwrap(),
            1
        );
    }

    #[test]
    fn incident_resolution_reserves_the_write_before_reading() {
        let home = home();
        let incident = super::settings::record_incident(
            home.path(),
            "owl",
            "turn_failed",
            "Provider failed",
            &super::json!({"section_id":"a"}),
        )
        .unwrap();
        // The runtime clears a section's failure with this filter when its next
        // turn succeeds. A deferred read would lose its snapshot to the commit
        // and fail with SQLITE_BUSY_SNAPSHOT, leaving the bot Stopped.
        compete(home.path());
        let resolved = super::settings::resolve_incidents(
            home.path(),
            &super::json!({"section_id":"a","kind":"turn_failed"}),
        );
        let competed = competed();
        let resolved = resolved.expect("resolution survives the competing write");
        assert_eq!(
            competed.unwrap_err().sqlite_error_code(),
            Some(ErrorCode::DatabaseBusy)
        );
        assert_eq!(resolved.len(), 1);
        assert_eq!(resolved[0]["id"], incident["id"]);
        assert!(resolved[0]["resolved_at"].is_number());
        let conn = super::db::open(home.path()).unwrap();
        assert_eq!(
            conn.query_row(
                "SELECT resolved_at FROM bot_incidents WHERE id=?",
                [incident["id"].as_str()],
                |row| row.get::<_, f64>(0),
            )
            .unwrap(),
            resolved[0]["resolved_at"].as_f64().unwrap()
        );
        // The refused writer changed nothing and can write once resolution commits.
        assert_eq!(lan_enabled(home.path()), "false");
        conn.execute(
            "UPDATE settings SET value='true' WHERE key='lan_enabled'",
            [],
        )
        .unwrap();
        assert_eq!(lan_enabled(home.path()), "true");
    }
}

fn setup() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch(
        "INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','admin',0),('bob','Bob','member',0); INSERT INTO bots(name,owner_id,approval_mode,workdir) VALUES ('owl','alice','off',''),('fox','bob','',''); INSERT INTO sections(id,bot,owner_id) VALUES ('a','owl','alice'),('b','owl','bob'),('c','fox','bob');"
    ).unwrap();
    // Keep all test workspace writes inside the test home.
    db::open(home.path())
        .unwrap()
        .execute(
            "INSERT INTO settings(key,value) VALUES ('workspace_dir',?)",
            [json!(home.path().join("workspace")).to_string()],
        )
        .unwrap();
    home
}

#[test]
fn defaults_and_settings_are_persisted_and_access_controlled() {
    let home = setup();
    let settings = settings::get(home.path()).unwrap();
    assert_eq!(settings["dream_time"], "03:00");
    assert_eq!(settings["room_bot_turns_per_human_turn"], 8);
    assert_eq!(settings["approval_mode"], "smart");
    assert!(settings.get("auto_approver_model").is_none());
    // An older app's approver model picker is accepted and ignored.
    let accepted = settings::update(
        home.path(),
        "alice",
        &json!({"auto_approver_model":"openai/small"}),
    )
    .unwrap();
    assert!(accepted.get("auto_approver_model").is_none());
    assert!(
        settings::get(home.path())
            .unwrap()
            .get("auto_approver_model")
            .is_none()
    );
    assert_eq!(
        settings::update(home.path(), "missing", &json!({}))
            .unwrap_err()
            .code,
        4302
    );
    let result = settings::update(
        home.path(),
        "alice",
        &json!({"dream_time":"23:59","default_model":"openai/gpt-4","bot_daily_token_budget":0}),
    )
    .unwrap();
    assert_eq!(settings::get(home.path()).unwrap(), result);
    assert_eq!(
        settings::call(home.path(), "missing", "hexbot.settings.get", &json!({}))
            .unwrap()
            .unwrap_err()
            .code,
        4302
    );
}

#[test]
fn new_bots_copy_only_their_models_defaults_and_can_override_them() {
    let dir = setup();
    let home = dir.path();
    let call = |method, params| {
        hexbot_core::catalog::call(home, "alice", method, &params)
            .unwrap()
            .unwrap()["bot"]
            .clone()
    };
    fs::write(
        home.join("live_model_fast.json"),
        r#"{"openai-codex":["gpt-test"]}"#,
    )
    .unwrap();
    let choice = json!({"default_model":"openai-codex/gpt-test","default_fast":true,"default_reasoning_effort":"high"});
    settings::update(home, "alice", &choice).unwrap();
    let saved = settings::update(
        home,
        "alice",
        &json!({"default_model":"openai-codex/gpt-test"}),
    )
    .unwrap();
    assert_eq!(saved["default_fast"], true);
    assert_eq!(saved["default_reasoning_effort"], "high");
    // A paired client was still editing a different model when we switched.
    let stale = json!({"expected_default_model":"openai-codex/older","patch":{"default_reasoning_effort":"low"}});
    assert!(
        settings::call(home, "alice", "hexbot.settings.set", &stale)
            .unwrap()
            .is_err()
    );
    let primary = call("hexbot.bots.create_primary", json!({}));
    assert_eq!(primary["model"], "gpt-test");
    assert_eq!(primary["fast"], true);
    assert_eq!(primary["reasoning_effort"], "high");
    let create = |p| call("hexbot.bots.create", p);
    let bot = create(json!({"name":"cat","provider":"codex","model":"gpt-test"}));
    assert_eq!(bot["fast"], true);
    assert_eq!(bot["reasoning_effort"], "high");
    for bot in [
        create(
            json!({"name":"bee","provider":"openai-codex","model":"gpt-test","fast":false,"reasoning_effort":null}),
        ),
        create(json!({"name":"ant","provider":"openai-api","model":"gpt-test"})),
        create(json!({"name":"elk","provider":"openai-codex","model":"other"})),
    ] {
        assert_eq!(bot["fast"], false);
        assert!(bot["reasoning_effort"].is_null());
    }
    settings::update(
        home,
        "alice",
        &json!({"default_model":"openrouter/other/model"}),
    )
    .unwrap();
    let saved = settings::get(home).unwrap();
    assert_eq!(saved["default_fast"], false);
    assert!(saved["default_reasoning_effort"].is_null());
    assert!(settings::update(home, "alice", &json!({"default_fast":true})).is_err());
    settings::update(home, "alice", &json!({"default_reasoning_effort":"off"})).unwrap();
    let other = create(json!({"name":"hen"}));
    assert_eq!(other["model"], "other/model");
    assert_eq!(other["reasoning_effort"], "off");
    settings::update(home, "alice", &choice).unwrap();
    assert!(settings::forget_provider(home, "alice", "codex").unwrap());
    let saved = settings::get(home).unwrap();
    assert_eq!(saved["default_fast"], false);
    assert!(saved["default_reasoning_effort"].is_null());
    let existing = call("hexbot.bots.get", json!({"name":"cat"}));
    assert_eq!(existing["fast"], true);
    assert_eq!(existing["reasoning_effort"], "high");
}

#[test]
fn the_review_model_is_chosen_cleared_and_forgotten_with_its_provider() {
    let home = setup();
    // Unset, Auto reviews run on each bot's own model.
    assert!(settings::get(home.path()).unwrap()["review_model"].is_null());
    let patch = json!({"review_model":"openai/small","fallback_model":"anthropic/backup"});
    let saved = settings::update(home.path(), "alice", &patch).unwrap();
    assert_eq!(saved["review_model"], "openai/small");
    // Removing another provider leaves it; removing its own clears it.
    assert!(settings::forget_provider(home.path(), "alice", "anthropic").unwrap());
    let kept = settings::get(home.path()).unwrap();
    assert_eq!(kept["review_model"], "openai/small");
    assert!(kept["fallback_model"].is_null());
    assert!(settings::forget_provider(home.path(), "alice", "openai").unwrap());
    assert!(settings::get(home.path()).unwrap()["review_model"].is_null());
    assert!(!settings::forget_provider(home.path(), "alice", "openai").unwrap());
    // The user can clear it too.
    settings::update(
        home.path(),
        "alice",
        &json!({"review_model":"openai/small"}),
    )
    .unwrap();
    let cleared = settings::update(home.path(), "alice", &json!({"review_model":null})).unwrap();
    assert!(cleared["review_model"].is_null());
}

#[test]
fn invalid_patches_never_partially_change_settings_or_profiles() {
    let home = setup();
    let initial = settings::get(home.path()).unwrap();
    for patch in [
        json!(null),
        json!([]),
        json!({"unknown":1}),
        json!({"approval_mode":"manual","dream_time":"24:00"}),
        json!({"dream_time":"0:00"}),
        json!({"dream_enabled":1}),
        json!({"room_bot_turns_per_human_turn":true}),
        json!({"bot_daily_token_budget":-1}),
        json!({"room_budget_tokens_per_human_turn":1.2}),
        json!({"default_model":"bad"}),
        json!({"default_model":"openai/gpt","default_reasoning_effort":"extra"}),
        json!({"default_model":"openai/gpt","default_fast":"true"}),
        json!({"default_reasoning_effort":"high"}),
        json!({"review_model":"bad"}),
        json!({"review_model":true}),
        json!({"review_model":"openai/"}),
        json!({"review_model":"/small"}),
        json!({"workspace_dir":[]}),
    ] {
        assert!(
            settings::update(home.path(), "alice", &patch).is_err(),
            "accepted {patch}"
        );
        assert_eq!(settings::get(home.path()).unwrap(), initial);
        assert!(!home.path().join("config.yaml").exists());
    }
}

#[test]
fn mirrors_overrides_and_preserves_unmanaged_config_values() {
    let home = setup();
    let profile = home.path().join("profiles/owl");
    fs::create_dir_all(&profile).unwrap();
    fs::write(profile.join("config.yaml"),"model: custom/model\nterminal:\n  timeout: 120\nmemory:\n  memory_char_limit: 9000\nauxiliary:\n  approval:\n    timeout: 15\n").unwrap();
    let workdir = home.path().join("owl-workspace");
    db::open(home.path())
        .unwrap()
        .execute(
            "UPDATE bots SET workdir=? WHERE name='owl'",
            [workdir.to_str().unwrap()],
        )
        .unwrap();
    settings::update(
        home.path(),
        "alice",
        &json!({"approval_mode":"smart","fallback_model":"anthropic/backup"}),
    )
    .unwrap();
    let read = |path: &std::path::Path| -> serde_json::Value {
        serde_yaml::from_str(&fs::read_to_string(path.join("config.yaml")).unwrap()).unwrap()
    };
    let config = read(&profile);
    assert_eq!(config["model"], "custom/model");
    assert_eq!(config["approvals"]["mode"], "off");
    assert_eq!(config["terminal"]["timeout"], 120);
    assert_eq!(config["terminal"]["cwd"], json!(workdir));
    assert_eq!(config["memory"]["memory_char_limit"], 9000);
    assert_eq!(config["memory"]["user_profile_enabled"], false);
    assert_eq!(config["auxiliary"]["approval"]["timeout"], 15);
    assert_eq!(
        config["fallback_providers"],
        json!([{"provider":"anthropic","model":"backup"}])
    );
    assert_eq!(read(home.path())["approvals"]["mode"], "smart");
    settings::update(home.path(), "alice", &json!({"fallback_model":null})).unwrap();
    assert!(read(&profile).get("fallback_providers").is_none());
}

fn usage(home: &std::path::Path) {
    let profile = home.join("profiles/owl");
    fs::create_dir_all(&profile).unwrap();
    let conn = rusqlite::Connection::open(profile.join("state.db")).unwrap();
    conn.execute_batch("CREATE TABLE session_model_usage(session_id TEXT,input_tokens INTEGER,output_tokens INTEGER,estimated_cost_usd REAL,last_seen REAL); INSERT INTO session_model_usage VALUES ('a',100,10,0.1,100),('a',200,20,0.2,200),('b',999,99,9.0,200),('room-a',30,3,0.03,200);").unwrap();
    db::open(home).unwrap().execute_batch("INSERT INTO rooms(id,name,owner_id) VALUES ('room','Room','bob'); INSERT INTO room_members(room_id,member_kind,member_id,added_by) VALUES ('room','bot','owl','alice'); INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES ('room','owl','room-a');").unwrap();
}

#[test]
fn usage_is_owned_inclusive_at_since_and_attributes_room_bots_to_adder() {
    let home = setup();
    usage(home.path());
    let data = settings::summary(home.path(), "alice", 200.0).unwrap();
    assert_eq!(data["input_tokens"], 230);
    assert_eq!(data["output_tokens"], 23);
    assert!((data["estimated_cost_usd"].as_f64().unwrap() - 0.23).abs() < 0.000001);
    assert_eq!(data["by_bot"].as_array().unwrap().len(), 1);
    assert_eq!(
        settings::summary(home.path(), "alice", 200.1).unwrap()["input_tokens"],
        0
    );
    assert_eq!(
        settings::summary(home.path(), "bob", 0.0).unwrap()["input_tokens"],
        999
    );
}

#[test]
fn incidents_deduplicate_truncate_unicode_and_resolve_only_matching_causes() {
    let home = setup();
    let first = settings::record_incident(
        home.path(),
        "owl",
        "turn_failed",
        &"界".repeat(600),
        &json!({"section_id":"a","session_id":"live"}),
    )
    .unwrap();
    assert_eq!(first["text"].as_str().unwrap().chars().count(), 500);
    let repeat = settings::record_incident(
        home.path(),
        "owl",
        "turn_failed",
        "again",
        &json!({"section_id":"a"}),
    )
    .unwrap();
    assert_eq!(first["id"], repeat["id"]);
    assert_eq!(repeat["session_id"], "live");
    settings::record_incident(
        home.path(),
        "owl",
        "connector_error",
        "expired",
        &json!({"connector":"github"}),
    )
    .unwrap();
    assert!(settings::resolve_incidents(home.path(), &json!({"kind":"turn_failed"})).is_err());
    let resolved =
        settings::resolve_incidents(home.path(), &json!({"section_id":"a","kind":"turn_failed"}))
            .unwrap();
    assert_eq!(resolved.len(), 1);
    assert!(resolved[0]["resolved_at"].is_number());
    assert!(
        settings::resolve_incidents(home.path(), &json!({"section_id":"a"}))
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        settings::resolve_incidents(home.path(), &json!({"connector":"github"}))
            .unwrap()
            .len(),
        1
    );
}

#[test]
fn incident_attribution_requires_a_unique_owned_stored_session_for_the_same_bot() {
    let home = setup();
    let conn = db::open(home.path()).unwrap();
    // These mappings are independent fixtures, not outputs from the normalizer.
    conn.execute_batch("INSERT INTO bots(name,owner_id) VALUES('sparrow','alice');
        INSERT INTO rooms(id,name,owner_id) VALUES('one','One','alice'),('two','Two','alice'),('foreign','Foreign','bob');
        INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES
          ('one','owl','unique-stored','live-only'),
          ('two','sparrow','other-bot','other-live'),
          ('foreign','owl','foreign-stored','foreign-live');").unwrap();
    for (kind, section, live, explicit, expected) in [
        (
            "turn_failed",
            Some("unique-stored"),
            Some("old-live"),
            None,
            Some("one"),
        ),
        ("turn_failed", Some("other-bot"), None, None, None),
        ("turn_failed", Some("foreign-stored"), None, None, None),
        (
            "turn_failed",
            Some("live-only"),
            Some("live-only"),
            None,
            None,
        ),
        ("turn_failed", None, Some("unique-stored"), None, None),
        ("connector_error", Some("unique-stored"), None, None, None),
        (
            "turn_failed",
            Some("explicit-stored"),
            None,
            Some("two"),
            Some("two"),
        ),
    ] {
        let row = settings::record_incident(
            home.path(),
            "owl",
            kind,
            "Failure",
            &json!({"section_id":section,"session_id":live,"room_id":explicit}),
        )
        .unwrap();
        assert_eq!(row["room_id"], json!(expected), "{section:?}");
        let saved: Option<String> = conn
            .query_row(
                "SELECT room_id FROM bot_incidents WHERE id=?",
                [row["id"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(saved.as_deref(), expected);
    }
    conn.execute("UPDATE room_sessions SET stored_session_id='unique-stored' WHERE room_id='foreign' AND bot='owl'", []).unwrap();
    let owned = settings::record_incident(
        home.path(),
        "owl",
        "turn_failed",
        "Still owned",
        &json!({"section_id":"unique-stored"}),
    )
    .unwrap();
    assert_eq!(owned["room_id"], "one", "only owned mappings count");
    conn.execute("INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES('two','owl','unique-stored')", []).unwrap();
    // A legacy row must not pick either room when two owned mappings agree on
    // the bot and stored ID. A foreign mapping alone also proves nothing.
    conn.execute(
        "DELETE FROM bot_incidents WHERE section_id='unique-stored'",
        [],
    )
    .unwrap();
    let ambiguous = settings::record_incident(
        home.path(),
        "owl",
        "turn_failed",
        "Ambiguous",
        &json!({"section_id":"unique-stored"}),
    )
    .unwrap();
    assert!(ambiguous["room_id"].is_null());
}

#[test]
fn incident_dedup_keeps_named_rooms_and_global_failures_separate_without_sections() {
    let home = setup();
    let mut ids = Vec::new();
    for room in [None, Some("one"), Some("two")] {
        let context = json!({"room_id":room});
        let first =
            settings::record_incident(home.path(), "owl", "turn_failed", "Failure", &context)
                .unwrap();
        let repeated =
            settings::record_incident(home.path(), "owl", "turn_failed", "Again", &context)
                .unwrap();
        assert_eq!(first["id"], repeated["id"]);
        assert!(!ids.contains(&first["id"]));
        ids.push(first["id"].clone());
    }
}

#[test]
fn native_usage_merges_legacy_and_counts_cached_input_without_cross_user_leaks() {
    let home = setup();
    usage(home.path());
    let conn = hexbot_core::runtime_store::open(home.path()).unwrap();
    conn.execute_batch("INSERT INTO native_usage(session_id,owner_id,bot,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,timestamp) VALUES ('a','alice','owl','m','p',10,2,20,30,0.1,200),('a','alice','owl','m','p',1000,2,0,0,0.1,199),('b','bob','owl','m','p',1000,2,0,0,0.1,200);").unwrap();
    let data = settings::summary(home.path(), "alice", 200.0).unwrap();
    assert_eq!(data["input_tokens"], 290);
    assert_eq!(data["output_tokens"], 25);
    assert!((data["estimated_cost_usd"].as_f64().unwrap() - 0.33).abs() < 0.000001);
}

#[test]
fn yaml_updates_preserve_comments_order_unknown_blocks_and_scalar_types() {
    let home = setup();
    let path = home.path().join("config.yaml");
    let source = "# deployment notes\ncustom: &custom\n  quoted: 'yes' # a string, not a boolean\n  message: |\n    first\n    # literal text\ncopy: *custom\napprovals:\n  # Keep manual for guests\n  mode: manual # chosen mode\nterminal:\n  timeout: 90 # seconds\n";
    fs::write(&path, source).unwrap();
    settings::update(home.path(), "alice", &json!({"approval_mode":"smart"})).unwrap();
    let after = fs::read_to_string(&path).unwrap();
    assert!(after.contains("# deployment notes"));
    assert!(after.contains("# Keep manual for guests"));
    assert!(after.contains("# chosen mode"));
    assert!(after.contains("timeout: 90 # seconds"));
    assert!(after.contains("custom: &custom\n  quoted: 'yes' # a string, not a boolean\n  message: |\n    first\n    # literal text\ncopy: *custom\n"));
    let parsed: serde_json::Value = serde_yaml::from_str(&after).unwrap();
    assert_eq!(parsed["custom"]["quoted"], "yes");
    assert_eq!(parsed["approvals"]["mode"], "smart");
    let before = after;
    hexbot_core::common::write_config(home.path(), &parsed).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), before);
}

#[test]
fn yaml_deletion_and_type_changes_remain_semantically_exact() {
    let home = setup();
    let path = home.path().join("profile.yaml");
    fs::write(
        &path,
        "# header\nkeep: 'true' # note\nremove: obsolete\nmodel: old\n",
    )
    .unwrap();
    let desired = json!({"keep":"true","model":{"provider":"custom","default":"a/model"},"list":[{"value":true},null,42]});
    hexbot_core::common::write_yaml(&path, &desired).unwrap();
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.contains("# header"));
    assert!(text.contains("keep: 'true' # note"));
    assert!(!text.contains("remove:"));
    assert_eq!(
        serde_yaml::from_str::<serde_json::Value>(&text).unwrap(),
        desired
    );
    fs::write(&path, "# Only a comment\n").unwrap();
    hexbot_core::common::write_yaml(&path, &json!({"enabled":true})).unwrap();
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .contains("# Only a comment")
    );
    // Removing the last key (what disconnecting Connect does to a config holding only the
    // public URL) leaves a comment-only file, which reads back as the empty mapping.
    hexbot_core::common::write_yaml(&path, &json!({})).unwrap();
    let text = fs::read_to_string(&path).unwrap();
    assert!(text.contains("# Only a comment"));
    assert!(!text.contains("enabled"));
    fs::write(home.path().join("config.yaml"), &text).unwrap();
    assert_eq!(
        hexbot_core::common::read_config(home.path()).unwrap(),
        json!({})
    );
}

#[test]
fn yaml_lists_can_empty_and_refill_beside_other_lists() {
    let home = setup();
    let path = home.path().join("lists.yaml");
    // serde_yaml writes block sequences unindented under their key.
    fs::write(
        &path,
        "# servers\nserver:\n  args:\n  - a.js\n  bots:\n  - owl\n  command: node\n",
    )
    .unwrap();
    for bots in [json!([]), json!(["owl"]), json!(["cat", "owl"]), json!([])] {
        let desired = json!({"server":{"args":["a.js"],"bots":bots,"command":"node"}});
        hexbot_core::common::write_yaml(&path, &desired).unwrap();
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.contains("# servers"));
        assert_eq!(
            serde_yaml::from_str::<serde_json::Value>(&text).unwrap(),
            desired
        );
    }
}

#[test]
fn usage_report_buckets_by_the_clients_edges_and_names_the_place() {
    let home = setup();
    db::open(home.path())
        .unwrap()
        .execute_batch(
            "INSERT INTO sections(id,bot,owner_id,peer_bot) VALUES ('t','owl','alice','fox');
             INSERT INTO rooms(id,name,owner_id) VALUES ('room','Room','alice');
             INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES ('room','owl','room-s');",
        )
        .unwrap();
    let conn = hexbot_core::runtime_store::open(home.path()).unwrap();
    let hour = 3600.0;
    // Three local days; the middle one is 23 hours long, as on a daylight-saving change.
    let start = 1_000_000.0;
    let edges = [
        start,
        start + 24.0 * hour,
        start + 47.0 * hour,
        start + 71.0 * hour,
    ];
    let in_middle = start + 46.5 * hour;
    let rows = [
        ("a", start + 1.0, 0.5),
        ("a", in_middle, 0.25),
        ("t", start + 1.0, 1.0),
        ("room-s", start + 1.0, 1.0),
        ("cron-job-1", start + 1.0, 1.0),
        ("child-1", start + 1.0, 1.0),
        ("heartbeat-owl-1", start + 1.0, 1.0),
        ("dream-1", start + 1.0, 1.0),
        ("gone", start + 1.0, 1.0),
        // An hour into the third day, which the middle day's 23 hours end before.
        ("a", start + 48.0 * hour, 2.0),
        // Before the window, counted as the previous period.
        ("a", start - hour, 4.0),
        // At the end edge, outside the window.
        ("a", start + 71.0 * hour, 8.0),
    ];
    for (session, at, cost) in rows {
        conn.execute(
            "INSERT INTO native_usage(session_id,owner_id,bot,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,timestamp) VALUES(?,'alice','owl','m','p',10,2,30,1,?,?)",
            rusqlite::params![session, cost, at],
        )
        .unwrap();
    }
    // Someone else's usage never shows.
    conn.execute(
        "INSERT INTO native_usage(session_id,owner_id,bot,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,timestamp) VALUES('c','bob','fox','m','p',1,1,0,0,9,?)",
        [start + 1.0],
    )
    .unwrap();
    // A copied conversation's zeroed copies of earlier calls, in the window and before
    // it, are not calls; a real call that reported no usage is, even once copied.
    for (session, at) in [
        ("copy", start + 1.0),
        ("copy", start - hour),
        ("free", start + 2.0),
        ("copy", start + 2.0),
    ] {
        conn.execute(
            "INSERT INTO native_usage(session_id,owner_id,bot,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,timestamp) VALUES(?,'alice','owl','m','p',0,0,0,0,0,?)",
            rusqlite::params![session, at],
        )
        .unwrap();
    }
    let report = settings::report(home.path(), "alice", &json!({ "edges": edges })).unwrap();
    assert_eq!(report["since"], start);
    assert_eq!(report["until"], edges[3]);
    let rows = report["rows"].as_array().unwrap();
    let place = |p: &str| {
        rows.iter()
            .filter(|r| r["place"] == p)
            .map(|r| r["calls"].as_i64().unwrap())
            .sum::<i64>()
    };
    for (name, calls) in [
        ("chat", 3),
        ("thread", 1),
        ("room", 1),
        ("job", 1),
        ("subagent", 1),
        ("heartbeat", 1),
        ("dream", 1),
        ("other", 2),
    ] {
        assert_eq!(place(name), calls, "{name}");
    }
    assert!(rows.iter().all(|r| r["bot"] == "owl"));
    let chat_days = rows
        .iter()
        .filter(|r| r["place"] == "chat")
        .map(|r| r["t"].as_f64().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(chat_days, edges[..3].to_vec());
    let first = rows.iter().find(|r| r["place"] == "thread").unwrap();
    assert_eq!(first["input"], 10);
    assert_eq!(first["cache_read"], 30);
    assert_eq!(first["cache_write"], 1);
    assert_eq!(first["output"], 2);
    assert_eq!(report["previous"]["calls"], 1);
    assert_eq!(report["previous"]["tokens"], 43);
    assert_eq!(report["previous"]["cost"], 4.0);

    for bad in [
        json!({}),
        json!({"edges":[start]}),
        json!({"edges":[start, start]}),
        json!({"edges":[start + 1.0, start]}),
        json!({"edges":["soon", start]}),
        json!({"edges":vec![start; 8001]}),
    ] {
        assert_eq!(
            settings::report(home.path(), "alice", &bad)
                .unwrap_err()
                .code,
            4202
        );
    }
}

#[test]
fn usage_report_gives_usage_from_before_the_native_runtime_apart() {
    let home = setup();
    usage(home.path());
    // A profile whose old database can't be read is skipped, not fatal.
    db::open(home.path())
        .unwrap()
        .execute_batch("INSERT INTO sections(id,bot,owner_id) VALUES ('s','sparrow','alice');")
        .unwrap();
    let broken = home.path().join("profiles/sparrow");
    fs::create_dir_all(&broken).unwrap();
    fs::write(broken.join("state.db"), "not a database").unwrap();
    let report = settings::report(
        home.path(),
        "alice",
        &json!({"edges":[150.0, 200.0, 300.0]}),
    )
    .unwrap();
    // Running totals with no time per call: on no day, in no window.
    assert_eq!(report["rows"], json!([]));
    assert_eq!(report["previous"]["tokens"], 0);
    // Alice's sessions a and room-a; bob's b is his.
    assert_eq!(report["earlier"]["tokens"], 110 + 220 + 33);
    assert!((report["earlier"]["cost"].as_f64().unwrap() - 0.33).abs() < 1e-9);
}

#[test]
fn saving_settings_counts_as_a_change() {
    let home = setup();
    let before = settings::changes();
    settings::update(home.path(), "alice", &json!({"lan_enabled":true})).unwrap();
    assert!(settings::changes() > before);
}
