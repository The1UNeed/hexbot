use hexbot_core::{catalog, db, memory::MemoryStore, rooms, runtime_store, settings};
use serde_json::{Value, json};
use std::{fs, path::Path};
fn setup() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','member',0),('bob','Bob','member',0)").unwrap();
    home
}
/// Points Computer use at `command`, so a test doesn't depend on whether
/// this machine has Cua: on a daemon from before computers (this config has
/// no `computers`) every bot has Computer use where it is set up.
fn computer(home: &Path, command: &Path) {
    hexbot_core::common::write_config(home, &json!({"computer_use":{"command":command}})).unwrap();
}
fn call(home: &Path, user: &str, method: &str, p: Value) -> Value {
    catalog::call(home, user, method, &p).unwrap().unwrap()
}
fn create(home: &Path) -> Value {
    call(
        home,
        "alice",
        "hexbot.bots.create",
        json!({"name":"research-owl","model":"model-a","provider":"openai"}),
    )
}
fn peer_thread(home: &Path, id: &str) {
    let conn = db::open(home).unwrap();
    conn.execute(
        "INSERT INTO bots(name,owner_id) VALUES('teammate','alice')",
        [],
    )
    .unwrap();
    conn.execute("UPDATE sections SET peer_bot='teammate' WHERE id=?", [id])
        .unwrap();
}
#[test]
fn a_bot_can_be_created_with_a_reasoning_level() {
    let home = setup();
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        json!({"name":"owl","model":"model-a","provider":"openai","reasoning_effort":"low"}),
    );
    assert_eq!(created["bot"]["reasoning_effort"], "low");
}
#[test]
fn a_bot_says_whether_its_provider_is_connected() {
    let home = setup();
    let h = home.path();
    // Clearing pins the provider off whatever the shell's environment holds.
    hexbot_core::providers::clear_key(h, "openai").unwrap();
    let created = create(h);
    assert_eq!(created["bot"]["provider_connected"], false);
    hexbot_core::providers::set_key(h, "openai", "sk-test").unwrap();
    let bot = call(
        h,
        "alice",
        "hexbot.bots.get",
        json!({"name":"research-owl"}),
    )["bot"]
        .clone();
    assert_eq!(bot["provider_connected"], true);
    hexbot_core::providers::clear_key(h, "openai").unwrap();
    let listed = call(h, "alice", "hexbot.bots.list", json!({}))["bots"].clone();
    assert_eq!(listed[0]["provider_connected"], false);
    let plain = call(h, "alice", "hexbot.bots.create", json!({"name":"plain"}));
    assert!(plain["bot"]["provider_connected"].is_null());
    // A provider by any of its names: connected is judged by what it resolves to.
    let named = call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"named","provider":"claude","model":"claude-opus-4"}),
    );
    assert_eq!(named["bot"]["provider_connected"], false);
    hexbot_core::providers::set_key(h, "anthropic", "sk-ant").unwrap();
    let bot = call(h, "alice", "hexbot.bots.get", json!({"name":"named"}))["bot"].clone();
    assert_eq!(bot["provider_connected"], true);
    // A bot's own endpoint, in its profile, counts for that bot.
    let local = call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"local","provider":"custom:lab","model":"lab-model"}),
    );
    assert_eq!(local["bot"]["provider_connected"], false);
    let profile = catalog::profile(h, "local").unwrap();
    let mut cfg = hexbot_core::common::read_config(&profile).unwrap();
    cfg["providers"] = json!({"lab":{"api":"https://lab.test/v1","api_key":"lab-secret"}});
    hexbot_core::common::write_config(&profile, &cfg).unwrap();
    let bot = call(h, "alice", "hexbot.bots.get", json!({"name":"local"}))["bot"].clone();
    assert_eq!(bot["provider_connected"], true);
}

#[test]
fn bots_and_rooms_pin_and_unpin_and_keep_their_place_when_pinned_again() {
    let home = setup();
    let h = home.path();
    create(h);
    let pinned = call(
        h,
        "alice",
        "hexbot.bots.pin",
        json!({"name":"research-owl"}),
    );
    let at = pinned["bot"]["pinned_at"].as_f64().unwrap();
    let again = call(
        h,
        "alice",
        "hexbot.bots.pin",
        json!({"name":"research-owl","pinned":true}),
    );
    assert_eq!(again["bot"]["pinned_at"].as_f64(), Some(at));
    let listed = call(h, "alice", "hexbot.bots.list", json!({}));
    assert_eq!(listed["bots"][0]["pinned_at"].as_f64(), Some(at));
    let unpinned = call(
        h,
        "alice",
        "hexbot.bots.pin",
        json!({"name":"research-owl","pinned":false}),
    );
    assert!(unpinned["bot"]["pinned_at"].is_null());
    assert!(
        catalog::call(h, "bob", "hexbot.bots.pin", &json!({"name":"research-owl"}))
            .unwrap()
            .is_err()
    );

    let room = |method: &str, p: Value| rooms::call(h, "alice", method, &p).unwrap().unwrap();
    let id = room(
        "hexbot.rooms.create",
        json!({"name":"Plans","members":["research-owl"]}),
    )["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(room("hexbot.rooms.get", json!({"id":id}))["room"]["pinned_at"].is_null());
    let at = room("hexbot.rooms.pin", json!({"id":id}))["room"]["pinned_at"]
        .as_f64()
        .unwrap();
    assert_eq!(
        room("hexbot.rooms.pin", json!({"id":id}))["room"]["pinned_at"].as_f64(),
        Some(at)
    );
    assert_eq!(
        room("hexbot.rooms.list", json!({}))["rooms"][0]["pinned_at"].as_f64(),
        Some(at)
    );
    assert!(
        rooms::call(h, "bob", "hexbot.rooms.pin", &json!({"id":id}))
            .unwrap()
            .is_err()
    );
    assert!(
        room("hexbot.rooms.pin", json!({"id":id,"pinned":false}))["room"]["pinned_at"].is_null()
    );
    // A deleted room takes its pin with it.
    room("hexbot.rooms.pin", json!({"id":id}));
    db::open(h)
        .unwrap()
        .execute("DELETE FROM rooms WHERE id=?", [&id])
        .unwrap();
    let left: i64 = db::open(h)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM room_pins", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
}
#[test]
fn the_primary_bot_starts_pinned_and_stays_unpinned_once_unpinned() {
    let home = setup();
    let h = home.path();
    let primary = call(
        h,
        "alice",
        "hexbot.bots.create_primary",
        json!({"model":"model-a","provider":"openai"}),
    );
    assert!(primary["bot"]["pinned_at"].is_number());
    call(
        h,
        "alice",
        "hexbot.bots.pin",
        json!({"name":"hexbot","pinned":false}),
    );
    db::migrate(h).unwrap();
    assert!(
        call(h, "alice", "hexbot.bots.get", json!({"name":"hexbot"}))["bot"]["pinned_at"].is_null()
    );

    // A bot made primary later is pinned too.
    create(h);
    call(
        h,
        "bob",
        "hexbot.bots.create",
        json!({"name":"owl","model":"model-a","provider":"openai"}),
    );
    let promoted = call(h, "bob", "hexbot.bots.set_primary", json!({"name":"owl"}));
    assert!(promoted["bot"]["pinned_at"].is_number());
    assert!(
        call(
            h,
            "alice",
            "hexbot.bots.get",
            json!({"name":"research-owl"})
        )["bot"]["pinned_at"]
            .is_null()
    );
}

#[test]
fn an_upgrade_pins_the_primary_bot_it_already_has() {
    let home = setup();
    let h = home.path();
    let conn = db::open(h).unwrap();
    conn.execute_batch("INSERT INTO bots(name,owner_id,is_primary,created_at) VALUES ('hexbot','alice',1,5),('owl','alice',0,6); ALTER TABLE bots DROP COLUMN pinned_at;").unwrap();
    db::migrate(h).unwrap();
    let pins = |name: &str| -> Option<f64> {
        conn.query_row("SELECT pinned_at FROM bots WHERE name=?", [name], |r| {
            r.get(0)
        })
        .unwrap()
    };
    assert_eq!(pins("hexbot"), Some(5.0));
    assert_eq!(pins("owl"), None);
}
#[test]
fn lifecycle_preserves_memory_and_reopens_archived_sections() {
    let home = setup();
    let h = home.path();
    computer(h, &h.join("absent-binary"));
    let created = create(h);
    let bot = &created["bot"];
    assert_eq!(bot["display_name"], "Research Owl");
    assert_eq!(bot["sections_total"], 1);
    assert!(bot["persona"].as_str().unwrap().contains("Research Owl"));
    assert!(bot["persona_updated_at"].as_f64().unwrap() > 0.0);
    assert_eq!(bot["model"], "model-a");
    let id = created["section"]["id"].as_str().unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["title"],
        "General"
    );
    let memory = MemoryStore::new(h.to_path_buf());
    memory
        .set_bot("alice", "research-owl", "Durable memory")
        .unwrap();
    memory
        .add_note("alice", "research-owl", "A day's note", |_, _| Ok(()))
        .unwrap();
    runtime_store::append(h, id, json!({"role":"user","text":"First message"})).unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["message_count"],
        1
    );
    let archived = call(h, "alice", "hexbot.sections.archive", json!({"id":id}));
    assert!(archived["section"]["archived_at"].is_number());
    assert_eq!(
        call(h, "alice", "hexbot.sections.list", json!({}))["sections"],
        json!([])
    );
    call(h, "alice", "hexbot.sections.unarchive", json!({"id":id}));
    call(
        h,
        "alice",
        "hexbot.sections.rename",
        json!({"id":id,"title":" Next task "}),
    );
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["title"],
        "Next task"
    );
    db::open(h)
        .unwrap()
        .execute("UPDATE sections SET done_at=5 WHERE id=?", [id])
        .unwrap();
    assert!(
        call(h, "alice", "hexbot.sections.mark_read", json!({"id":id}))["section"]["done_at"]
            .is_null()
    );
    // An app's touch as the reply lands, after the phone read it, keeps it read.
    let touched = call(h, "alice", "hexbot.sections.touch", json!({"id":id}))["section"].clone();
    assert!(touched["done_at"].is_null());
    assert!(touched["updated_at"].as_f64().unwrap() > 5.0);
    let rejected = catalog::call(h, "alice", "hexbot.sections.delete", &json!({"id":id}))
        .unwrap()
        .unwrap_err();
    assert_eq!(rejected.code, 4202);
    assert_eq!(runtime_store::history(h, id).unwrap().len(), 1);
    assert_eq!(
        call(
            h,
            "alice",
            "hexbot.sections.create",
            json!({"bot":"research-owl"})
        )["section"]["id"],
        id
    );
    assert_eq!(
        memory.get_bot("alice", "research-owl").unwrap()["memory_md"],
        "Durable memory"
    );
    let updated = call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","display_name":"Owl","persona":"Custom soul","model":"model-b","tools":["files"],"dream_enabled":false,"workdir":" /tmp/work ","approval_mode":"off"}),
    );
    assert_eq!(updated["bot"]["approval_mode"], "off");
    assert_eq!(updated["bot"]["persona"], "Custom soul");
    assert_eq!(updated["bot"]["tools"], json!(["files"]));
    assert_eq!(updated["bot"]["workdir"], "/tmp/work");
    assert_eq!(updated["bot"]["dream_enabled"], false);
    assert_eq!(updated["bot"]["reasoning_effort"], Value::Null);
    let updated = call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","reasoning_effort":"high"}),
    );
    assert_eq!(updated["bot"]["reasoning_effort"], "high");
    assert_eq!(updated["bot"]["model"], "model-b");
    assert_eq!(
        catalog::call(
            h,
            "alice",
            "hexbot.bots.update",
            &json!({"name":"research-owl","reasoning_effort":"loud"})
        )
        .unwrap()
        .unwrap_err()
        .code,
        4202
    );
    let updated = call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","reasoning_effort":null}),
    );
    assert_eq!(updated["bot"]["reasoning_effort"], Value::Null);
    call(
        h,
        "alice",
        "hexbot.bots.delete",
        json!({"name":"research-owl"}),
    );
    // The profile goes with its notes; only the memory file is kept aside.
    assert!(!h.join("profiles/research-owl").exists());
    let archived = fs::read_dir(h.join("runtime/deleted-bots"))
        .unwrap()
        .next()
        .unwrap()
        .unwrap()
        .path()
        .join("MEMORY.md");
    assert_eq!(fs::read_to_string(archived).unwrap(), "Durable memory");
    assert_eq!(
        call(h, "alice", "hexbot.bots.list", json!({}))["bots"],
        json!([])
    );
}
#[test]
fn owner_checks_cover_reads_writes_and_listing() {
    let home = setup();
    let h = home.path();
    let created = create(h);
    let id = created["section"]["id"].as_str().unwrap();
    for user in ["bob", "local"] {
        for (method, p) in [
            ("hexbot.bots.get", json!({"name":"research-owl"})),
            (
                "hexbot.bots.update",
                json!({"name":"research-owl","persona":"wrong"}),
            ),
            ("hexbot.bots.delete", json!({"name":"research-owl"})),
            ("hexbot.sections.rename", json!({"id":id,"title":"wrong"})),
            ("hexbot.sections.delete", json!({"id":id})),
            ("hexbot.sections.close", json!({"id":id})),
        ] {
            assert_eq!(
                catalog::call(h, user, method, &p)
                    .unwrap()
                    .unwrap_err()
                    .code,
                4302
            );
        }
    }
    assert_eq!(
        call(h, "bob", "hexbot.bots.list", json!({}))["bots"],
        json!([])
    );
    // Asking for everyone's bots still lists only the caller's.
    assert_eq!(
        call(h, "bob", "hexbot.bots.list", json!({"all":true}))["bots"],
        json!([])
    );
    db::open(h)
        .unwrap()
        .execute("UPDATE users SET disabled_at=1 WHERE id='alice'", [])
        .unwrap();
    assert_eq!(
        catalog::bot(h, "alice", "research-owl").unwrap_err().code,
        4302
    );
}
#[test]
fn validates_all_fields_before_writes_and_rejects_path_escape() {
    let home = setup();
    let h = home.path();
    create(h);
    for name in [
        "../escape",
        "/tmp/escape",
        "bad/name",
        "root",
        "default",
        "Upper",
    ] {
        assert_eq!(
            catalog::call(h, "alice", "hexbot.bots.create", &json!({"name":name}))
                .unwrap()
                .unwrap_err()
                .code,
            4202
        );
    }
    for p in [
        json!({"notify":"yes"}),
        json!({"approval_mode":"auto"}),
        json!({"tools":["invalid"]}),
        json!({"skills":[1]}),
        json!({"workdir":" "}),
        json!({"avatar":"not-an-image"}),
    ] {
        let mut p = p;
        p["name"] = json!("research-owl");
        p["persona"] = json!("Must not replace");
        assert!(
            catalog::call(h, "alice", "hexbot.bots.update", &p)
                .unwrap()
                .is_err()
        );
        assert_ne!(
            catalog::bot(h, "alice", "research-owl").unwrap()["persona"],
            "Must not replace"
        );
    }
    assert_eq!(
        catalog::call(
            h,
            "alice",
            "hexbot.bots.create",
            &json!({"name":"research-owl"})
        )
        .unwrap()
        .unwrap_err()
        .code,
        4208
    );
}
#[test]
fn peer_thread_reads_legacy_transcripts_and_optional_purge_keeps_them() {
    let home = setup();
    let h = home.path();
    let created = create(h);
    let id = created["section"]["id"].as_str().unwrap();
    peer_thread(home.path(), id);
    let conn = rusqlite::Connection::open(h.join("profiles/research-owl/state.db")).unwrap();
    conn.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT)").unwrap();
    conn.execute("INSERT INTO sessions VALUES (?)", [id])
        .unwrap();
    conn.execute(
        "INSERT INTO messages VALUES (1,?,'assistant','Stored reply')",
        [id],
    )
    .unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["message_count"],
        1
    );
    call(
        h,
        "alice",
        "hexbot.sections.delete",
        json!({"id":id,"purge_memory":false}),
    );
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
}
#[test]
fn skill_selection_and_avatar_use_existing_profile_files() {
    let home = setup();
    let h = home.path();
    create(h);
    let skill = h.join("profiles/research-owl/skills/notes");
    fs::create_dir_all(&skill).unwrap();
    fs::write(skill.join("SKILL.md"), "Notes").unwrap();
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","skills":[]}),
    );
    assert_eq!(
        call(
            h,
            "alice",
            "profiles.describe",
            json!({"name":"research-owl"})
        )["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "notes")
            .unwrap()["enabled"],
        false
    );
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","skills":["notes"]}),
    );
    assert_eq!(
        call(
            h,
            "alice",
            "profiles.describe",
            json!({"name":"research-owl"})
        )["skills"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["name"] == "notes")
            .unwrap()["enabled"],
        true
    );
    let image = "data:image/png;base64,iVBORw0KGgo=";
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","avatar":image}),
    );
    assert_eq!(
        catalog::bot(h, "alice", "research-owl").unwrap()["avatar"]["data"],
        image
    );
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","avatar":null}),
    );
    assert!(catalog::bot(h, "alice", "research-owl").unwrap()["avatar"].is_null());
}
#[test]
fn a_picked_face_is_kept_with_its_picture_until_the_picture_changes() {
    let home = setup();
    let h = home.path();
    let image = "data:image/png;base64,iVBORw0KGgo=";
    let created = call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"owl","model":"model-a","provider":"openai","avatar":image,
               "face":{"shape":"pill","color":"orange"}}),
    );
    let face = json!({"shape":"pill","color":"orange"});
    assert_eq!(created["bot"]["face"], face);
    assert_eq!(
        call(h, "alice", "hexbot.bots.get", json!({"name":"owl"}))["bot"]["face"],
        face
    );
    let listed = call(h, "alice", "hexbot.bots.list", json!({}));
    assert_eq!(listed["bots"][0]["face"], face);

    // Another face replaces it with its picture; editing anything else keeps it.
    let next = json!({"shape":"round","color":"blue"});
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":image,"face":next}),
    );
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","description":"Reads"}),
    );
    assert_eq!(catalog::bot(h, "alice", "owl").unwrap()["face"], next);

    // A photo from a client that knows nothing of faces drops the stale face.
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":image}),
    );
    assert!(catalog::bot(h, "alice", "owl").unwrap()["face"].is_null());
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":image,"face":next}),
    );
    call(
        h,
        "alice",
        "profiles.set_asset",
        json!({"name":"owl","asset":"avatar","clear":true}),
    );
    // Without its picture the bot draws the face it picked, live.
    let cleared = catalog::bot(h, "alice", "owl").unwrap();
    assert_eq!(cleared["face"], next);
    assert!(cleared["avatar"].is_null());

    // A face alone would sit on a photo it does not describe.
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":image}),
    );
    for patch in [
        json!({"name":"owl","face":next}),
        json!({"name":"owl","avatar":null,"face":next}),
    ] {
        let error = catalog::call(h, "alice", "hexbot.bots.update", &patch)
            .unwrap()
            .unwrap_err();
        assert_eq!(
            (error.code, error.message.as_str()),
            (4202, "face needs the avatar it describes")
        );
    }
    let photo = catalog::bot(h, "alice", "owl").unwrap();
    assert!(photo["face"].is_null() && !photo["avatar"].is_null());
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","face":null}),
    );

    for bad in [
        json!("pill"),
        json!({"shape":"pill"}),
        json!({"shape":"pill","color":"Orange"}),
        json!({"shape":"pill","color":"orange","eyes":"white"}),
        json!({"shape":"../x","color":"orange"}),
    ] {
        assert_eq!(
            catalog::call(
                h,
                "alice",
                "hexbot.bots.update",
                &json!({"name":"owl","face":bad})
            )
            .unwrap()
            .unwrap_err()
            .code,
            4202
        );
    }

    // A file that is not a face reads as none.
    fs::write(h.join("profiles/owl/assets/face.json"), "not json").unwrap();
    assert!(catalog::bot(h, "alice", "owl").unwrap()["face"].is_null());
}
#[test]
fn a_bot_keeps_its_own_random_face_whatever_it_is_called() {
    let home = setup();
    let h = home.path();
    let mut faces = Vec::new();
    for name in ["owl", "fox", "elk"] {
        let created = call(
            h,
            "alice",
            "hexbot.bots.create",
            json!({"name":name,"display_name":"network","model":"model-a","provider":"openai"}),
        );
        let face = created["bot"]["face"].clone();
        assert!(face["shape"].is_string() && face["color"].is_string());
        assert!(created["bot"]["avatar"].is_null());
        faces.push(face);
    }
    // Same name, three different faces: none comes from the name.
    assert!(faces[0] != faces[1] && faces[1] != faces[2] && faces[0] != faces[2]);

    let face = faces[0].clone();
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","display_name":"Night owl"}),
    );
    assert_eq!(catalog::bot(h, "alice", "owl").unwrap()["face"], face);

    // A photo puts the face aside; taking the photo away brings it back.
    let image = "data:image/png;base64,iVBORw0KGgo=";
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":image}),
    );
    let photo = catalog::bot(h, "alice", "owl").unwrap();
    assert!(photo["face"].is_null() && !photo["avatar"].is_null());
    assert_eq!(photo["kept_face"], face);
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","avatar":null}),
    );
    let back = catalog::bot(h, "alice", "owl").unwrap();
    assert_eq!(back["face"], face);
    assert!(back["kept_face"].is_null());
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","face":null}),
    );
    assert_eq!(catalog::bot(h, "alice", "owl").unwrap()["face"], face);

    // A face the client chose is the one it keeps.
    let chosen = json!({"shape":"cloud","color":"teal"});
    let created = call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"yak","model":"model-a","provider":"openai","face":chosen}),
    );
    assert_eq!(created["bot"]["face"], chosen);
}
#[test]
fn bots_from_before_stored_faces_keep_the_face_their_name_gave() {
    let home = setup();
    let h = home.path();
    let image = "data:image/png;base64,iVBORw0KGgo=";
    for name in ["owl", "fox"] {
        call(
            h,
            "alice",
            "hexbot.bots.create",
            json!({"name":name,"display_name":"network","model":"model-a","provider":"openai"}),
        );
    }
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"fox","avatar":image}),
    );
    // As an older daemon left them: no face file of any kind.
    for name in ["owl", "fox"] {
        let assets = h.join(format!("profiles/{name}/assets"));
        let _ = fs::remove_file(assets.join("face.json"));
        let _ = fs::remove_file(assets.join("face.kept.json"));
    }
    catalog::keep_name_faces(h).unwrap();
    assert_eq!(
        catalog::bot(h, "alice", "owl").unwrap()["face"],
        json!({"shape":"square","color":"violet"})
    );
    call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"owl","display_name":"Router"}),
    );
    catalog::keep_name_faces(h).unwrap();
    assert_eq!(
        catalog::bot(h, "alice", "owl").unwrap()["face"],
        json!({"shape":"square","color":"violet"})
    );
    // A photo stays a photo.
    let fox = catalog::bot(h, "alice", "fox").unwrap();
    assert!(fox["face"].is_null() && !fox["avatar"].is_null());

    // A face put aside for a photo that is gone comes back, not the name's.
    let kept = json!({"shape":"cloud","color":"pink"});
    let assets = h.join("profiles/fox/assets");
    fs::remove_file(assets.join("avatar.png")).unwrap();
    fs::write(assets.join("face.kept.json"), kept.to_string()).unwrap();
    catalog::keep_name_faces(h).unwrap();
    assert_eq!(catalog::bot(h, "alice", "fox").unwrap()["face"], kept);
}
#[cfg(unix)]
#[test]
fn a_profile_that_cannot_be_read_does_not_stop_a_new_face() {
    let home = setup();
    let h = home.path();
    call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"owl","model":"model-a","provider":"openai"}),
    );
    let assets = h.join("profiles/owl/assets");
    fs::remove_dir_all(&assets).unwrap();
    let elsewhere = tempfile::tempdir().unwrap();
    std::os::unix::fs::symlink(elsewhere.path(), &assets).unwrap();
    let created = call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"fox","model":"model-a","provider":"openai"}),
    );
    assert!(created["bot"]["face"]["shape"].is_string());
    catalog::keep_name_faces(h).unwrap();
}
#[test]
fn hexbot_is_a_hexagon_unless_a_face_is_picked() {
    let home = setup();
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create_primary",
        json!({}),
    );
    assert_eq!(created["bot"]["face"]["shape"], "hexagon");
}
#[test]
fn hexbot_keeps_the_face_it_is_created_with() {
    let home = setup();
    let h = home.path();
    let face = json!({"shape":"pill","color":"orange"});
    let created = call(
        h,
        "alice",
        "hexbot.bots.create_primary",
        json!({"avatar":"data:image/png;base64,iVBORw0KGgo=","face":face}),
    );
    assert_eq!(created["bot"]["face"], face);
}
#[cfg(unix)]
#[test]
fn refuses_symlink_profile_reads_and_mutations() {
    let home = setup();
    let h = home.path();
    create(h);
    let outside = tempfile::tempdir().unwrap();
    let file = h.join("profiles/research-owl/SOUL.md");
    fs::remove_file(&file).unwrap();
    fs::write(outside.path().join("soul"), "Private").unwrap();
    std::os::unix::fs::symlink(outside.path().join("soul"), file).unwrap();
    assert_eq!(
        catalog::bot(h, "alice", "research-owl").unwrap_err().code,
        4202
    );
    assert_eq!(
        catalog::call(
            h,
            "alice",
            "hexbot.bots.update",
            &json!({"name":"research-owl","persona":"Changed"})
        )
        .unwrap()
        .unwrap_err()
        .code,
        4202
    );
    assert_eq!(
        fs::read_to_string(outside.path().join("soul")).unwrap(),
        "Private"
    );
}

#[test]
fn peer_thread_purges_legacy_session_keys_and_compression_descendants() {
    let home = setup();
    let h = home.path();
    let created = create(h);
    let id = created["section"]["id"].as_str().unwrap();
    peer_thread(home.path(), id);
    let conn = rusqlite::Connection::open(h.join("profiles/research-owl/state.db")).unwrap();
    conn.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY,session_key TEXT,parent_session_id TEXT);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT)").unwrap();
    conn.execute("INSERT INTO sessions VALUES ('parent',?,NULL)", [id])
        .unwrap();
    conn.execute_batch("INSERT INTO sessions VALUES ('compressed','other-key','parent'),('unrelated','different',NULL); INSERT INTO messages VALUES (1,'parent','user','Earlier'),(2,'compressed','assistant','Later'),(3,'unrelated','user','Keep')").unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["message_count"],
        2
    );
    call(h, "alice", "hexbot.sections.delete", json!({"id":id}));
    assert_eq!(
        conn.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get::<_, i64>(0))
            .unwrap(),
        1
    );
    assert_eq!(
        conn.query_row("SELECT content FROM messages", [], |r| r
            .get::<_, String>(0))
            .unwrap(),
        "Keep"
    );
}
#[test]
fn incidents_take_precedence_and_clear_status_resolves_them() {
    let home = setup();
    let h = home.path();
    create(h);
    let conn = db::open(h).unwrap();
    conn.execute_batch("INSERT INTO bot_incidents(id,bot,kind,text,created_at) VALUES ('incident','research-owl','turn_failed','Provider disconnected',1)").unwrap();
    let bot = catalog::bot(h, "alice", "research-owl").unwrap();
    assert_eq!(bot["status"], "stopped");
    assert_eq!(bot["status_detail"]["action"]["kind"], "retry");
    let cleared = call(
        h,
        "alice",
        "hexbot.bots.clear_status",
        json!({"name":"research-owl"}),
    );
    assert_eq!(cleared["bot"]["status"], "idle");
}

#[test]
fn bot_reads_skip_stale_retry_causes_and_show_the_latest_remaining_incident() {
    let home = setup();
    let h = home.path();
    let section = create(h)["section"]["id"].as_str().unwrap().to_owned();
    let conn = db::open(h).unwrap();
    conn.execute_batch("INSERT INTO bots(name,owner_id) VALUES('writer','alice');
        INSERT INTO sections(id,bot,owner_id) VALUES('other-bot','writer','alice'),('foreign-section','research-owl','bob');
        INSERT INTO rooms(id,name,owner_id,archived_at) VALUES('room','Room','alice',1),('foreign','Foreign','bob',NULL);
        INSERT INTO room_members(room_id,member_kind,member_id) VALUES('room','bot','research-owl'),('foreign','bot','research-owl');
        INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES('room','research-owl','stored'),('foreign','research-owl','foreign-stored'),('room','writer','wrong-bot-stored');
        INSERT INTO bot_incidents(id,bot,kind,text,created_at) VALUES('older','research-owl','turn_failed','Global failure',1);").unwrap();
    call(h, "alice", "hexbot.sections.archive", json!({"id":section}));
    let native = runtime_store::open(h).unwrap();
    // Native metadata must not turn archived, foreign, or wrongly mapped
    // conversations into hidden jobs. A pending deletion can retain its row.
    for stored in [
        section.as_str(),
        "other-bot",
        "foreign-section",
        "foreign-stored",
        "wrong-bot-stored",
        "tombstoned",
        "hidden",
        "foreign-native",
        "other-bot-native",
    ] {
        let (owner, bot) = match stored {
            "foreign-native" => ("bob", "research-owl"),
            "other-bot-native" => ("alice", "writer"),
            _ => ("alice", "research-owl"),
        };
        native
            .execute(
                "INSERT INTO native_sessions(stored_id,owner,bot,prompt) VALUES(?,?,?,'')",
                rusqlite::params![stored, owner, bot],
            )
            .unwrap();
    }
    native
        .execute("INSERT INTO native_deleted VALUES('tombstoned')", [])
        .unwrap();
    for (kind, stored, room, expected) in [
        (
            "turn_failed",
            Some(section.as_str()),
            None,
            "Global failure",
        ),
        ("turn_failed", Some("deleted"), None, "Global failure"),
        ("turn_failed", Some("tombstoned"), None, "Global failure"),
        (
            "turn_failed",
            Some("foreign-native"),
            None,
            "Global failure",
        ),
        (
            "turn_failed",
            Some("other-bot-native"),
            None,
            "Global failure",
        ),
        ("turn_failed", Some("hidden"), None, "Latest failure"),
        ("turn_failed", Some("other-bot"), None, "Global failure"),
        (
            "turn_failed",
            Some("foreign-section"),
            None,
            "Global failure",
        ),
        (
            "turn_failed",
            Some("foreign-stored"),
            None,
            "Global failure",
        ),
        (
            "turn_failed",
            Some("wrong-bot-stored"),
            None,
            "Global failure",
        ),
        ("turn_failed", None, Some("deleted-room"), "Global failure"),
        ("turn_failed", None, Some("foreign"), "Global failure"),
        ("turn_failed", Some("stored"), None, "Latest failure"),
        ("turn_failed", None, Some("room"), "Latest failure"),
        ("turn_failed", None, None, "Latest failure"),
        (
            "connector_error",
            Some("deleted"),
            Some("deleted-room"),
            "Latest failure",
        ),
    ] {
        conn.execute("DELETE FROM bot_incidents WHERE id='latest'", [])
            .unwrap();
        conn.execute("INSERT INTO bot_incidents(id,bot,section_id,room_id,kind,connector,text,created_at) VALUES('latest','research-owl',?,?,?,'github','Latest failure',2)", rusqlite::params![stored, room, kind]).unwrap();
        let get = call(
            h,
            "alice",
            "hexbot.bots.get",
            json!({"name":"research-owl"}),
        );
        let list = call(h, "alice", "hexbot.bots.list", json!({}));
        for bot in [&get["bot"], &list["bots"][0]] {
            assert_eq!(bot["status"], "stopped");
            assert_eq!(
                bot["status_detail"]["text"], expected,
                "{stored:?} {room:?}"
            );
            if stored == Some("stored") {
                assert_eq!(bot["status_detail"]["room_id"], "room");
            }
        }
    }
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM bot_incidents WHERE resolved_at IS NOT NULL",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    conn.execute_batch("DELETE FROM bot_incidents WHERE id='older'; UPDATE bot_incidents SET kind='turn_failed',room_id='deleted-room';").unwrap();
    assert_eq!(
        catalog::bot(h, "alice", "research-owl").unwrap()["status"],
        "idle"
    );
}

#[test]
fn section_deletion_resolves_only_its_bots_private_retry() {
    let home = setup();
    let h = home.path();
    let section = create(h)["section"]["id"].as_str().unwrap().to_owned();
    peer_thread(h, &section);
    // An older daemon could leave another section; create now opens the chat.
    let sibling = "legacy-sibling";
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO sections(id,bot,owner_id) VALUES(?,'research-owl','alice')",
            [sibling],
        )
        .unwrap();
    call(h, "bob", "hexbot.bots.create", json!({"name":"writer"}));
    let conn = db::open(h).unwrap();
    let mut incidents = Vec::new();
    for (bot, kind, context) in [
        ("research-owl", "turn_failed", json!({"section_id":section})),
        ("research-owl", "turn_failed", json!({"section_id":sibling})),
        ("research-owl", "turn_failed", json!({})),
        (
            "research-owl",
            "turn_failed",
            json!({"section_id":section,"room_id":"room"}),
        ),
        (
            "research-owl",
            "connector_error",
            json!({"section_id":section,"connector":"github"}),
        ),
        ("writer", "turn_failed", json!({"section_id":section})),
    ] {
        incidents.push(settings::record_incident(h, bot, kind, "Failure", &context).unwrap());
    }
    conn.execute(
        "UPDATE bot_incidents SET created_at=0 WHERE id=?",
        [incidents[4]["id"].as_str().unwrap()],
    )
    .unwrap();
    call(h, "alice", "hexbot.sections.delete", json!({"id":section}));
    for (index, row) in incidents.iter().enumerate() {
        let resolved: Option<f64> = conn
            .query_row(
                "SELECT resolved_at FROM bot_incidents WHERE id=?",
                [row["id"].as_str().unwrap()],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(resolved.is_some(), index == 0, "{row}");
    }
    // Ignore failures from a section deleted by an older daemon without
    // resolving its unrelated connector, global, room or sibling incidents.
    conn.execute(
        "UPDATE bot_incidents SET resolved_at=NULL WHERE id=?",
        [incidents[0]["id"].as_str().unwrap()],
    )
    .unwrap();
    let bot = catalog::bot(h, "alice", "research-owl").unwrap();
    assert_eq!(bot["status"], "stopped");
    assert_ne!(bot["status_detail"]["section_id"], json!(section));
}

#[test]
fn section_deletion_preserves_owned_room_mappings_even_when_ambiguous() {
    for mapping in ["unique", "ambiguous", "foreign", "other-bot"] {
        let home = setup();
        let h = home.path();
        let section = create(h)["section"]["id"].as_str().unwrap().to_owned();
        peer_thread(h, &section);
        let conn = db::open(h).unwrap();
        conn.execute_batch("INSERT INTO rooms(id,name,owner_id) VALUES('one','One','alice'),('two','Two','alice'),('foreign','Foreign','bob');").unwrap();
        let (room, bot) = match mapping {
            "foreign" => ("foreign", "research-owl"),
            "other-bot" => ("one", "writer"),
            _ => ("one", "research-owl"),
        };
        conn.execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES(?,?,?)",
            rusqlite::params![room, bot, section],
        )
        .unwrap();
        if mapping == "ambiguous" {
            conn.execute("INSERT INTO room_sessions(room_id,bot,stored_session_id) VALUES('two','research-owl',?)", [&section]).unwrap();
        }
        conn.execute("INSERT INTO bot_incidents(id,bot,section_id,kind,text,created_at) VALUES('legacy','research-owl',?,'turn_failed','Failure',1)", [&section]).unwrap();
        call(h, "alice", "hexbot.sections.delete", json!({"id":section}));
        let resolved: Option<f64> = conn
            .query_row(
                "SELECT resolved_at FROM bot_incidents WHERE id='legacy'",
                [],
                |r| r.get(0),
            )
            .unwrap();
        assert_eq!(
            resolved.is_none(),
            matches!(mapping, "unique" | "ambiguous"),
            "{mapping}"
        );
    }
}

#[test]
fn create_accepts_explicit_empty_tool_selection_before_registry_insert() {
    let home = setup();
    computer(home.path(), &home.path().join("absent-binary"));
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        json!({"name":"no-tools","tools":[]}),
    );
    assert_eq!(created["bot"]["tools"], json!([]));
}

#[test]
fn every_bot_has_computer_use_once_it_is_set_up_and_never_the_daemons_code_or_browser() {
    let home = setup();
    computer(home.path(), Path::new("/bin/sh"));
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        json!({"name":"no-tools","tools":[]}),
    );
    // Computer Use is a connector now, not one of the bot's tool switches.
    assert_eq!(created["bot"]["tools"], json!([]));
    assert!(hexbot_core::machines::computer_use_on(home.path(), "no-tools").unwrap());
    // Older clients still send the tools Computer Use replaced, and Computer
    // use itself; they are dropped.
    let bot = call(
        home.path(),
        "alice",
        "hexbot.bots.update",
        json!({"name":"no-tools","tools":["files","code_execution","browser","computer_use"]}),
    )["bot"]
        .clone();
    assert_eq!(bot["tools"], json!(["files"]));
    assert!(hexbot_core::machines::computer_use_on(home.path(), "no-tools").unwrap());
    let available = bot["available_tools"].as_array().unwrap();
    assert!(!available.contains(&json!("code_execution")));
    assert!(!available.contains(&json!("browser")));
}

#[test]
fn tools_not_set_up_are_hidden_and_dropped_on_save() {
    let home = setup();
    let absent = home.path().join("absent-binary");
    hexbot_core::common::write_config(
        home.path(),
        &json!({"computer_use":{"command":absent},"tts":{"provider":"edge","edge":{"command":absent}}}),
    )
    .unwrap();
    create(home.path());
    let bot = call(
        home.path(),
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","tools":["files","voice","computer_use"]}),
    )["bot"]
        .clone();
    assert_eq!(bot["tools"], json!(["files"]));
    let available = bot["available_tools"].as_array().unwrap();
    assert!(available.contains(&json!("files")));
    assert!(!available.contains(&json!("voice")));
    assert!(!available.contains(&json!("computer_use")));
}

#[test]
fn combined_model_and_tool_edits_use_the_pending_provider() {
    let home = setup();
    computer(home.path(), &home.path().join("absent-binary"));
    create(home.path());
    // No provider key is needed by Ollama. The original provider cannot run Vision.
    let changed = call(
        home.path(),
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","provider":"ollama","tools":["vision"]}),
    );
    assert_eq!(changed["bot"]["tools"], json!(["vision"]));
    let changed = call(
        home.path(),
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","provider":"codex","tools":["vision"]}),
    );
    assert_eq!(changed["bot"]["tools"], json!([]));
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        json!({"name":"local-vision","provider":"ollama","tools":["vision"]}),
    );
    assert_eq!(created["bot"]["tools"], json!(["vision"]));
}

#[test]
fn empty_native_history_never_resurrects_legacy_messages() {
    let home = setup();
    let h = home.path();
    let created = create(h);
    let id = created["section"]["id"].as_str().unwrap();
    let legacy = rusqlite::Connection::open(h.join("profiles/research-owl/state.db")).unwrap();
    legacy.execute_batch("CREATE TABLE sessions(id TEXT PRIMARY KEY);CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,active INTEGER)").unwrap();
    legacy
        .execute("INSERT INTO sessions VALUES (?)", [id])
        .unwrap();
    legacy
        .execute(
            "INSERT INTO messages VALUES (1,?,'user','Current',1),(2,?,'user','Inactive',0)",
            [id, id],
        )
        .unwrap();
    let old = catalog::section(h, "alice", id).unwrap();
    assert_eq!(old["message_count"], 1);
    assert_eq!(old["preview"], "Current");
    let native = runtime_store::open(h).unwrap();
    native.execute("INSERT INTO native_sessions(stored_id,owner,bot,prompt) VALUES (?,'alice','research-owl','')",[id]).unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["message_count"],
        0
    );
    assert_eq!(catalog::section(h, "alice", id).unwrap()["preview"], "");
    native.execute("DELETE FROM native_sessions", []).unwrap();
    native.execute("INSERT INTO native_pi_journal(journal_id,session_id,raw_json,active) VALUES ('rewound',?,'{}',0)",[id]).unwrap();
    assert_eq!(
        catalog::section(h, "alice", id).unwrap()["message_count"],
        0
    );
}

#[test]
fn peer_thread_failed_section_delete_removes_tombstone() {
    let home = setup();
    let created = create(home.path());
    let id = created["section"]["id"].as_str().unwrap();
    peer_thread(home.path(), id);
    runtime_store::mark_deleted(home.path(), id).unwrap();
    db::open(home.path()).unwrap().execute_batch("CREATE TRIGGER refuse_delete BEFORE DELETE ON sections BEGIN SELECT RAISE(FAIL, 'busy'); END;").unwrap();
    assert!(
        catalog::call(
            home.path(),
            "alice",
            "hexbot.sections.delete",
            &json!({"id":id})
        )
        .unwrap()
        .is_err()
    );
    assert!(catalog::section(home.path(), "alice", id).is_ok());
    runtime_store::append(
        home.path(),
        id,
        json!({"role":"user","text":"Still usable"}),
    )
    .unwrap();
}

#[test]
fn bot_and_workspace_dirs_never_open_the_hexbot_home() {
    let home = setup();
    let h = home.path();
    create(h);
    db::open(h)
        .unwrap()
        .execute("UPDATE users SET role='admin' WHERE id='alice'", [])
        .unwrap();
    let outside = tempfile::tempdir().unwrap();
    let mut refused = vec![
        h.to_path_buf(),
        h.join("profiles/research-owl"),
        h.join("bin"),
        h.join("profiles/future-bot"),
        outside.path().join("../escape"),
    ];
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(h, outside.path().join("home-link")).unwrap();
        refused.push(outside.path().join("home-link/profiles/research-owl"));
    }
    for workdir in refused {
        for (method, p) in [
            (
                "hexbot.bots.update",
                json!({"name":"research-owl","workdir":workdir}),
            ),
            (
                "hexbot.bots.create",
                json!({"name":"second-owl","workdir":workdir}),
            ),
        ] {
            let error = catalog::call(h, "alice", method, &p).unwrap().unwrap_err();
            assert_eq!(error.code, 4202, "{method} {}", workdir.display());
        }
        assert!(
            hexbot_core::settings::update(h, "alice", &json!({"workspace_dir":workdir})).is_err()
        );
    }
    assert!(catalog::bot(h, "alice", "research-owl").unwrap()["workdir"].is_null());
    assert!(!h.join("profiles/second-owl").exists());
    assert!(!h.join("bin").exists());
    assert!(!h.join("profiles/future-bot").exists());
    let allowed = outside.path().join("work");
    let updated = call(
        h,
        "alice",
        "hexbot.bots.update",
        json!({"name":"research-owl","workdir":allowed}),
    );
    assert_eq!(updated["bot"]["workdir"], json!(allowed));
}

#[test]
fn create_persists_every_accepted_field() {
    let home = setup();
    computer(home.path(), &home.path().join("absent-binary"));
    let workdir = tempfile::tempdir().unwrap();
    let created = call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        json!({"name":"quiet-owl","dream_enabled":false,"notify":false,"approval_mode":"manual","workdir":workdir.path(),"tools":["files","files"]}),
    );
    let bot = &created["bot"];
    assert_eq!(bot["dream_enabled"], false);
    assert_eq!(bot["notify"], false);
    assert_eq!(bot["approval_mode"], "manual");
    assert_eq!(bot["workdir"], json!(workdir.path()));
    assert_eq!(bot["tools"], json!(["files"]));
}

#[test]
fn deleting_a_bot_removes_its_scheduled_jobs() {
    let home = setup();
    let h = home.path();
    create(h);
    let jobs = runtime_store::open(h).unwrap();
    jobs.execute_batch("INSERT INTO native_jobs(id,owner,bot,job_json) VALUES ('daily','alice','research-owl','{}'),('other','alice','other-owl','{}'); INSERT INTO native_job_imports(bot) VALUES ('research-owl');").unwrap();
    let main = db::open(h).unwrap();
    main.execute_batch("INSERT INTO memory_proposals(id,bot,owner_id,job_id,action,args_json,created_at) VALUES ('p1','research-owl','alice','daily','add','{}',1),('p2','other-owl','alice','other','add','{}',1);").unwrap();
    call(
        h,
        "alice",
        "hexbot.bots.delete",
        json!({"name":"research-owl"}),
    );
    let count = |sql: &str| jobs.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    assert_eq!(
        count("SELECT COUNT(*) FROM native_jobs WHERE bot='research-owl'"),
        0
    );
    assert_eq!(count("SELECT COUNT(*) FROM native_job_imports"), 0);
    assert_eq!(count("SELECT COUNT(*) FROM native_jobs"), 1);
    // The memory proposals its jobs left behind go with it.
    assert_eq!(
        main.query_row("SELECT group_concat(bot) FROM memory_proposals", [], |r| {
            r.get::<_, String>(0)
        })
        .unwrap(),
        "other-owl"
    );
}

#[test]
fn deleting_a_bot_closes_the_threads_where_it_asked_others() {
    let home = setup();
    let h = home.path();
    create(h);
    call(
        h,
        "alice",
        "hexbot.bots.create",
        json!({"name":"writer","model":"model-a","provider":"openai"}),
    );
    db::open(h).unwrap().execute_batch("INSERT INTO sections(id,bot,owner_id,title,peer_bot,created_at) VALUES('asked','writer','alice','From Research Owl','research-owl',1);").unwrap();
    call(
        h,
        "alice",
        "hexbot.bots.delete",
        json!({"name":"research-owl"}),
    );
    // A new bot with the same name must not inherit the old conversation.
    assert!(
        call(
            h,
            "alice",
            "hexbot.sections.thread",
            json!({"bot":"writer","peer":"research-owl"})
        )["section"]
            .is_null()
    );
    assert!(!catalog::section(h, "alice", "asked").unwrap()["archived_at"].is_null());
}

#[test]
fn threads_are_hidden_from_lists_and_counts_but_readable_by_the_owner() {
    let home = setup();
    let h = home.path();
    create(h);
    db::open(h).unwrap().execute_batch("INSERT INTO sections(id,bot,owner_id,title,peer_bot,created_at) VALUES('thread','research-owl','alice','From Cat','cat',1),('archived-thread','research-owl','alice','From Dog','dog',2); UPDATE sections SET archived_at=3 WHERE id='archived-thread';").unwrap();
    let list = call(
        h,
        "alice",
        "hexbot.sections.list",
        json!({"bot":"research-owl"}),
    );
    assert_eq!(list["sections"].as_array().unwrap().len(), 1);
    assert!(list["sections"][0]["peer_bot"].is_null());
    let list = call(
        h,
        "alice",
        "hexbot.sections.list",
        json!({"bot":"research-owl","include_threads":true}),
    );
    assert_eq!(list["sections"].as_array().unwrap().len(), 2);
    let bot = call(
        h,
        "alice",
        "hexbot.bots.get",
        json!({"name":"research-owl"}),
    );
    assert_eq!(bot["bot"]["sections_total"], 1);
    assert_eq!(bot["bot"]["sections_recent"].as_array().unwrap().len(), 1);
    let thread = call(
        h,
        "alice",
        "hexbot.sections.thread",
        json!({"bot":"research-owl","peer":"cat"}),
    );
    assert_eq!(thread["section"]["id"], "thread");
    assert_eq!(thread["section"]["peer_bot"], "cat");
    assert!(
        call(
            h,
            "alice",
            "hexbot.sections.thread",
            json!({"bot":"research-owl","peer":"dog"})
        )["section"]
            .is_null()
    );
    assert!(
        call(
            h,
            "alice",
            "hexbot.sections.thread",
            json!({"bot":"research-owl","peer":"missing"})
        )["section"]
            .is_null()
    );
    let error = catalog::call(
        h,
        "bob",
        "hexbot.sections.thread",
        &json!({"bot":"research-owl","peer":"cat"}),
    )
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, 4302);
    assert!(catalog::section(h, "bob", "thread").is_err());
    assert_eq!(
        catalog::section(h, "alice", "thread").unwrap()["peer_bot"],
        "cat"
    );
    runtime_store::append(
        h,
        "thread",
        json!({"role":"user","text":"@cat: Help","display_kind":"hidden"}),
    )
    .unwrap();
    call(
        h,
        "alice",
        "hexbot.bots.delete",
        json!({"name":"research-owl"}),
    );
    assert!(runtime_store::history(h, "thread").unwrap().is_empty());
    assert_eq!(
        db::open(h)
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM sections WHERE bot='research-owl'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        0
    );
}
#[test]
fn deleting_a_bot_takes_what_its_heartbeat_said() {
    let home = setup();
    let h = home.path();
    create(h);
    let sections = call(
        h,
        "alice",
        "hexbot.sections.list",
        json!({"bot":"research-owl"}),
    );
    let section = sections["sections"][0]["id"].as_str().unwrap();
    let conn = db::open(h).unwrap();
    conn.execute(
        "INSERT INTO heartbeat_messages(id,owner_id,bot,section_id,text,created_at,push_due_at) VALUES ('m','alice','research-owl',?,'Due tonight.',1,1)",
        [section],
    )
    .unwrap();
    call(
        h,
        "alice",
        "hexbot.bots.delete",
        json!({"name":"research-owl"}),
    );
    let left: i64 = conn
        .query_row("SELECT COUNT(*) FROM heartbeat_messages", [], |r| r.get(0))
        .unwrap();
    assert_eq!(left, 0);
}
