use hexbot_core::{
    Error, Result, db,
    events::EventHub,
    rooms::{self, RoomEngine, RoomRunner},
};
use serde_json::{Value, json};
use std::{
    collections::{HashMap, HashSet},
    future::Future,
    pin::Pin,
    sync::{Arc, Mutex},
};
fn setup() -> tempfile::TempDir {
    let h = tempfile::tempdir().unwrap();
    db::migrate(h.path()).unwrap();
    db::open(h.path()).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','member',0),('bob','Bob','member',0); INSERT INTO bots(name,owner_id) VALUES ('owl','alice'),('fox','alice'),('private','bob');").unwrap();
    h
}
fn call(h: &tempfile::TempDir, method: &str, p: Value) -> Value {
    rooms::call(h.path(), "alice", &format!("hexbot.rooms.{method}"), &p)
        .unwrap()
        .unwrap()
}
fn create(h: &tempfile::TempDir) -> String {
    call(
        h,
        "create",
        json!({"name":"Room","members":["owl","fox"],"main_bot":"owl"}),
    )["room"]["id"]
        .as_str()
        .unwrap()
        .into()
}
#[test]
fn storage_owner_members_archive_and_monotonic_reads() {
    let h = setup();
    let room = create(&h);
    assert_eq!(
        rooms::call(h.path(), "bob", "hexbot.rooms.get", &json!({"id":room}))
            .unwrap()
            .unwrap_err()
            .code,
        4302
    );
    assert_eq!(
        rooms::call(
            h.path(),
            "alice",
            "hexbot.rooms.add_member",
            &json!({"id":room,"bot":"private"})
        )
        .unwrap()
        .unwrap_err()
        .code,
        4302
    );
    let ev = call(&h, "send", json!({"id":room,"text":"hi"}));
    assert_eq!(ev["event"]["seq"], 3);
    call(&h, "mark_read", json!({"id":room,"seq":3}));
    call(&h, "mark_read", json!({"id":room,"seq":1}));
    let got = call(&h, "get", json!({"id":room}));
    assert_eq!(
        got["room"]["members"]
            .as_array()
            .unwrap()
            .iter()
            .find(|m| m["member_id"] == "alice")
            .unwrap()["last_read_seq"],
        3
    );
    call(&h, "archive", json!({"id":room}));
    assert_eq!(call(&h, "list", json!({}))["rooms"], json!([]));
    call(&h, "archive", json!({"id":room,"archived":false}));
    assert_eq!(
        call(&h, "list", json!({}))["rooms"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
}
#[test]
fn responders_obey_mentions_and_wait_for_humans() {
    let h = setup();
    let id = create(&h);
    let room = call(&h, "get", json!({"id":id}))["room"].clone();
    let done = HashSet::new();
    let select = |kind: &str, text: &str| {
        rooms::select_responders(&room, &json!({"kind":kind,"payload":{"text":text}}), &done)
    };
    assert_eq!(select("message.user", "hello").0, vec!["owl"]);
    assert_eq!(select("message.user", "@FOX please").0, vec!["fox"]);
    assert!(select("message.bot", "email@fox.com").0.is_empty());
    assert!(select("message.bot", "@user confirm @fox").1);
    assert!(select("message.bot", "Can you clarify?").1);
    // A bot's question that tags another bot is that bot's, not the human's.
    let from_owl = |text: &str| {
        rooms::select_responders(
            &room,
            &json!({"kind":"message.bot","actor_id":"owl","payload":{"text":text,"to":[]}}),
            &done,
        )
    };
    assert_eq!(
        from_owl("@fox do you know what the user decided?"),
        (vec!["fox".to_string()], false)
    );
    // Tagging a person, by @user or their handle, waits for them.
    assert!(from_owl("@alice which one do you want?").1);
    assert!(from_owl("@fox and @user, can you both check?").1);
    // A bot naming itself still asks nobody else, and never answers itself.
    assert!(from_owl("@owl here: can you tell me?").1);
    assert_eq!(
        from_owl("@owl here. @fox, can you check the date?"),
        (vec!["fox".to_string()], false)
    );
    assert_eq!(from_owl("Noted in my @owl report."), (vec![], false));
    // A reply stored before bots could ask each other keeps its old rule:
    // tagging a person alone waits for nobody, so a restart starts no wait.
    let legacy = |text: &str| {
        rooms::select_responders(
            &room,
            &json!({"kind":"message.bot","actor_id":"owl","payload":{"text":text}}),
            &done,
        )
    };
    assert_eq!(legacy("Thanks @alice"), (vec![], false));
    assert!(legacy("@fox can you ask the user?").1);
    assert_eq!(legacy("@fox over to you"), (vec!["fox".to_string()], false));
    // A bot its question tool asked answers, whoever the words tag.
    let routed = |to: Value, done: &HashSet<String>| {
        rooms::select_responders(
            &room,
            &json!({"kind":"message.bot","actor_id":"owl","payload":{"text":"@fox, what did @alice decide?","to":to}}),
            done,
        )
    };
    assert_eq!(
        routed(json!(["fox"]), &done),
        (vec!["fox".to_string()], false)
    );
    assert_eq!(
        routed(json!(["fox"]), &HashSet::from(["fox".to_string()])),
        (vec![], false)
    );
    assert!(routed(json!([]), &done).1);
    // The bot it asked has left the room since: the message is read as said.
    assert!(routed(json!(["ghost"]), &done).1);
    // A person is tagged by a one-word name no bot has, as the owner `local` is.
    let mut named = room.clone();
    named["members"].as_array_mut().unwrap().push(
        json!({"member_kind":"human","member_id":"local","display_name":"Sam","left_at":null}),
    );
    let from_owl_in = |text: &str| {
        rooms::select_responders(
            &named,
            &json!({"kind":"message.bot","actor_id":"owl","payload":{"text":text,"to":[]}}),
            &done,
        )
    };
    assert!(from_owl_in("@fox and @Sam, which date?").1);
    assert_eq!(
        rooms::question_for_person(&named, "owl", "@sam"),
        Some(true)
    );
    assert_eq!(
        rooms::question_for_person(&room, "owl", "@fox"),
        Some(false)
    );
    assert_eq!(rooms::question_for_person(&room, "owl", "user"), Some(true));
    assert_eq!(
        rooms::question_for_person(&room, "owl", "Alice"),
        Some(true)
    );
    assert_eq!(rooms::question_for_person(&room, "owl", "owl"), None);
    assert_eq!(rooms::question_for_person(&room, "owl", "private"), None);
    // A bot here keeps its handle, even one that is a person's id.
    let mut clash = named.clone();
    clash["members"]
        .as_array_mut()
        .unwrap()
        .push(json!({"member_kind":"bot","member_id":"local","display_name":null,"left_at":null}));
    assert_eq!(
        rooms::question_for_person(&clash, "owl", "@local"),
        Some(false)
    );
    assert_eq!(
        rooms::select_responders(
            &clash,
            &json!({"kind":"message.bot","actor_id":"owl","payload":{"text":"@local which date?","to":[]}}),
            &done,
        ),
        (vec!["local".to_string()], false)
    );
    assert_eq!(
        rooms::question_for_person(&clash, "owl", "@sam"),
        Some(true)
    );
    // Once the mentioned bot has answered, the main bot still stays out.
    let done = HashSet::from(["fox".to_string()]);
    assert!(
        rooms::select_responders(
            &room,
            &json!({"kind":"message.user","payload":{"text":"@fox only you"}}),
            &done
        )
        .0
        .is_empty()
    );
}
#[tokio::test]
async fn a_question_the_room_waited_on_the_human_for_stays_theirs() {
    let h = setup();
    let room = create(&h);
    // Before bot-tagged questions went to the bot, this one waited on the human.
    let conn = db::open(h.path()).unwrap();
    let seq: i64 = conn
        .query_row(
            "SELECT MAX(seq) FROM room_events WHERE room_id=?",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO room_events(room_id,seq,kind,actor_kind,actor_id,payload_json,created_at) VALUES (?1,?2,'message.bot','bot','owl','{\"text\":\"@fox do you know the date?\"}',0),(?1,?2+1,'waiting.human','bot','owl',json_object('trigger_seq',?2),0)",
        rusqlite::params![room, seq + 1],
    )
    .unwrap();
    drop(conn);
    let runner = Arc::new(Fake::default());
    runner.replies("fox", &["Tuesday", "Again"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(&h, "send", json!({"id":room,"text":"@fox and tomorrow?"}));
    engine.drain("alice", &room).await.unwrap();
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(
        calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
        vec!["fox"]
    );
}
#[tokio::test]
async fn an_old_bot_message_that_tags_the_human_stalls_no_new_turn() {
    let h = setup();
    let room = create(&h);
    // Said before tags read this way, and never waited on.
    let conn = db::open(h.path()).unwrap();
    let seq: i64 = conn
        .query_row(
            "SELECT MAX(seq) FROM room_events WHERE room_id=?",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    conn.execute(
        "INSERT INTO room_events(room_id,seq,kind,actor_kind,actor_id,payload_json,created_at) VALUES (?1,?2,'message.bot','bot','owl','{\"text\":\"Thanks @alice\"}',0)",
        rusqlite::params![room, seq + 1],
    )
    .unwrap();
    drop(conn);
    let runner = Arc::new(Fake::default());
    runner.replies("fox", &["All good"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(
        &h,
        "send",
        json!({"id":room,"text":"@fox give me today's status"}),
    );
    engine.drain("alice", &room).await.unwrap();
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(
        calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
        vec!["fox"]
    );
}
#[tokio::test]
async fn main_bot_stays_out_of_messages_for_another_bot() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    runner.replies("fox", &["On it"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(&h, "send", json!({"id":room,"text":"@fox only you please"}));
    engine.drain("alice", &room).await.unwrap();
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(
        calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
        vec!["fox"]
    );
}
#[test]
fn only_the_owner_reads_or_changes_a_room() {
    let h = setup();
    let room = create(&h);
    let bob = |method: &str, p: Value| {
        rooms::call(h.path(), "bob", &format!("hexbot.rooms.{method}"), &p).unwrap()
    };
    assert_eq!(bob("list", json!({})).unwrap()["rooms"], json!([]));
    for (method, p) in [
        ("get", json!({"id":room})),
        ("log", json!({"id":room})),
        ("send", json!({"id":room,"text":"hello"})),
        ("mark_read", json!({"id":room,"seq":1})),
        ("update", json!({"id":room,"name":"Mine"})),
        ("add_member", json!({"id":room,"bot":"private"})),
        ("archive", json!({"id":room})),
    ] {
        assert_eq!(bob(method, p).unwrap_err().code, 4302, "{method}");
    }
    let people = call(&h, "get", json!({"id":room}))["room"]["members"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["member_kind"] == "human")
        .map(|m| m["member_id"].clone())
        .collect::<Vec<_>>();
    assert_eq!(people, [json!("alice")]);
}
#[test]
fn transcript_limits_memory_and_collecting() {
    let room = json!({"name":"R","members":[]});
    let events = (0..100)
        .map(|n| json!({"kind":"message.user","payload":{"text":format!("line {n}")}}))
        .collect::<Vec<_>>();
    let prompt = rooms::render_prompt(
        &room,
        "owl",
        &events,
        "shared memory",
        &[("fox".into(), "answer".into())],
    );
    assert!(prompt.contains("older transcript lines omitted"));
    assert!(!prompt.contains("User: line 0\n"));
    assert!(prompt.contains("Room memory:\nshared memory"));
    assert!(prompt.contains("Replies to collect:\n@fox: answer"));
}
#[derive(Default)]
struct Fake {
    replies: Mutex<HashMap<String, Vec<String>>>,
    calls: Mutex<Vec<(String, String, String)>>,
    owners: Mutex<Vec<String>>,
}
impl Fake {
    fn replies(&self, bot: &str, replies: &[&str]) {
        self.replies.lock().unwrap().insert(
            bot.into(),
            replies.iter().rev().map(|s| s.to_string()).collect(),
        );
    }
}
impl RoomRunner for Fake {
    fn run<'a>(
        &'a self,
        owner: &'a str,
        bot: &'a str,
        stored: &'a str,
        text: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            self.owners.lock().unwrap().push(owner.into());
            self.calls
                .lock()
                .unwrap()
                .push((bot.into(), stored.into(), text.into()));
            let reply = self
                .replies
                .lock()
                .unwrap()
                .get_mut(bot)
                .and_then(|r| r.pop())
                .unwrap_or_else(|| "(pass)".into());
            if reply == "FAIL" {
                Err(Error::new(5200, "model failed"))
            } else {
                Ok(reply)
            }
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }
}
#[tokio::test]
async fn two_bots_can_ask_the_owner_while_the_room_pauses_once() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    runner.replies("owl", &["@user Which city?"]);
    runner.replies("fox", &["@user What day?"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner, EventHub::new());
    call(
        &h,
        "send",
        json!({"id":room,"text":"@owl @fox plan a trip"}),
    );
    engine.drain("alice", &room).await.unwrap();
    let log = call(&h, "log", json!({"id":room}));
    let events = log["events"].as_array().unwrap();
    assert_eq!(
        events
            .iter()
            .filter(|e| e["payload"]["notification"] == "ask")
            .count(),
        2
    );
    let wait = events
        .iter()
        .filter(|e| e["kind"] == "waiting.human")
        .collect::<Vec<_>>();
    assert_eq!(wait.len(), 1);
    assert_eq!(wait[0]["payload"]["notification"], "none");
}

#[tokio::test]
async fn engine_fanout_collects_reuses_sessions_and_never_replays() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    runner.replies("owl", &["@fox investigate", "Here is the result"]);
    runner.replies("fox", &["Found it"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(&h, "send", json!({"id":room,"text":"start"}));
    engine.drain("alice", &room).await.unwrap();
    let calls = runner.calls.lock().unwrap().clone();
    assert_eq!(
        calls.iter().map(|c| c.0.as_str()).collect::<Vec<_>>(),
        vec!["owl", "fox", "owl"]
    );
    let log = call(&h, "log", json!({"id":room}));
    let notices: Vec<_> = log["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["kind"] == "message.bot")
        .map(|e| e["payload"]["notification"].as_str().unwrap())
        .collect();
    assert_eq!(notices, ["none", "none", "message"]);
    assert_eq!(calls[0].1, calls[2].1);
    assert!(calls[2].2.contains("Replies to collect:\n@fox: Found it"));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 3);
    call(&h, "send", json!({"id":room,"text":"next"}));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap()[3].1, calls[0].1);
}
/// Owl asks a teammate during its room turn; another section of owl's asks too.
struct Asker(std::path::PathBuf);
impl RoomRunner for Asker {
    fn run<'a>(
        &'a self,
        _: &'a str,
        bot: &'a str,
        stored: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            if bot != "owl" {
                return Ok("(pass)".into());
            }
            let now = hexbot_core::common::now();
            db::open(&self.0).unwrap().execute(
                "INSERT INTO bot_messages(id,from_bot,to_bot,section_id,source_section,created_at,text,waited,failed) VALUES('m1','owl','fox','fox-thread',?1,?2,'Help',1,0),('m2','owl','fox','fox-thread',?1,?2,'More',0,0),('m3','owl','bee','bee-thread',?1,?3,'FYI',0,0),('m4','owl','cat','cat-thread',?1,?4,'Retry',1,1),('m5','owl','fox','fox-thread','elsewhere',?2,'Other',1,0)",
                rusqlite::params![stored, now, now + 1.0, now + 2.0],
            ).unwrap();
            Ok("Fox helped.".into())
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async { Ok(()) })
    }
}
#[test]
fn log_pages_back_from_the_newest_events() {
    let h = setup();
    let room = create(&h);
    for n in 0..5 {
        call(&h, "send", json!({"id":room,"text":format!("m{n}")}));
    }
    let seqs = |p: Value| -> Vec<i64> {
        call(&h, "log", p)["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["seq"].as_i64().unwrap())
            .collect()
    };
    let last = *seqs(json!({"id":room,"limit":1000})).last().unwrap();
    assert_eq!(
        seqs(json!({"id":room,"before_seq":i64::MAX,"limit":2})),
        vec![last - 1, last]
    );
    assert_eq!(
        seqs(json!({"id":room,"before_seq":last - 1,"limit":2})),
        vec![last - 3, last - 2]
    );
    assert_eq!(seqs(json!({"id":room,"before_seq":2,"limit":5})), vec![1]);
}
#[tokio::test]
async fn a_room_reply_keeps_the_teammates_its_bot_asked() {
    let h = setup();
    let room = create(&h);
    let engine = RoomEngine::with_runner(
        h.path().into(),
        Arc::new(Asker(h.path().into())),
        EventHub::new(),
    );
    call(&h, "send", json!({"id":room,"text":"start"}));
    engine.drain("alice", &room).await.unwrap();
    let events = call(&h, "log", json!({"id":room}));
    let reply = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["kind"] == "message.bot")
        .unwrap()
        .clone();
    assert_eq!(reply["payload"]["text"], "Fox helped.");
    assert_eq!(
        reply["payload"]["asks"],
        json!([
            {"to":"fox","section_id":"fox-thread","waited":1,"failed":0},
            {"to":"bee","section_id":"bee-thread","waited":0,"failed":0},
            {"to":"cat","section_id":"cat-thread","waited":0,"failed":1}
        ])
    );
}
#[tokio::test]
async fn limits_failures_and_pass_are_durable() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    runner.replies("owl", &["FAIL", "(pass)"]);
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(&h, "send", json!({"id":room,"text":"start"}));
    engine.drain("alice", &room).await.unwrap();
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 1);
    call(&h, "send", json!({"id":room,"text":"next"}));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 2);
    call(
        &h,
        "update",
        json!({"id":room,"limits":{"bot_turns_per_human_turn":0,"budget_tokens_per_human_turn":null}}),
    );
    call(&h, "send", json!({"id":room,"text":"limited"}));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 2);
    let events = call(&h, "log", json!({"id":room}));
    let events = events["events"].as_array().unwrap();
    assert!(
        events
            .iter()
            .any(|e| e["kind"] == "turn.failed" && e["payload"]["notification"] == "stopped")
    );
    assert!(events.iter().any(|e| e["kind"] == "limit.tripped"));
    assert!(!events.iter().any(|e| e["kind"] == "message.bot"));
}
#[tokio::test]
async fn room_limits_use_the_saved_keys_and_cannot_lift_deployment_budgets() {
    let h = setup();
    let room = create(&h);
    for limits in [
        json!({"bot_daily_token_budget":null}),
        json!({"room_bot_turns_per_human_turn":1}),
        json!({"bot_turns_per_human_turn":-1}),
        json!({"budget_tokens_per_human_turn":1.5}),
        json!([]),
    ] {
        assert_eq!(
            rooms::call(
                h.path(),
                "alice",
                "hexbot.rooms.update",
                &json!({"id":room,"limits":limits})
            )
            .unwrap()
            .unwrap_err()
            .code,
            4202
        );
    }
    assert_eq!(
        rooms::call(
            h.path(),
            "alice",
            "hexbot.rooms.create",
            &json!({"name":"R","members":["owl"],"limits":{"bot_daily_token_budget":null}})
        )
        .unwrap()
        .unwrap_err()
        .code,
        4202
    );
    // The per-message token budget saved by room settings is enforced.
    call(
        &h,
        "update",
        json!({"id":room,"limits":{"budget_tokens_per_human_turn":0}}),
    );
    let runner = Arc::new(Fake::default());
    call(&h, "send", json!({"id":room,"text":"hello"}));
    RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new())
        .drain("alice", &room)
        .await
        .unwrap();
    assert!(runner.calls.lock().unwrap().is_empty());
    assert!(
        call(&h, "log", json!({"id":room}))["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "limit.tripped"
                && e["payload"]["limit"] == "room_budget_tokens_per_human_turn")
    );
}
#[tokio::test]
async fn old_rooms_continue_after_more_than_a_thousand_events() {
    let h = setup();
    let room = create(&h);
    let conn = db::open(h.path()).unwrap();
    for n in 3..=1100 {
        conn.execute(
            "INSERT INTO room_events VALUES (?,?,'note','system',NULL,'{}',0)",
            rusqlite::params![room, n],
        )
        .unwrap();
    }
    let runner = Arc::new(Fake::default());
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(&h, "send", json!({"id":room,"text":"late message"}));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 1);
    assert!(runner.calls.lock().unwrap()[0].2.contains("late message"));
}
#[test]
fn activity_queries_are_owner_scoped() {
    let h = setup();
    let conn = db::open(h.path()).unwrap();
    conn.execute_batch("INSERT INTO bot_messages(id,from_bot,to_bot,room_id,section_id,created_at,text) VALUES ('a','owl','fox',NULL,NULL,1,'hello'),('b','private','private',NULL,NULL,2,'secret');").unwrap();
    let pairs = rooms::call(h.path(), "alice", "hexbot.activity.pairs", &json!({}))
        .unwrap()
        .unwrap();
    assert_eq!(pairs["pairs"].as_array().unwrap().len(), 1);
    let list = rooms::call(
        h.path(),
        "alice",
        "hexbot.activity.list",
        &json!({"from_bot":"owl"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(list["messages"][0]["text"], "hello");
}

#[tokio::test]
async fn concurrent_fanout_reserves_turn_budget_before_models_run() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    let engine = RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new());
    call(
        &h,
        "update",
        json!({"id":room,"limits":{"bot_turns_per_human_turn":1}}),
    );
    call(&h, "send", json!({"id":room,"text":"@owl @fox answer"}));
    engine.drain("alice", &room).await.unwrap();
    assert_eq!(runner.calls.lock().unwrap().len(), 1);
    assert_eq!(
        db::open(h.path())
            .unwrap()
            .query_row(
                "SELECT COUNT(*) FROM room_turns WHERE status='complete'",
                [],
                |r| r.get::<_, i64>(0)
            )
            .unwrap(),
        1
    );
}

#[tokio::test]
async fn bot_daily_budget_counts_cached_native_and_reviewer_tokens() {
    for role in ["assistant", "usage"] {
        let h = setup();
        let room = create(&h);
        let runner = Arc::new(Fake::default());
        db::open(h.path())
            .unwrap()
            .execute(
                "INSERT INTO settings(key,value) VALUES ('bot_daily_token_budget','10')",
                [],
            )
            .unwrap();
        hexbot_core::runtime_store::project_seeded(
            h.path(),
            "other",
            "alice",
            "owl",
            &json!({"role":role,"content":[],"usage":{"input":1,"output":1,"cacheRead":8}}),
            None,
            None,
        )
        .unwrap();
        call(&h, "send", json!({"id":room,"text":"hello"}));
        RoomEngine::with_runner(h.path().into(), runner.clone(), EventHub::new())
            .drain("alice", &room)
            .await
            .unwrap();
        assert!(runner.calls.lock().unwrap().is_empty());
        let events = call(&h, "log", json!({"id":room}));
        assert!(
            events["events"]
                .as_array()
                .unwrap()
                .iter()
                .any(|e| e["kind"] == "limit.tripped"
                    && e["payload"]["limit"] == "bot_daily_token_budget")
        );
    }
}

struct Blocking {
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}
impl RoomRunner for Blocking {
    fn run<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release.notified().await;
            Ok("must not be posted after stop".into())
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            self.release.notify_one();
            Ok(())
        })
    }
}
#[tokio::test]
async fn stop_interrupts_running_bot_and_does_not_publish_late_reply() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Blocking {
        entered: tokio::sync::Notify::new(),
        release: tokio::sync::Notify::new(),
    });
    let hub = EventHub::new();
    let mut events = hub.subscribe();
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        hub,
    ));
    call(&h, "send", json!({"id":room,"text":"begin"}));
    engine.notify("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), runner.entered.notified())
        .await
        .unwrap();
    assert_eq!(engine.stop("bob", &room).await.unwrap_err().code, 4302);
    engine.stop("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["payload"]["event"]["kind"] == "turn.failed" {
                assert_eq!(
                    event.frame["params"]["payload"]["event"]["payload"]["notification"],
                    "none"
                );
                break;
            }
        }
    })
    .await
    .unwrap();
    assert!(
        !call(&h, "log", json!({"id":room}))["events"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["kind"] == "message.bot")
    );
}

struct ShutdownRunner {
    entered: tokio::sync::Notify,
    dropped: tokio::sync::Notify,
    interrupted: std::sync::atomic::AtomicBool,
}
struct Dropped<'a>(&'a tokio::sync::Notify);
impl Drop for Dropped<'_> {
    fn drop(&mut self) {
        self.0.notify_one();
    }
}
impl RoomRunner for ShutdownRunner {
    fn run<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            let _dropped = Dropped(&self.dropped);
            self.entered.notify_one();
            std::future::pending().await
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            self.interrupted
                .store(true, std::sync::atomic::Ordering::Release);
            Ok(())
        })
    }
}
#[tokio::test]
async fn shutdown_cancels_disabled_owners_and_permanently_rejects_new_work() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(ShutdownRunner {
        entered: tokio::sync::Notify::new(),
        dropped: tokio::sync::Notify::new(),
        interrupted: std::sync::atomic::AtomicBool::new(false),
    });
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        EventHub::new(),
    ));
    call(&h, "send", json!({"id":room,"text":"start"}));
    engine.notify("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(3), runner.entered.notified())
        .await
        .unwrap();
    let conn = db::open(h.path()).unwrap();
    conn.execute("UPDATE users SET disabled_at=1 WHERE id='alice'", [])
        .unwrap();
    assert_eq!(engine.stop("alice", &room).await.unwrap_err().code, 4302);
    engine.shutdown().await;
    tokio::time::timeout(std::time::Duration::from_secs(3), runner.dropped.notified())
        .await
        .unwrap();
    assert!(
        runner
            .interrupted
            .load(std::sync::atomic::Ordering::Acquire)
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM room_turns WHERE status='running'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    assert_eq!(
        conn.query_row(
            "SELECT COUNT(*) FROM room_events WHERE kind='message.bot'",
            [],
            |r| r.get::<_, i64>(0)
        )
        .unwrap(),
        0
    );
    conn.execute("UPDATE users SET disabled_at=NULL WHERE id='alice'", [])
        .unwrap();
    assert_eq!(engine.notify("alice", &room).await.unwrap_err().code, 5200);
    engine.shutdown().await;
}
#[tokio::test]
async fn reconcile_skips_disabled_users_and_marks_interrupted_turns_failed() {
    let h = setup();
    let room = create(&h);
    call(&h, "send", json!({"id":room,"text":"pending"}));
    let conn = db::open(h.path()).unwrap();
    conn.execute("UPDATE users SET disabled_at=1 WHERE id='alice'", [])
        .unwrap();
    conn.execute(
        "INSERT INTO room_turns VALUES ('interrupted',?,'owl',3,0,NULL,'running',0,0,0)",
        [room],
    )
    .unwrap();
    let runner = Arc::new(Fake::default());
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        EventHub::new(),
    ));
    engine.reconcile().await.unwrap();
    assert!(runner.calls.lock().unwrap().is_empty());
    assert_eq!(
        conn.query_row(
            "SELECT status FROM room_turns WHERE id='interrupted'",
            [],
            |r| r.get::<_, String>(0)
        )
        .unwrap(),
        "failed"
    );
}

struct WriteLockedStopRunner {
    entered: tokio::sync::Notify,
    interrupted: tokio::sync::Notify,
    interrupted_ids: Mutex<Vec<String>>,
    release_run: tokio::sync::Notify,
}

impl RoomRunner for WriteLockedStopRunner {
    fn run<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            self.entered.notify_one();
            self.release_run.notified().await;
            Err(Error::new(5200, "interrupted"))
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        stored: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        let stored = stored.to_owned();
        Box::pin(async move {
            self.interrupted_ids.lock().unwrap().push(stored);
            self.interrupted.notify_waiters();
            Ok(())
        })
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_stop_publishes_interrupt_while_sqlite_write_locked() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(WriteLockedStopRunner {
        entered: tokio::sync::Notify::new(),
        interrupted: tokio::sync::Notify::new(),
        interrupted_ids: Mutex::new(Vec::new()),
        release_run: tokio::sync::Notify::new(),
    });
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        EventHub::new(),
    ));
    call(&h, "send", json!({"id": room, "text": "start"}));
    engine.notify("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), runner.entered.notified())
        .await
        .expect("bot turn did not start");

    // Hold an unrelated SQLite write lock so `UPDATE room_turns` would block.
    let writer = db::open(h.path()).unwrap();
    writer.execute_batch("BEGIN IMMEDIATE").unwrap();

    let stop_task = {
        let engine = engine.clone();
        let room = room.clone();
        tokio::spawn(async move { engine.stop("alice", &room).await })
    };

    // Room Stop must invoke `interrupt_all` BEFORE attempting the SQLite write.
    tokio::time::timeout(std::time::Duration::from_secs(3), async {
        loop {
            let notified = runner.interrupted.notified();
            if !runner.interrupted_ids.lock().unwrap().is_empty() {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("room stop must interrupt live sessions even while SQLite is write-locked");

    // While Stop is still waiting for the SQLite write lock to mark the stopped
    // generation's turn failed, simulate a resumed room reserving a later turn
    // row and committing first: Stop cleanup must mark only the stopped turn
    // failed and leave the newer turn row untouched.
    writer
        .execute(
            "INSERT INTO room_turns VALUES ('later-gen-turn',?,'owl',4,999999,NULL,'running',0,0,0)",
            [&room],
        )
        .unwrap();
    runner.release_run.notify_waiters();
    writer.execute_batch("COMMIT").unwrap();
    assert!(
        tokio::time::timeout(std::time::Duration::from_secs(5), stop_task)
            .await
            .expect("room stop did not finish after SQLite write lock released")
            .unwrap()
            .unwrap()
    );
    let conn = db::open(h.path()).unwrap();
    let failed_old: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND id<>'later-gen-turn' AND status='failed'",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed_old, 1);
    let later_status: String = conn
        .query_row(
            "SELECT status FROM room_turns WHERE id='later-gen-turn'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        later_status, "running",
        "Stop cleanup must only update turn IDs owned by the stopped generation"
    );
    engine.shutdown().await;
}

struct BlockingInterruptRunner {
    entered: tokio::sync::Notify,
    interrupt_started: tokio::sync::Notify,
    release_interrupt: tokio::sync::Notify,
}

impl RoomRunner for BlockingInterruptRunner {
    fn run<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
        Box::pin(async move {
            self.entered.notify_one();
            std::future::pending().await
        })
    }
    fn interrupt<'a>(
        &'a self,
        _: &'a str,
        _: &'a str,
    ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
        Box::pin(async move {
            self.interrupt_started.notify_waiters();
            self.release_interrupt.notified().await;
            Ok(())
        })
    }
}

#[tokio::test]
async fn room_stop_disconnect_still_marks_stopped_turns_failed() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(BlockingInterruptRunner {
        entered: tokio::sync::Notify::new(),
        interrupt_started: tokio::sync::Notify::new(),
        release_interrupt: tokio::sync::Notify::new(),
    });
    let hub = EventHub::new();
    let mut events = hub.subscribe();
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        hub,
    ));
    call(&h, "send", json!({"id": room, "text": "start"}));
    engine.notify("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), runner.entered.notified())
        .await
        .expect("bot turn did not start");

    let stop_task = {
        let engine = engine.clone();
        let room = room.clone();
        tokio::spawn(async move { engine.stop("alice", &room).await })
    };
    tokio::time::timeout(
        std::time::Duration::from_secs(5),
        runner.interrupt_started.notified(),
    )
    .await
    .expect("interrupt did not start");

    // Simulate WebSocket disconnect aborting the stop RPC mid-interrupt:
    // the spawned Stop task must still complete turn-row SQLite cleanup and
    // publish the failed turn event.
    stop_task.abort();
    let _ = stop_task.await;
    runner.release_interrupt.notify_waiters();

    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.expect("event hub closed");
            if event.frame["params"]["type"] == "hexbot.rooms.turn"
                && event.frame["params"]["payload"]["room_id"] == room
                && event.frame["params"]["payload"]["status"] == "failed"
            {
                break;
            }
        }
    })
    .await
    .expect("disconnected room stop must still emit failed turn event");
    let running: i64 = db::open(h.path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND status='running'",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        running, 0,
        "disconnected room stop must mark stopped turn rows failed"
    );
    engine.shutdown().await;
}

#[tokio::test]
async fn fanout_check_limits_error_cleans_up_earlier_reservations() {
    let h = setup();
    let room = create(&h);
    let runner = Arc::new(Fake::default());
    let engine = RoomEngine::with_runner(h.path().into(), runner, EventHub::new());
    call(
        &h,
        "send",
        json!({"id": room, "text": "@owl @fox check this"}),
    );
    // Trigger an insert error on the second fanout member (`owl`, since
    // responders are ordered `["fox", "owl"]`) after `fox` has already
    // reserved a `running` row in `room_turns`.
    db::open(h.path())
        .unwrap()
        .execute_batch(
            "CREATE TRIGGER fail_owl_turn BEFORE INSERT ON room_turns
             WHEN NEW.bot = 'owl'
             BEGIN
               SELECT RAISE(ABORT, 'simulated reservation failure');
             END;",
        )
        .unwrap();
    assert!(engine.drain("alice", &room).await.is_err());
    let conn = db::open(h.path()).unwrap();
    let running: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND status='running'",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        running, 0,
        "failing a later fanout reservation must clean up earlier running turn rows"
    );
    let failed_fox: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND bot='fox' AND status='failed'",
            [&room],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed_fox, 1);

    // 2. If SQLite ALSO fails during the initial cleanup (e.g. busy timeout),
    //    the reservation stays discoverable in `stale_turns` and is retried on
    //    the next `check_limits` BEFORE counting turns against the cap!
    let room2 = create(&h);
    call(
        &h,
        "send",
        json!({"id": room2, "text": "@owl @fox retry cleanup"}),
    );
    conn.execute_batch(
        "CREATE TRIGGER fail_turn_update BEFORE UPDATE ON room_turns
         BEGIN
           SELECT RAISE(ABORT, 'simulated cleanup busy');
         END;",
    )
    .unwrap();
    assert!(engine.drain("alice", &room2).await.is_err());
    // Cleanup failed transiently, so one `running` row remains for `fox`.
    let stranded: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND bot='fox' AND status='running'",
            [&room2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stranded, 1);
    // Clear the transient SQLite failures and set a tight cap of 1 turn: the
    // retry inside `check_limits` must fail `fox`'s stranded row FIRST so `owl`
    // can still complete within the 1-turn cap without hitting a false limit.
    conn.execute_batch(
        "DROP TRIGGER fail_owl_turn;
         DROP TRIGGER fail_turn_update;
         INSERT OR REPLACE INTO settings(key,value) VALUES ('room_bot_turns_per_human_turn','1');",
    )
    .unwrap();
    engine.drain("alice", &room2).await.unwrap();
    let running_after: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND status='running'",
            [&room2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(running_after, 0);
    let failed_fox_room2: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND bot='fox' AND status='failed'",
            [&room2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(failed_fox_room2, 1);
    let completed: i64 = conn
        .query_row(
            "SELECT COUNT(*) FROM room_turns WHERE room_id=? AND bot='owl' AND status='complete'",
            [&room2],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        completed, 1,
        "retrying stale turn cleanup before cap check must prevent stranded rows from consuming turn budget"
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stale_capped_fanout_does_not_stop_resumed_room_generation() {
    use std::sync::atomic::{AtomicBool, Ordering};
    use tokio::sync::Notify;

    struct CappedRaceRunner {
        gen1_entered: Notify,
        gen1_in: AtomicBool,
        gen1_release: Notify,
        gen1_go: AtomicBool,
        gen2_entered: Notify,
        gen2_in: AtomicBool,
        gen2_release: Notify,
        gen2_go: AtomicBool,
        gen3_done: Notify,
        gen3_finished: AtomicBool,
    }
    impl CappedRaceRunner {
        fn new() -> Self {
            Self {
                gen1_entered: Notify::new(),
                gen1_in: AtomicBool::new(false),
                gen1_release: Notify::new(),
                gen1_go: AtomicBool::new(false),
                gen2_entered: Notify::new(),
                gen2_in: AtomicBool::new(false),
                gen2_release: Notify::new(),
                gen2_go: AtomicBool::new(false),
                gen3_done: Notify::new(),
                gen3_finished: AtomicBool::new(false),
            }
        }
    }
    impl RoomRunner for CappedRaceRunner {
        fn run<'a>(
            &'a self,
            _owner: &'a str,
            _bot: &'a str,
            _stored: &'a str,
            text: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<String>> + Send + 'a>> {
            Box::pin(async move {
                if text.contains("first") && !text.contains("second") && !text.contains("third") {
                    self.gen1_in.store(true, Ordering::Release);
                    self.gen1_entered.notify_waiters();
                    loop {
                        let notified = self.gen1_release.notified();
                        if self.gen1_go.load(Ordering::Acquire) {
                            break;
                        }
                        notified.await;
                    }
                    return Ok("gen1 reply".into());
                }
                if text.contains("second") && !text.contains("third") {
                    self.gen2_in.store(true, Ordering::Release);
                    self.gen2_entered.notify_waiters();
                    loop {
                        let notified = self.gen2_release.notified();
                        if self.gen2_go.load(Ordering::Acquire) {
                            break;
                        }
                        notified.await;
                    }
                    return Ok("gen2 reply".into());
                }
                self.gen3_finished.store(true, Ordering::Release);
                self.gen3_done.notify_waiters();
                Ok("gen3 reply".into())
            })
        }
        fn interrupt<'a>(
            &'a self,
            _: &'a str,
            _: &'a str,
        ) -> Pin<Box<dyn Future<Output = Result<()>> + Send + 'a>> {
            Box::pin(async { Ok(()) })
        }
    }

    let h = setup();
    let room = create(&h);
    // Allow 1 bot turn per human message so `@fox @owl first` reserves one bot
    // and marks `capped = true` on the second bot before awaiting fanout.
    db::open(h.path())
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES ('room_bot_turns_per_human_turn','1')",
            [],
        )
        .unwrap();
    let runner = Arc::new(CappedRaceRunner::new());
    let engine = Arc::new(RoomEngine::with_runner(
        h.path().into(),
        runner.clone(),
        EventHub::new(),
    ));

    call(&h, "send", json!({"id": room, "text": "@fox @owl first"}));
    let drain1 = {
        let engine = engine.clone();
        let room = room.clone();
        tokio::spawn(async move { engine.drain("alice", &room).await })
    };
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let notified = runner.gen1_entered.notified();
            if runner.gen1_in.load(Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("gen1 capped fanout did not enter runner");

    // Stop the room (advances generation 1 -> 2), then post message 2 and
    // resume via `notify` so a worker runs generation 2.
    engine.stop("alice", &room).await.unwrap();
    call(&h, "send", json!({"id": room, "text": "@fox second"}));
    engine.notify("alice", &room).await.unwrap();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let notified = runner.gen2_entered.notified();
            if runner.gen2_in.load(Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("gen2 turn did not enter runner");

    // Post message 3 while gen2 is active so `w.dirty = true` is queued for
    // the worker's next loop iteration.
    call(&h, "send", json!({"id": room, "text": "@owl third"}));
    engine.notify("alice", &room).await.unwrap();

    // Now let the stale gen1 capped fanout finish and reach `if capped`:
    // it MUST NOT set `w.stopped` or `w.fence.stopped` on generation 2.
    runner.gen1_go.store(true, Ordering::Release);
    runner.gen1_release.notify_waiters();
    tokio::time::timeout(std::time::Duration::from_secs(5), drain1)
        .await
        .expect("gen1 drain did not finish")
        .unwrap()
        .unwrap();

    // Release gen2: the worker must see `!w.stopped && w.dirty` and still
    // drain message 3 instead of exiting early.
    runner.gen2_go.store(true, Ordering::Release);
    runner.gen2_release.notify_waiters();
    tokio::time::timeout(std::time::Duration::from_secs(5), async {
        loop {
            let notified = runner.gen3_done.notified();
            if runner.gen3_finished.load(Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("stale gen1 capped fanout stopped resumed generation 2 before message 3 drained");
    engine.shutdown().await;
}
