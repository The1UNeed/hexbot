use super::*;

const PHOTO: &str = "/h/chats/a/attachments/0123456789abcdef0123456789abcdef-Müller invoice.pdf";

fn home() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path())
        .unwrap()
        .execute_batch(
            "INSERT OR IGNORE INTO users(id,display_name,role,created_at) VALUES('local','You','admin',1),('other','Other','admin',1);
             INSERT INTO bots(name,display_name,owner_id) VALUES('owl','Owl','local'),('fox','Fox','other');
             INSERT INTO sections(id,bot,title,owner_id,updated_at) VALUES('chat','owl','General','local',1),('theirs','fox','General','other',1);
             INSERT INTO sections(id,bot,title,owner_id,updated_at,peer_bot) VALUES('thread','owl','Thread','local',1,'fox');
             INSERT INTO rooms(id,name,owner_id) VALUES('den','Den','local'),('far','Far','other');
             INSERT INTO rooms(id,name,owner_id,archived_at) VALUES('old','Old','local',1);",
        )
        .unwrap();
    home
}

fn say(home: &Path, section: &str, message: Value) {
    runtime_store::append(home, section, message).unwrap();
}

fn event(home: &Path, room: &str, seq: i64, payload: Value) {
    db::open(home)
        .unwrap()
        .execute(
            "INSERT INTO room_events(room_id,seq,kind,actor_kind,actor_id,payload_json,created_at) VALUES(?,?,'message.bot','bot','owl',?,?)",
            rusqlite::params![room, seq, payload.to_string(), seq as f64],
        )
        .unwrap();
}

fn find(home: &Path, query: &str) -> Value {
    call(home, "local", &json!({"query":query})).unwrap()
}

#[test]
fn only_the_chat_that_opens_is_searched() {
    let home = home();
    let h = home.path();
    db::open(h)
        .unwrap()
        .execute_batch("INSERT INTO sections(id,bot,title,owner_id,updated_at) VALUES('left','owl','General','local',9)")
        .unwrap();
    for (section, at) in [("chat", 20), ("left", 10)] {
        say(
            h,
            section,
            json!({"role":"user","text":"the harbour","row_id":section,"timestamp":at}),
        );
    }
    let opens = |id: &str| {
        let chat = crate::catalog::chat_section(h, "local", "owl").unwrap();
        assert_eq!(chat["id"], id);
        let found = find(h, "harbour");
        assert_eq!(found["messages"].as_array().unwrap().len(), 1);
        assert_eq!(found["messages"][0]["section_id"], id);
    };
    opens("chat");
    // Damaged, it no longer opens; the bot's other chat does.
    runtime_store::open(h)
        .unwrap()
        .execute_batch("INSERT INTO native_quarantine(session_id,error) VALUES('chat','damaged')")
        .unwrap();
    opens("left");
}

#[test]
fn every_word_is_found_in_chats_and_rooms_newest_first() {
    let home = home();
    let h = home.path();
    say(
        h,
        "chat",
        json!({"role":"user","text":"Where is the Café in Zürich?","row_id":"u1","timestamp":5}),
    );
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"The cafe is by the lake.","row_id":"a1","timestamp":6}),
    );
    say(
        h,
        "chat",
        json!({"role":"user","text":"cafe, but hidden","row_id":"u2","timestamp":7,"display_kind":"hidden"}),
    );
    say(
        h,
        "thread",
        json!({"role":"user","text":"cafe between bots","row_id":"t1","timestamp":8}),
    );
    say(
        h,
        "theirs",
        json!({"role":"user","text":"cafe of someone else","row_id":"o1","timestamp":9}),
    );
    event(h, "den", 10, json!({"text":"A CAFÉ for the team"}));
    event(h, "far", 11, json!({"text":"cafe elsewhere"}));
    event(h, "old", 12, json!({"text":"cafe put away"}));

    let found = find(h, "cafe");
    let ids: Vec<_> = found["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["id"].as_str().unwrap())
        .collect();
    assert_eq!(ids, ["10", "a1", "u1"]);
    assert_eq!(found["messages"][0]["room_id"], "den");
    assert_eq!(found["messages"][0]["author"], "owl");
    assert_eq!(found["messages"][1]["bot"], "owl");
    assert_eq!(found["messages"][1]["section_id"], "chat");
    assert!(found["messages"][2]["author"].is_null());
    assert_eq!(found["more"], false);
    // Both words, in any order; one that is missing finds nothing.
    assert_eq!(
        find(h, "zurich CAFE")["messages"].as_array().unwrap().len(),
        1
    );
    assert_eq!(find(h, "cafe volcano")["messages"], json!([]));
    assert_eq!(find(h, "  ")["messages"], json!([]));
}

#[test]
fn files_and_visuals_are_found_once_they_reached_the_chat() {
    let home = home();
    let h = home.path();
    say(
        h,
        "chat",
        json!({"role":"user","text":format!("Attached files:\nPay this\n\nAttached files:\n{PHOTO}"),"row_id":"u1","timestamp":1}),
    );
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"","row_id":"a1","timestamp":2,"tool_calls":[
        {"id":"ok","function":{"name":"hexbot_share_file","arguments":json!({"path":"/w/report.pdf"}).to_string()}},
        {"id":"bad","function":{"name":"hexbot_share_file","arguments":json!({"path":"/w/report-missing.pdf"}).to_string()}},
        {"id":"page","function":{"name":"hexbot_show_html","arguments":json!({"title":"Budget","html":"<style>.hidden{}</style><p>Rent and <b>food</b></p>"}).to_string()}}]}),
    );
    // A job's report may land in the chat while the bot still works.
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"The job is done.","row_id":"notice","timestamp":2}),
    );
    say(
        h,
        "chat",
        json!({"role":"tool","name":"hexbot_share_file","tool_call_id":"ok","text":"shared","timestamp":3}),
    );
    say(
        h,
        "chat",
        json!({"role":"tool","name":"hexbot_share_file","tool_call_id":"bad","text":"report-missing not found","is_error":true,"timestamp":3}),
    );
    say(
        h,
        "chat",
        json!({"role":"tool","name":"hexbot_show_html","tool_call_id":"page","text":"shown","timestamp":3}),
    );
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"","row_id":"a2","timestamp":4,"tool_calls":[{"id":"code","function":{"name":"codemode","arguments":"{}"}}]}),
    );
    say(
        h,
        "chat",
        json!({"role":"tool","name":"codemode","tool_call_id":"code","text":"done","timestamp":5,"nested_calls":{"calls":[
        {"id":"n1","name":"hexbot_share_file","arguments":{"paths":["/w/nested report.csv"]},"status":"ok"},
        {"id":"n2","name":"hexbot_share_file","arguments":{"path":"/w/failed report.csv"},"status":"error"}]}}),
    );
    // One id for two calls, of which one failed.
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"","row_id":"a4","timestamp":5,"tool_calls":[
        {"id":"call_0","occurrence_id":"o1","function":{"name":"hexbot_share_file","arguments":json!({"path":"/w/lease.pdf"}).to_string()}},
        {"id":"call_0","occurrence_id":"o2","function":{"name":"hexbot_show_html","arguments":json!({"title":"Lease","html":"lease"}).to_string()}}]}),
    );
    for (name, occurrence, failed) in [
        ("hexbot_share_file", "o1", false),
        ("hexbot_show_html", "o2", true),
    ] {
        say(
            h,
            "chat",
            json!({"role":"tool","name":name,"tool_call_id":"call_0","occurrence_id":occurrence,"is_error":failed,"timestamp":5}),
        );
    }
    let lease = find(h, "lease");
    assert_eq!(lease["files"].as_array().unwrap().len(), 1);
    assert_eq!(lease["visuals"], json!([]));
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"","row_id":"a3","timestamp":5,"tool_calls":[{"id":"draw","function":{"name":"image_generate","arguments":"{}"}}]}),
    );
    say(
        h,
        "chat",
        json!({"role":"tool","name":"image_generate","tool_call_id":"draw","timestamp":5,"text":json!({"image":"MEDIA:/w/report cover.png"}).to_string()}),
    );
    event(
        h,
        "den",
        6,
        json!({"text":"Here","attachments":[{"name":"report.png","path":"/r/report.png"}]}),
    );

    let found = find(h, "report");
    let files: Vec<_> = found["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| (f["name"].as_str().unwrap(), f["id"].as_str().unwrap()))
        .collect();
    assert_eq!(
        files,
        [
            ("report.png", "6"),
            ("report cover.png", "a3"),
            ("nested report.csv", "a2"),
            ("report.pdf", "a1")
        ]
    );
    assert_eq!(found["messages"], json!([]), "tool output is not a message");
    let mine = find(h, "muller invoice");
    assert_eq!(mine["files"][0]["name"], "Müller invoice.pdf");
    assert_eq!(mine["files"][0]["path"], PHOTO);
    assert_eq!(
        mine["messages"],
        json!([]),
        "a file's path is not what was said"
    );
    let shown = find(h, "food rent");
    assert_eq!(shown["visuals"][0]["title"], "Budget");
    assert_eq!(shown["visuals"][0]["id"], "a1");
    assert_eq!(find(h, "hidden")["visuals"], json!([]));
    assert_eq!(page_text("<p>Fish &amp; chips</p>").trim(), "Fish & chips");
}

#[test]
fn one_busy_or_damaged_chat_cannot_hide_the_rest() {
    let home = home();
    let h = home.path();
    for n in 0..30 {
        say(
            h,
            "chat",
            json!({"role":"user","text":"again","row_id":format!("u{n}"),"timestamp":100 + n}),
        );
    }
    runtime_store::open(h)
        .unwrap()
        .execute(
            "INSERT INTO native_messages VALUES('chat',99,'broken again')",
            [],
        )
        .unwrap();
    event(h, "den", 1, json!({"text":"again"}));
    let found = find(h, "again");
    let hits = found["messages"].as_array().unwrap();
    assert_eq!(hits.len(), PER_CONVERSATION + 1);
    assert_eq!(hits[0]["id"], "u29");
    assert_eq!(hits.last().unwrap()["room_id"], "den");
    assert_eq!(found["more"], true);
}

#[test]
fn the_text_around_a_match_is_cut_between_characters() {
    let text = format!("{} Straße İstanbul {}", "é ".repeat(100), "ü".repeat(200));
    let cut = snippet(&text, &terms("istanbul")).unwrap();
    assert!(cut.starts_with('…') && cut.ends_with('…'));
    assert!(cut.contains("İstanbul"), "{cut}");
    assert_eq!(snippet("short", &terms("SHORT")).unwrap(), "short");
    // Greek writes the last sigma of a word another way.
    assert!(matches("ΚΟΣΜΟΣ", &terms("κόσμος")));
    let whole = "The lighthouse is closed in winter, so I would look at the harbour instead.";
    let words = snippet(whole, &terms("harbour")).unwrap();
    assert!(whole.contains(&format!(" {}", words.trim_start_matches('…'))));
}

#[test]
fn search_reads_its_index_not_the_tool_output() {
    let home = home();
    let plan: String = runtime_store::open(home.path())
        .unwrap()
        .query_row(&format!("EXPLAIN QUERY PLAN {CHAT}"), ["chat"], |r| {
            r.get(3)
        })
        .unwrap();
    assert!(plan.contains("idx_native_messages_search"), "{plan}");
}

#[test]
fn a_chat_from_an_earlier_build_is_found_before_it_opens() {
    let home = home();
    let h = home.path();
    let bot = h.join("profiles/owl");
    std::fs::create_dir_all(&bot).unwrap();
    rusqlite::Connection::open(bot.join("state.db"))
        .unwrap()
        .execute_batch(
            r#"CREATE TABLE sessions(id TEXT PRIMARY KEY,session_key TEXT,parent_session_id TEXT,end_reason TEXT,started_at REAL,ended_at REAL);
               CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,tool_calls TEXT,tool_call_id TEXT,tool_name TEXT,timestamp REAL,active INTEGER,display_kind TEXT);
               INSERT INTO sessions VALUES('s1','chat',NULL,NULL,1,NULL);
               INSERT INTO messages VALUES(1,'s1','user','[{"type":"text","text":"Where is the harbour?"}]',NULL,NULL,NULL,1,1,NULL),
                 (2,'s1','assistant','The harbour is north.',NULL,NULL,NULL,2,1,NULL),
                 (3,'s1','tool','harbour.txt',NULL,'c','read',3,1,NULL),
                 (4,'s1','assistant','',
                  '[{"id":"map","function":{"name":"hexbot_share_file","arguments":"{\"path\":\"/w/harbour map.pdf\"}"}}]',NULL,NULL,4,1,NULL),
                 (5,'s1','tool','shared',NULL,'map','hexbot_share_file',5,1,NULL);"#,
        )
        .unwrap();
    let watch = db::open(h).unwrap();
    let ids = |found: &Value| -> Vec<String> {
        let hits = found["messages"].as_array().unwrap();
        hits.iter()
            .map(|hit| hit["id"].as_str().unwrap().to_owned())
            .collect()
    };
    let changes = || -> i64 {
        let sql = "PRAGMA data_version";
        watch.query_row(sql, [], |r| r.get(0)).unwrap()
    };
    let unchanged = changes();
    let before = find(h, "harbour");
    assert_eq!(changes(), unchanged, "a search writes nothing");
    assert_eq!(ids(&before), ["legacy-2", "legacy-1"]);
    assert_eq!(before["files"][0]["name"], "harbour map.pdf");
    assert_eq!(before["files"][0]["id"], "legacy-4");
    // Stores older still did not name tools.
    let rename = |sql: &str| {
        let old = rusqlite::Connection::open(bot.join("state.db")).unwrap();
        old.execute_batch(sql).unwrap();
    };
    rename("ALTER TABLE messages RENAME COLUMN tool_name TO unnamed");
    assert_eq!(ids(&find(h, "harbour")), ["legacy-2", "legacy-1"]);
    rename("ALTER TABLE messages RENAME COLUMN unnamed TO tool_name");
    // Opening moves the chat; the same results come from its new place.
    runtime_store::import_hermes(h, "owl", "chat", h).unwrap();
    assert_eq!(find(h, "harbour"), before);
}

#[test]
fn dream_reports_are_not_said_and_discord_names_come_along() {
    let home = home();
    let h = home.path();
    say(
        h,
        "chat",
        json!({"role":"assistant","text":"Dreamt of tea","row_id":"d","dream":true,"timestamp":1}),
    );
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_events(room_id,seq,kind,actor_kind,actor_id,payload_json,created_at) VALUES('den',1,'message.user','discord','8812',?,1)",
            [json!({"text":"Tea at four?","author":{"name":"Mo"}}).to_string()],
        )
        .unwrap();
    let found = find(h, "tea");
    assert_eq!(found["messages"].as_array().unwrap().len(), 1);
    assert_eq!(found["messages"][0]["author_name"], "Mo");
}
