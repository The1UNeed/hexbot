use hexbot_core::{db, runtime_store as store};
use serde_json::{Value, json};
use std::{
    fs,
    path::{Path, PathBuf},
};

fn setup() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','admin',0),('bob','Bob','member',0); INSERT INTO bots(name,owner_id) VALUES ('owl','alice'); INSERT INTO sections(id,bot,title,owner_id) VALUES ('chat','owl','Chat','alice');").unwrap();
    store::open(home.path()).unwrap().execute("INSERT INTO native_sessions(stored_id,owner,bot,prompt) VALUES ('chat','alice','owl','Stable prompt')",[]).unwrap();
    home
}
fn user(text: &str, ts: i64) -> Value {
    json!({"role":"user","content":[{"type":"text","text":text}],"timestamp":ts})
}
fn assistant(text: &str, ts: i64) -> Value {
    json!({"role":"assistant","content":[{"type":"text","text":text}],"timestamp":ts,"provider":"test","model":"model","api":"openai-completions","stopReason":"stop","usage":{"input":10,"output":2,"cacheRead":3,"cacheWrite":4,"totalTokens":19,"cost":{"input":0.1,"output":0.2,"cacheRead":0.03,"cacheWrite":0.04,"total":0.37}}})
}
fn entry(id: &str, parent: Option<&str>, message: Value) -> Value {
    json!({"type":"message","id":id,"parentId":parent,"timestamp":"2026-09-24T00:00:00.000Z","message":message})
}
fn file(home: &Path, entries: &[Value]) -> PathBuf {
    let path = store::session_dir(home, "chat")
        .unwrap()
        .join("conversation.jsonl");
    let mut lines=vec![json!({"type":"session","version":3,"id":"session-id","timestamp":"2026-09-24T00:00:00.000Z","cwd":home}).to_string()];
    lines.extend(entries.iter().map(Value::to_string));
    fs::write(&path, format!("{}\n", lines.join("\n"))).unwrap();
    path
}
fn reconcile(home: &Path) {
    store::reconcile(home, "owl", "chat", "alice").unwrap();
}
fn usage_count(home: &Path) -> usize {
    store::open(home)
        .unwrap()
        .query_row("SELECT count(*) FROM native_usage", [], |r| {
            r.get::<_, i64>(0)
        })
        .unwrap() as usize
}
fn quarantined(home: &Path) -> i64 {
    store::open(home)
        .unwrap()
        .query_row("SELECT count(*) FROM native_quarantine", [], |r| r.get(0))
        .unwrap()
}
fn texts(home: &Path) -> Vec<String> {
    store::history(home, "chat")
        .unwrap()
        .into_iter()
        .map(|m| m["text"].as_str().unwrap_or("").into())
        .collect()
}

#[test]
fn out_of_order_card_answers_recover_once_even_when_the_model_reuses_a_call_id() {
    let home = setup();
    let h = home.path();
    let receipt = |card: &str| {
        json!({
            "role":"toolResult","toolName":"clarify","toolCallId":"reused","timestamp":1000,
            "content":[{"type":"text","text":"pending"}],"details":{"hexbotCard":card}
        })
    };
    let reply = |card: &str, answer: &str, parent: &str| {
        json!({
            "type":"custom_message","customType":"hexbot_card_reply","display":false,
            "timestamp":"2026-09-24T00:00:00.000Z","id":card,"parentId":parent,
            "content":answer,"details":{"cardId":card,"text":answer,"isError":false}
        })
    };
    for id in ["city", "month"] {
        store::project_seeded(h, "chat", "alice", "owl", &receipt(id), None, None).unwrap();
    }
    let (_, cursor, _) = store::history_since(h, "chat", None).unwrap();
    // Pi appended the answers before the daemon could project them.
    file(
        h,
        &[
            entry("a", None, receipt("city")),
            entry("b", Some("a"), receipt("month")),
            reply("month", "June", "b"),
            reply("city", "Berlin", "month"),
        ],
    );
    reconcile(h);
    reconcile(h);
    let (rows, _, delta) = store::history_since(h, "chat", Some(&cursor)).unwrap();
    assert!(!delta);
    assert_eq!(texts(h), ["Berlin", "June"]);
    assert!(
        rows.iter()
            .all(|r| r["role"] == "tool" && r["display_kind"] != "hidden")
    );
}

#[test]
fn recovers_missing_projection_and_usage_once_with_tool_and_hidden_metadata() {
    let home = setup();
    store::stage_prompt(home.path(), "chat", "Hidden instruction", "hidden").unwrap();
    let mut tool_assistant = assistant("Calling tool", 2000);
    tool_assistant["content"].as_array_mut().unwrap().push(
        json!({"type":"toolCall","id":"call-id","name":"read","arguments":{"path":"note.txt"}}),
    );
    let tool = json!({"role":"toolResult","toolCallId":"call-id","toolName":"read","content":[{"type":"text","text":"File contents"}],"isError":false,"timestamp":3000});
    let entries = vec![
        entry("u", None, user("Hidden instruction", 1000)),
        entry("a", Some("u"), tool_assistant),
        entry("t", Some("a"), tool),
        entry("last", Some("t"), assistant("Final answer", 4000)),
    ];
    file(home.path(), &entries);
    reconcile(home.path());
    let first = store::history(home.path(), "chat").unwrap();
    assert_eq!(first.len(), 4);
    assert_eq!(first[0]["display_kind"], "hidden");
    assert_eq!(first[1]["tool_calls"][0]["id"], "call-id");
    // Recovered rows carry the client tool names, the same as live rows.
    assert_eq!(first[1]["tool_calls"][0]["function"]["name"], "read_file");
    assert_eq!(first[2]["tool_call_id"], "call-id");
    assert_eq!(first[2]["name"], "read_file");
    assert_eq!(first[3]["timestamp"], 4.0);
    assert_eq!(
        store::usage(home.path(), "chat").unwrap()["total_tokens"],
        38
    );
    reconcile(home.path());
    assert_eq!(store::history(home.path(), "chat").unwrap(), first);
    assert_eq!(
        store::usage(home.path(), "chat").unwrap()["total_tokens"],
        38
    );
}

#[test]
fn live_journal_is_bound_to_pi_entry_ids_without_duplicate_billing() {
    let home = setup();
    let messages = [user("Question", 1000), assistant("Answer", 2000)];
    store::stage_prompt(home.path(), "chat", "Question", "normal").unwrap();
    for message in &messages {
        store::project_seeded(home.path(), "chat", "alice", "owl", message, None, None).unwrap();
    }
    let old = store::history(home.path(), "chat").unwrap();
    file(
        home.path(),
        &[
            entry("u", None, messages[0].clone()),
            entry("a", Some("u"), messages[1].clone()),
        ],
    );
    reconcile(home.path());
    assert_eq!(store::history(home.path(), "chat").unwrap(), old);
    assert_eq!(usage_count(home.path()), 1);
    let bound: i64 = store::open(home.path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM native_pi_journal WHERE entry_id IS NOT NULL",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(bound, 2);
}

#[test]
fn restores_source_order_and_preserves_unlogged_synthetic_messages() {
    let home = setup();
    let first = user("first", 1000);
    let middle = assistant("middle", 2000);
    let last = user("last", 3000);
    store::project_seeded(home.path(), "chat", "alice", "owl", &first, None, None).unwrap();
    store::append(
        home.path(),
        "chat",
        json!({"role":"assistant","text":"Local status"}),
    )
    .unwrap();
    store::project_seeded(home.path(), "chat", "alice", "owl", &last, None, None).unwrap();
    file(
        home.path(),
        &[
            entry("u", None, first),
            entry("a", Some("u"), middle),
            entry("u2", Some("a"), last),
        ],
    );
    reconcile(home.path());
    assert_eq!(
        texts(home.path()),
        ["first", "Local status", "middle", "last"]
    );
    reconcile(home.path());
    assert_eq!(
        texts(home.path()),
        ["first", "Local status", "middle", "last"]
    );
}

#[test]
fn identical_messages_are_distinct_when_pi_entry_ids_differ() {
    let home = setup();
    let answer = assistant("same", 2000);
    store::project_seeded(home.path(), "chat", "alice", "owl", &answer, None, None).unwrap();
    file(
        home.path(),
        &[
            entry("a", None, answer.clone()),
            entry("b", Some("a"), answer),
        ],
    );
    reconcile(home.path());
    assert_eq!(texts(home.path()), ["same", "same"]);
    assert_eq!(
        store::usage(home.path(), "chat").unwrap()["output_tokens"],
        4
    );
    reconcile(home.path());
    assert_eq!(usage_count(home.path()), 2);
}

#[test]
fn live_cutoff_requires_complete_event_identity_and_rolls_back_uncertain_bindings() {
    let home = setup();
    let h = home.path();
    let old = user("old searchable", 1000);
    let kept = assistant("kept verbatim", 2000);
    let entries = vec![
        entry("old", None, old.clone()),
        entry("kept", Some("old"), kept.clone()),
        json!({"type":"compaction","id":"compact","parentId":"kept","firstKeptEntryId":"kept","summary":"Old summarized"}),
    ];
    let path = file(h, &entries);
    store::project_seeded(h, "chat", "alice", "owl", &old, None, None).unwrap();
    let before = store::history(h, "chat").unwrap();
    // Disk append can beat native projection. Do not bind the earlier event
    // and then invent a boundary from a missing kept projection.
    assert_eq!(store::summarised_before(h, "chat").unwrap_err().code, 5200);
    let conn = store::open(h).unwrap();
    let bound = || {
        conn.query_row(
            "SELECT COUNT(*) FROM native_pi_journal WHERE entry_id IS NOT NULL",
            [],
            |r| r.get::<_, i64>(0),
        )
        .unwrap()
    };
    assert_eq!(bound(), 0);
    assert_eq!(store::history(h, "chat").unwrap(), before);
    store::project_seeded(
        h,
        "chat",
        "alice",
        "owl",
        &kept,
        None,
        Some(&json!({"row_id":"authoritative-row","dream_report_eligible":false})),
    )
    .unwrap();
    let original = store::history(h, "chat").unwrap();
    let version = store::history_version(&conn, "chat").unwrap();
    let bytes = fs::read(&path).unwrap();
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(2));
    assert_eq!(bound(), 2);
    assert_eq!(store::history_version(&conn, "chat").unwrap(), version);
    assert_eq!(store::history(h, "chat").unwrap(), original);
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(usage_count(h), 1);
    // Stable ids are authoritative. Equal displayed text cannot excuse a raw
    // event change, including a tool call newly attached to that same text.
    let mut changed = entries.clone();
    changed[1]["message"]["content"]
        .as_array_mut()
        .unwrap()
        .push(json!({"type":"toolCall","id":"c","name":"read","arguments":{"path":"notes.txt"}}));
    file(h, &changed);
    assert_eq!(store::summarised_before(h, "chat").unwrap_err().code, 5200);
    assert_eq!(store::history(h, "chat").unwrap(), original);
    assert_eq!(usage_count(h), 1);
    fs::write(&path, &bytes).unwrap();
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(2));
    reconcile(h);
    assert_eq!(store::history(h, "chat").unwrap(), original);
    assert_eq!(usage_count(h), 1);
}

async fn search(home: &Path, args: Value) -> hexbot_core::Result<Value> {
    hexbot_core::native_product_tools::call(home, "alice", "owl", "chat", "session_search", &args)
        .await
        .unwrap()
}
/// Conversations matching `query`, at most this one.
async fn hits(home: &Path, query: &str) -> Value {
    search(home, json!({"query":query})).await.unwrap()["count"].clone()
}
/// How many of the chat's messages came before its latest summary.
async fn summarized(home: &Path) -> Value {
    search(home, json!({"session_id":"chat"})).await.unwrap()["message_count"].clone()
}

/// Pi logs its tool catalog and Hexbot's hidden notices, which the live
/// runtime journals only on recovery. They mark no position for history
/// search. Every other message must still match its journal row exactly.
#[tokio::test]
async fn live_cutoff_skips_records_journaled_only_on_recovery() {
    let home = setup();
    let h = home.path();
    fs::create_dir_all(h.join("profiles/owl")).unwrap();
    let custom = |id: &str, parent: &str, kind: &str, display: Value| json!({"type":"custom_message","id":id,"parentId":parent,"timestamp":"2026-09-24T00:00:01.000Z","customType":kind,"content":format!("{kind} instruction"),"display":display});
    let compaction = |id: &str, parent: &str, kept: &str| json!({"type":"compaction","id":id,"parentId":parent,"timestamp":"2026-09-24T00:00:02.000Z","summary":"Summary","firstKeptEntryId":kept,"tokensBefore":100});
    let catalog = json!({"role":"system","content":"","sections":{"preamble":"You are owl."},"toolsAdded":[{"name":"read"}],"timestamp":500});
    let tool_result = |text: &str| json!({"role":"toolResult","toolCallId":"call-1","toolName":"read","content":[{"type":"text","text":text}],"isError":false,"timestamp":5000});
    let mut call = assistant("bravo tool call", 4000);
    call["content"].as_array_mut().unwrap().push(
        json!({"type":"toolCall","id":"call-1","name":"read","arguments":{"path":"notes.txt"}}),
    );
    call["stopReason"] = json!("toolUse");
    // Native projection runs first, as production's message_end listener does.
    let live = [
        user("alpha question", 1000),
        assistant("alpha answer", 2000),
        user("bravo question", 3000),
        call,
        tool_result("bravo tool result"),
        assistant("charlie answer", 6000),
    ];
    for message in &live {
        store::project_seeded(h, "chat", "alice", "owl", message, None, None).unwrap();
    }
    let mut entries = vec![
        entry("catalog", None, catalog),
        entry("u1", Some("catalog"), live[0].clone()),
        entry("a1", Some("u1"), live[1].clone()),
        entry("u2", Some("a1"), live[2].clone()),
        entry("a2", Some("u2"), live[3].clone()),
        entry("t2", Some("a2"), live[4].clone()),
        compaction("c1", "t2", "u2"),
        custom("todo", "c1", "hexbot_todo", json!(false)),
        custom("fallback", "todo", "hexbot_fallback", json!(false)),
        entry("a3", Some("fallback"), live[5].clone()),
    ];
    let path = file(h, &entries);
    let conn = store::open(h).unwrap();
    let count = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
    let bound = || count("SELECT COUNT(*) FROM native_pi_journal WHERE entry_id IS NOT NULL");
    let internal = || {
        count(
            "SELECT COUNT(*) FROM native_pi_journal WHERE json_extract(raw_json,'$.role') IN ('system','custom')",
        )
    };
    let version = || store::history_version(&conn, "chat").unwrap();
    let original = store::history(h, "chat").unwrap();
    let before = version();
    // Speech without its journal row, a visible or unknown notice, and a
    // system record with text leave the boundary unknown. Nothing binds.
    for extra in [
        entry("x", Some("a3"), user("unprojected question", 7000)),
        entry("x", Some("a3"), assistant("unprojected answer", 7000)),
        entry("x", Some("a3"), tool_result("unprojected result")),
        custom("x", "a3", "hexbot_todo", json!(true)),
        custom("x", "a3", "hexbot_fallback", Value::Null),
        custom("x", "a3", "other_notice", json!(false)),
        entry(
            "x",
            Some("a3"),
            json!({"role":"system","content":"Injected instructions","timestamp":7000}),
        ),
    ] {
        let mut changed = entries.clone();
        changed.push(extra);
        file(h, &changed);
        assert_eq!(store::summarised_before(h, "chat").unwrap_err().code, 5200);
        assert_eq!(
            search(h, json!({"query":"alpha"})).await.unwrap_err().code,
            5200
        );
        assert_eq!(bound(), 0);
        assert_eq!(version(), before);
    }
    file(h, &entries);
    for _ in 0..2 {
        assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(3));
        assert_eq!(bound(), 6);
        assert_eq!(internal(), 0);
        assert_eq!(version(), before);
        assert_eq!(store::history(h, "chat").unwrap(), original);
    }
    assert_eq!(summarized(h).await, 2);
    assert_eq!(hits(h, "alpha").await, 1);
    assert_eq!(hits(h, "bravo").await, 0);
    assert_eq!(hits(h, "charlie").await, 0);
    // A later compaction may keep from a hidden notice; the next journaled
    // message marks the boundary. A notice on an abandoned branch marks none.
    let delta = [
        user("delta question", 8000),
        assistant("delta answer", 9000),
    ];
    for message in &delta {
        store::project_seeded(h, "chat", "alice", "owl", message, None, None).unwrap();
    }
    entries.push(custom("abandoned", "a1", "hexbot_fallback", json!(false)));
    entries.push(entry("u4", Some("a3"), delta[0].clone()));
    entries.push(entry("a4", Some("u4"), delta[1].clone()));
    entries.push(compaction("c2", "a4", "todo"));
    file(h, &entries);
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(6));
    assert_eq!(summarized(h).await, 5);
    assert_eq!(hits(h, "bravo").await, 1);
    assert_eq!(hits(h, "charlie").await, 0);
    // Pi keeps nothing when it names its own compaction. Only a notice
    // follows, and the boundary stays finite: a message projected before its
    // append is current context.
    entries.push(compaction("c3", "c2", "c3"));
    entries.push(custom("todo2", "c3", "hexbot_todo", json!(false)));
    file(h, &entries);
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(9));
    assert_eq!(summarized(h).await, 8);
    assert_eq!(hits(h, "charlie").await, 1);
    assert_eq!(hits(h, "delta").await, 1);
    let echo = user("echo pending", 10000);
    store::project_seeded(h, "chat", "alice", "owl", &echo, None, None).unwrap();
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(9));
    assert_eq!(summarized(h).await, 8);
    assert_eq!(hits(h, "echo").await, 0);
    entries.push(entry("u5", Some("todo2"), echo));
    file(h, &entries);
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(9));
    assert_eq!(summarized(h).await, 8);
    assert_eq!(hits(h, "echo").await, 0);
    assert_eq!(bound(), 9);
    assert_eq!(internal(), 0);
    assert_eq!(usage_count(h), 4);
    // Recovery journals the five internal records as hidden rows in log
    // order. Matching them afterwards changes nothing, and their stable ids
    // still bind their exact content.
    reconcile(h);
    assert_eq!(internal(), 5);
    assert_eq!(usage_count(h), 4);
    let recovered = version();
    let history = store::history(h, "chat").unwrap();
    let bytes = fs::read(&path).unwrap();
    for _ in 0..2 {
        assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(13));
        assert_eq!(version(), recovered);
        assert_eq!(store::history(h, "chat").unwrap(), history);
    }
    assert_eq!(history[11]["custom_type"], "hexbot_todo");
    assert_eq!(history[11]["display_kind"], "hidden");
    assert_eq!(summarized(h).await, 11);
    assert_eq!(hits(h, "delta").await, 1);
    assert_eq!(hits(h, "echo").await, 0);
    let mut changed = entries.clone();
    changed[15]["content"] = json!("edited instruction");
    file(h, &changed);
    assert_eq!(store::summarised_before(h, "chat").unwrap_err().code, 5200);
    fs::write(&path, &bytes).unwrap();
    assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(13));
    assert_eq!(fs::read(&path).unwrap(), bytes);
    assert_eq!(usage_count(h), 4);
}

#[test]
fn latest_leaf_selects_branch_without_erasing_compacted_history_or_billed_calls() {
    let home = setup();
    let mut entries = vec![
        entry("root", None, user("root", 1000)),
        entry("a", Some("root"), assistant("shared", 2000)),
        entry("old-u", Some("a"), user("abandoned question", 3000)),
        entry("old-a", Some("old-u"), assistant("abandoned answer", 4000)),
    ];
    file(home.path(), &entries);
    reconcile(home.path());
    assert_eq!(texts(home.path()).len(), 4);
    let (_, cursor, _) = store::history_since(home.path(), "chat", None).unwrap();
    assert_eq!(store::summarised_before(home.path(), "chat").unwrap(), None);
    entries.push(entry("new-u", Some("a"), user("new question", 5000)));
    entries.push(entry("new-a", Some("new-u"), assistant("new answer", 6000)));
    entries.push(json!({"type":"compaction","id":"compact","parentId":"new-a","timestamp":"2026-09-24T00:00:00.000Z","summary":"Context summary","firstKeptEntryId":"new-u","tokensBefore":200}));
    entries.push(json!({"type":"context_edit","id":"edit","parentId":"compact","timestamp":"2026-09-24T00:00:01.000Z","targetId":"new-u","replacement":{"content":"Edited model context"}}));
    file(home.path(), &entries);
    reconcile(home.path());
    assert_eq!(
        texts(home.path()),
        ["root", "shared", "new question", "new answer"]
    );
    // The summary covers root and shared; it kept the new question, row 5.
    assert_eq!(
        store::summarised_before(home.path(), "chat").unwrap(),
        Some(5)
    );
    assert_eq!(usage_count(home.path()), 3);
    let all: i64 = store::open(home.path())
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM native_messages WHERE session_id='chat'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(all, 6);
    let (history, cursor, delta) =
        store::history_since(home.path(), "chat", Some(&cursor)).unwrap();
    assert!(!delta);
    assert_eq!(history, store::history(home.path(), "chat").unwrap());
    entries.push(entry(
        "back",
        Some("old-a"),
        assistant("returned to old branch", 7000),
    ));
    file(home.path(), &entries);
    reconcile(home.path());
    assert_eq!(
        texts(home.path()),
        [
            "root",
            "shared",
            "abandoned question",
            "abandoned answer",
            "returned to old branch"
        ]
    );
    let (history, cursor, delta) =
        store::history_since(home.path(), "chat", Some(&cursor)).unwrap();
    assert!(!delta);
    assert_eq!(history, store::history(home.path(), "chat").unwrap());
    reconcile(home.path());
    let (history, _, delta) = store::history_since(home.path(), "chat", Some(&cursor)).unwrap();
    assert!(delta);
    assert!(history.is_empty());
}

#[test]
fn recovers_compaction_and_noncontext_usage_once_without_displaying_synthetic_messages() {
    let home = setup();
    let usage = assistant("", 1000)["usage"].clone();
    let entries = vec![
        entry("a", None, assistant("answer", 1000)),
        json!({"type":"compaction","id":"c","parentId":"a","timestamp":"2026-09-24T00:00:00Z","summary":"summary","firstKeptEntryId":null,"tokensBefore":10,"usage":usage}),
        json!({"type":"usage","id":"u","parentId":"c","timestamp":"2026-09-24T00:00:01Z","kind":"cache_warm","provider":"test","model":"model","usage":usage}),
    ];
    file(home.path(), &entries);
    reconcile(home.path());
    reconcile(home.path());
    assert_eq!(texts(home.path()), ["answer"]);
    assert_eq!(usage_count(home.path()), 3);
}

#[test]
fn adopts_old_projection_and_usage_without_rebilling_and_preserves_row_identity() {
    let home = setup();
    let message = assistant("existing", 2000);
    store::append(
        home.path(),
        "chat",
        json!({"role":"assistant","text":"existing","row_id":"existing-row","timestamp":2}),
    )
    .unwrap();
    // Seed the old projection format, which had no Pi journal link.
    store::open(home.path()).unwrap().execute(
        "INSERT INTO native_usage(session_id,owner_id,bot,model,provider,input_tokens,output_tokens,cache_read_tokens,cache_write_tokens,cost,timestamp) VALUES ('chat','alice','owl','model','test',10,2,3,4,0.37,2)",
        [],
    ).unwrap();
    file(home.path(), &[entry("a", None, message)]);
    reconcile(home.path());
    assert_eq!(
        store::history(home.path(), "chat").unwrap()[0]["row_id"],
        "existing-row"
    );
    assert_eq!(usage_count(home.path()), 1);
}

#[test]
fn rejected_prompts_do_not_hide_later_visible_messages_and_failed_assistants_still_bill() {
    let home = setup();
    let intent = store::stage_prompt(home.path(), "chat", "same", "hidden").unwrap();
    store::reject_prompt(home.path(), "chat", &intent).unwrap();
    let mut failed = assistant("provider detail", 2000);
    failed["stopReason"] = json!("error");
    failed["errorMessage"] = json!("Provider failed");
    file(
        home.path(),
        &[
            entry("u", None, user("same", 1000)),
            entry("a", Some("u"), failed),
        ],
    );
    reconcile(home.path());
    let history = store::history(home.path(), "chat").unwrap();
    assert_eq!(history.len(), 1);
    assert_eq!(history[0]["display_kind"], "normal");
    assert_eq!(usage_count(home.path()), 1);
}

#[test]
fn torn_last_record_is_backed_up_before_repair_and_invalid_middle_never_changes_projection() {
    let home = setup();
    let path = file(home.path(), &[entry("u", None, user("durable", 1000))]);
    let valid = fs::read(&path).unwrap();
    let mut torn = valid.clone();
    torn.extend_from_slice(b"{\"type\":\"message\",\"id\":");
    fs::write(&path, &torn).unwrap();
    reconcile(home.path());
    assert_eq!(fs::read(&path).unwrap(), valid);
    let backup = fs::read_dir(path.parent().unwrap())
        .unwrap()
        .map(|e| e.unwrap().path())
        .find(|p| {
            p.file_name()
                .unwrap()
                .to_string_lossy()
                .starts_with("conversation.recovery-")
        })
        .unwrap();
    assert_eq!(fs::read(backup).unwrap(), torn);
    let before = store::history(home.path(), "chat").unwrap();
    let mut invalid = valid.clone();
    invalid.extend_from_slice(b"invalid middle\n");
    invalid.extend_from_slice(
        entry("a", Some("u"), assistant("not committed", 2000))
            .to_string()
            .as_bytes(),
    );
    fs::write(&path, &invalid).unwrap();
    assert!(store::reconcile(home.path(), "owl", "chat", "alice").is_err());
    assert_eq!(store::history(home.path(), "chat").unwrap(), before);
    assert_eq!(fs::read(&path).unwrap(), invalid);
}

#[test]
fn rejects_wrong_owner_and_broken_parent_graph_without_projection_changes() {
    let home = setup();
    file(home.path(), &[entry("u", None, user("private", 1000))]);
    assert_eq!(
        store::reconcile(home.path(), "owl", "chat", "bob")
            .unwrap_err()
            .code,
        4302
    );
    assert!(store::history(home.path(), "chat").unwrap().is_empty());
    file(
        home.path(),
        &[entry("u", Some("missing"), user("invalid", 1000))],
    );
    assert!(store::reconcile(home.path(), "owl", "chat", "alice").is_err());
    assert!(store::history(home.path(), "chat").unwrap().is_empty());
}

#[test]
#[ignore = "requires HEXBOT_TEST_PI pointing to the pinned Pi executable"]
fn actual_pi_tree_and_compaction_fixture_reconciles_without_a_provider_call() {
    let executable =
        fs::canonicalize(std::env::var_os("HEXBOT_TEST_PI").expect("set HEXBOT_TEST_PI")).unwrap();
    let module = executable
        .ancestors()
        .skip(1)
        .map(|parent| parent.join("core/session-manager.js"))
        .find(|path| path.is_file())
        .expect("Pi package includes core/session-manager.js");
    let home = setup();
    let script = r#"import {pathToFileURL} from 'node:url';const {SessionManager}=await import(pathToFileURL(process.argv[1]));const cwd=process.argv[2];const s=SessionManager.create(cwd,cwd+'/source');const usage={input:10,output:2,cacheRead:0,cacheWrite:0,totalTokens:12,cost:{input:0,output:0,cacheRead:0,cacheWrite:0,total:0}};const user=text=>({role:'user',content:[{type:'text',text}],timestamp:Date.now()});const answer=text=>({role:'assistant',content:[{type:'text',text}],api:'openai-completions',provider:'test',model:'test',usage,stopReason:'stop',timestamp:Date.now()});s.appendMessage(user('root'));const shared=s.appendMessage(answer('shared'));s.appendMessage(user('abandoned'));s.appendMessage(answer('old branch'));s.branch(shared);const keep=s.appendMessage(user('new branch'));s.appendMessage(answer('new answer'));s.appendCompaction('summary',keep,100);s.appendContextEdit(keep,{content:'model-only rewrite'});console.log(JSON.stringify({file:s.getSessionFile(),context:s.buildSessionContext().messages}));"#;
    let result = std::process::Command::new("node")
        .args(["--input-type=module", "-e", script])
        .arg(&module)
        .arg(home.path())
        .output()
        .unwrap();
    assert!(
        result.status.success(),
        "{}",
        String::from_utf8_lossy(&result.stderr)
    );
    let generated: Value = serde_json::from_slice(&result.stdout).unwrap();
    let target = store::session_dir(home.path(), "chat")
        .unwrap()
        .join("conversation.jsonl");
    fs::copy(generated["file"].as_str().unwrap(), target).unwrap();
    reconcile(home.path());
    assert_eq!(
        texts(home.path()),
        ["root", "shared", "new branch", "new answer"]
    );
    assert_eq!(usage_count(home.path()), 3);
    let context = generated["context"].to_string();
    assert!(context.contains("model-only rewrite"));
    assert!(!context.contains("old branch"));
    reconcile(home.path());
    assert_eq!(texts(home.path()).len(), 4);
    actual_pi_live_search(&module);
}

/// The real pinned SessionManager owns every stable id and append. Native
/// projection runs first, as production's message_end listener does. Each
/// response is a file barrier, without retirement, reopen or reconciliation.
fn actual_pi_live_search(module: &Path) {
    use std::io::{BufRead, BufReader, Write};
    use std::process::{Command, Stdio};
    let home = setup();
    let h = home.path();
    fs::create_dir_all(h.join("profiles/owl")).unwrap();
    let path = store::session_dir(h, "chat")
        .unwrap()
        .join("conversation.jsonl");
    let mut child = Command::new("node").args(["--input-type=module", "-e", r#"
        import {pathToFileURL} from 'node:url';
        import {createInterface} from 'node:readline';
        const {SessionManager} = await import(pathToFileURL(process.argv[1]));
        const {convertToLlm} = await import(pathToFileURL(process.argv[1].replace('session-manager.js', 'messages.js')));
        const {convertMessages} = await import(pathToFileURL(process.argv[1].replace('pi-coding-agent/dist/core/session-manager.js', 'pi-ai/dist/api/openai-completions.js')));
        const manager = SessionManager.open(process.argv[2], undefined, process.argv[3]);
        const model = {id:'model',provider:'test',api:'openai-completions',input:['text'],reasoning:false};
        for await (const line of createInterface({input:process.stdin})) {
            const c = JSON.parse(line);
            let id;
            if (c.type === 'append') id = manager.appendMessage(c.message);
            if (c.type === 'compact') id = manager.appendCompaction('Archive summary', c.kept ?? undefined, 100);
            const context = manager.buildSessionContext().messages;
            console.log(JSON.stringify({id,context,payload:convertMessages(model,{messages:convertToLlm(context),tools:[]},{},{})}));
        }
    "#]).arg(module).arg(&path).arg(h).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::inherit()).spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    let mut output = BufReader::new(child.stdout.take().unwrap());
    let mut request = |value: Value| -> Value {
        writeln!(input, "{value}").unwrap();
        input.flush().unwrap();
        let mut line = String::new();
        assert_ne!(output.read_line(&mut line).unwrap(), 0, "Pi fixture exited");
        serde_json::from_str(&line).unwrap()
    };
    let mut tool = assistant("kept tool call", 4000);
    tool["content"].as_array_mut().unwrap().push(
        json!({"type":"toolCall","id":"call-1","name":"read","arguments":{"path":"notes.txt"}}),
    );
    tool["stopReason"] = json!("toolUse");
    let messages = [
        user("old archive question", 1000),
        assistant("old archive answer", 2000),
        user("identical", 3000),
        user("identical", 3000),
        tool,
        json!({"role":"toolResult","toolCallId":"call-1","toolName":"read","content":[{"type":"text","text":"kept tool result"}],"isError":false,"timestamp":5000}),
        assistant("kept final answer", 6000),
    ];
    let mut ids = vec![];
    for message in &messages {
        store::project_seeded(h, "chat", "alice", "owl", message, None, None).unwrap();
        ids.push(request(json!({"type":"append","message":message}))["id"].clone());
    }
    let original = store::history(h, "chat").unwrap();
    let usage = store::usage(h, "chat").unwrap();
    let frozen: (String, String) = store::open(h)
        .unwrap()
        .query_row(
            "SELECT prompt,options FROM native_sessions WHERE stored_id='chat'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();
    let search = || {
        runtime.block_on(async {
            hexbot_core::native_product_tools::call(
                h,
                "alice",
                "owl",
                "chat",
                "session_search",
                &json!({"session_id":"chat"}),
            )
            .await
            .unwrap()
        })
    };
    assert_eq!(search().unwrap_err().code, 4205);
    let before = request(json!({"type":"context"}));
    assert_eq!(before["context"].as_array().unwrap().len(), 7);
    let context = request(json!({"type":"compact","kept":ids[3]}));
    let bytes = fs::read(&path).unwrap();
    let read = search().unwrap();
    assert_eq!(read["message_count"], 3, "{read}");
    assert_eq!(
        read["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|m| m["id"].as_i64().unwrap())
            .collect::<Vec<_>>(),
        [1, 2, 3]
    );
    let wire = context["payload"].to_string();
    assert!(wire.contains("Archive summary"));
    assert!(!wire.contains("old archive"));
    assert_eq!(wire.matches("identical").count(), 1);
    assert!(wire.contains("kept tool result"));
    let calls = context["payload"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|m| m["tool_calls"].as_array())
        .flatten()
        .map(|c| c["id"].clone())
        .collect::<Vec<_>>();
    let results = context["payload"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|m| m["role"] == "tool")
        .map(|m| m["tool_call_id"].clone())
        .collect::<Vec<_>>();
    assert_eq!(calls, [json!("call-1")]);
    assert_eq!(results, calls);
    println!(
        "{}",
        json!({"phase":"live-compacted","read":read,"context":context,"usage":usage})
    );
    for _ in 0..2 {
        assert_eq!(store::summarised_before(h, "chat").unwrap(), Some(4));
        assert_eq!(store::history(h, "chat").unwrap(), original);
        assert_eq!(store::usage(h, "chat").unwrap(), usage);
        assert_eq!(fs::read(&path).unwrap(), bytes);
    }
    let all = request(json!({"type":"compact"}));
    assert_eq!(all["context"].as_array().unwrap().len(), 1);
    assert_eq!(search().unwrap()["message_count"], 7);
    let next = user("next event before append", 7000);
    store::project_seeded(h, "chat", "alice", "owl", &next, None, None).unwrap();
    assert_eq!(search().unwrap()["message_count"], 7);
    let next_context = request(json!({"type":"append","message":next}));
    assert_eq!(search().unwrap()["message_count"], 7);
    assert!(
        next_context["payload"]
            .to_string()
            .contains("next event before append")
    );
    assert_eq!(usage_count(h), 3);
    assert_eq!(store::usage(h, "chat").unwrap(), usage);
    let saved: (String, String) = store::open(h)
        .unwrap()
        .query_row(
            "SELECT prompt,options FROM native_sessions WHERE stored_id='chat'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .unwrap();
    assert_eq!(saved, frozen);
    drop(input);
    assert!(child.wait().unwrap().success());
    // Healthy already-bound recovery remains idempotent after the live checks.
    reconcile(h);
    assert_eq!(search().unwrap()["message_count"], 7);
    assert_eq!(store::usage(h, "chat").unwrap(), usage);
}

#[test]
fn startup_recovery_counts_unread_history_and_usage_before_any_session_open() {
    let home = setup();
    file(
        home.path(),
        &[
            entry("u", None, user("unread request", 1000)),
            entry("a", Some("u"), assistant("unread response", 2000)),
        ],
    );
    assert_eq!(
        hexbot_core::settings::summary(home.path(), "alice", 0.0).unwrap()["input_tokens"],
        0
    );
    store::reconcile_all(home.path()).unwrap();
    let usage = hexbot_core::settings::summary(home.path(), "alice", 0.0).unwrap();
    assert_eq!(usage["input_tokens"], 17);
    assert_eq!(usage["output_tokens"], 2);
    assert_eq!(
        store::summary(home.path(), "chat").unwrap()["message_count"],
        2
    );
    assert_eq!(
        store::summary(home.path(), "chat").unwrap()["preview"],
        "unread response"
    );
    let digest =
        hexbot_core::dreaming::build_digest(home.path(), "owl", 0.0, f64::MAX, None).unwrap();
    assert_eq!(
        digest["sections"][0]["transcript"],
        "user: unread request\nassistant: unread response"
    );
    store::reconcile_all(home.path()).unwrap();
    assert_eq!(usage_count(home.path()), 1);
}

#[test]
fn stale_unsent_intents_do_not_hide_future_equal_text_and_timestampless_events_stay_distinct() {
    let home = setup();
    store::stage_prompt(home.path(), "chat", "same", "hidden").unwrap();
    file(home.path(), &[]);
    reconcile(home.path());
    for _ in 0..2 {
        store::stage_prompt(home.path(), "chat", "same", "normal").unwrap();
        store::project_seeded(
            home.path(),
            "chat",
            "alice",
            "owl",
            &json!({"role":"user","content":"same"}),
            None,
            None,
        )
        .unwrap();
        store::project_seeded(home.path(),"chat","alice","owl",&json!({"role":"assistant","content":[{"type":"text","text":"repeat"}],"usage":{"input":1,"output":1},"stopReason":"stop"}),None,None).unwrap();
    }
    let history = store::history(home.path(), "chat").unwrap();
    assert_eq!(history.len(), 4);
    assert_eq!(history[0]["display_kind"], "normal");
    assert_eq!(history[2]["display_kind"], "normal");
    assert_eq!(
        store::usage(home.path(), "chat").unwrap()["input_tokens"],
        2
    );
}

#[test]
fn startup_leaves_io_failures_in_place_but_quarantines_bad_data() {
    let home = setup();
    let path = store::session_dir(home.path(), "chat")
        .unwrap()
        .join("conversation.jsonl");
    fs::create_dir(&path).unwrap();
    store::reconcile_all(home.path()).unwrap();
    assert!(path.is_dir());
    assert_eq!(quarantined(home.path()), 0);
    fs::remove_dir(&path).unwrap();
    fs::write(&path, "{bad json}\n").unwrap();
    store::reconcile_all(home.path()).unwrap();
    assert!(!path.exists());
    assert_eq!(quarantined(home.path()), 1);
    assert_eq!(
        store::reconcile(home.path(), "owl", "chat", "alice")
            .unwrap_err()
            .data
            .unwrap()["quarantined"],
        true
    );
}

#[test]
fn failed_projection_recovery_preserves_the_log_and_skips_it_for_canonical_chat() {
    let home = setup();
    let path = file(
        home.path(),
        &[entry("u", None, user("Recover later", 100_000))],
    );
    let original = fs::read(&path).unwrap();
    store::open(home.path()).unwrap().execute_batch(
        "CREATE TRIGGER refuse_projection BEFORE INSERT ON native_pi_journal WHEN NEW.session_id='chat' BEGIN SELECT RAISE(ABORT,'projection unavailable'); END;",
    ).unwrap();
    hexbot_core::catalog::one_chat_per_bot(home.path()).unwrap();
    let chosen = hexbot_core::catalog::chat_section(home.path(), "alice", "owl").unwrap();
    assert_ne!(chosen["id"], "chat");
    assert_eq!(fs::read(&path).unwrap(), original);
    assert_eq!(quarantined(home.path()), 0);
    store::open(home.path())
        .unwrap()
        .execute_batch("DROP TRIGGER refuse_projection")
        .unwrap();
    assert!(store::reconcile_all(home.path()).unwrap().is_empty());
    assert_eq!(texts(home.path()), ["Recover later"]);
    assert_eq!(
        hexbot_core::catalog::chat_section(home.path(), "alice", "owl").unwrap()["id"],
        "chat"
    );
    assert_eq!(fs::read(&path).unwrap(), original);
}

#[test]
fn quarantine_survives_restarts_and_lifts_once_the_conversation_is_restored() {
    let home = setup();
    let dir = store::session_dir(home.path(), "chat").unwrap();
    let path = dir.join("conversation.jsonl");
    let files = || {
        let mut names = fs::read_dir(&dir)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().into_string().unwrap())
            .collect::<Vec<_>>();
        names.sort();
        names
    };
    fs::write(&path, "{bad json}\n").unwrap();
    store::reconcile_all(home.path()).unwrap();
    assert_eq!(quarantined(home.path()), 1);
    let kept = files();
    assert_eq!(kept.len(), 1);
    assert!(kept[0].starts_with("conversation.quarantine-"));
    // Restarting with nothing to recover keeps the flag and moves no more files.
    store::reconcile_all(home.path()).unwrap();
    assert_eq!(quarantined(home.path()), 1);
    assert_eq!(files(), kept);
    // Restoring a good file, as the error message asks, reopens the section.
    file(home.path(), &[entry("u", None, user("Restored", 1000))]);
    store::reconcile_all(home.path()).unwrap();
    assert_eq!(quarantined(home.path()), 0);
    assert!(path.exists());
    reconcile(home.path());
    assert_eq!(texts(home.path()), vec!["Restored"]);
    // A file that is still damaged goes straight back into quarantine.
    fs::write(&path, "{bad json}\n").unwrap();
    store::reconcile_all(home.path()).unwrap();
    assert_eq!(quarantined(home.path()), 1);
    assert!(!path.exists());
}

#[test]
fn already_imported_dream_log_adoption_preserves_raw_history_and_forks_clean_context() {
    use hexbot_core::catalog;
    for (compacted, partial, renamed, branched) in [
        (false, false, false, false),
        (true, false, true, false),
        (false, true, true, false),
        (false, false, true, true),
    ] {
        let home = setup();
        let h = home.path();
        db::open(h).unwrap().execute_batch("UPDATE sections SET title='Dreams' WHERE id='chat'; INSERT INTO dreams(id,bot,started_at,status,summary) VALUES('dream','owl',1,'complete','REPORT_SECRET');").unwrap();
        if renamed {
            db::open(h)
                .unwrap()
                .execute(
                    "UPDATE sections SET title='Night notes' WHERE id='chat'",
                    [],
                )
                .unwrap();
        }
        let mut entries = vec![
            entry("report", None, assistant("REPORT_SECRET", 1000)),
            entry("human", Some("report"), user("Keep my human reply", 2000)),
            entry("reply", Some("human"), assistant("Keep the answer", 3000)),
        ];
        if compacted {
            entries.push(json!({"type":"compaction","id":"summary","parentId":"reply","timestamp":"2026-09-24T00:00:04Z","summary":"Contaminated summary REPORT_SECRET","firstKeptEntryId":"reply","tokensBefore":100}));
        }
        if branched {
            entries.push(json!({"type":"branch_summary","id":"branch","parentId":"human","fromId":"reply","timestamp":"2026-09-24T00:00:05Z","summary":"Abandoned branch REPORT_SECRET"}));
        }
        let original = file(h, &entries);
        let bytes = fs::read(&original).unwrap();
        if !partial {
            reconcile(h);
        }
        let frozen: (String, String) = store::open(h)
            .unwrap()
            .query_row(
                "SELECT prompt,options FROM native_sessions WHERE stored_id='chat'",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap();
        catalog::one_chat_per_bot(h).unwrap();
        db::open(h).unwrap().execute_batch("CREATE TRIGGER stop_adoption BEFORE INSERT ON sections BEGIN SELECT RAISE(ABORT,'controlled adoption stop'); END;").unwrap();
        assert!(catalog::chat_section(h, "alice", "owl").is_err());
        assert_eq!(
            fs::read_dir(h.join("runtime/sessions")).unwrap().count(),
            1,
            "uncommitted derived context was orphaned"
        );
        assert_eq!(
            store::open(h)
                .unwrap()
                .query_row(
                    "SELECT COUNT(*) FROM native_messages WHERE session_id<>'chat'",
                    [],
                    |r| r.get::<_, i64>(0)
                )
                .unwrap(),
            0
        );
        db::open(h)
            .unwrap()
            .execute_batch("DROP TRIGGER stop_adoption")
            .unwrap();
        let selected = catalog::chat_section(h, "alice", "owl").unwrap();
        let selected = selected["id"].as_str().unwrap();
        let context = fs::read_to_string(
            store::session_dir(h, selected)
                .unwrap()
                .join("conversation.jsonl"),
        )
        .unwrap();
        if let Ok(pi) = std::env::var("HEXBOT_TEST_PI") {
            let module = Path::new(&pi)
                .parent()
                .unwrap()
                .parent()
                .unwrap()
                .join("@earendil-works/pi-coding-agent/dist/core/session-manager.js");
            let output = std::process::Command::new("node").arg("--input-type=module").arg("-e").arg(r#"
                import {pathToFileURL} from 'node:url';
                const {SessionManager} = await import(pathToFileURL(process.env.PI_MODULE));
                const manager = SessionManager.open(process.env.CHAT_FILE);
                const before = JSON.stringify(manager.buildSessionContext().messages);
                console.log(JSON.stringify({phase:'adopted',report:before.includes('REPORT_SECRET'),human:before.includes('Keep my human reply')}));
                if (before.includes('REPORT_SECRET') || !before.includes('Keep my human reply')) process.exit(2);
                const summary = manager.buildSessionContext().messages.map(m => JSON.stringify(m.content)).join(' ');
                manager.appendCompaction(summary, manager.getEntries().at(-1).id, 100);
                const after = JSON.stringify(SessionManager.open(process.env.CHAT_FILE).buildSessionContext().messages);
                console.log(JSON.stringify({phase:'compacted',report:after.includes('REPORT_SECRET'),human:after.includes('Keep my human reply')}));
                if (after.includes('REPORT_SECRET') || !after.includes('Keep my human reply')) process.exit(3);
            "#).env("PI_MODULE", module).env("CHAT_FILE", store::session_dir(h, selected).unwrap().join("conversation.jsonl")).output().unwrap();
            println!("{}", String::from_utf8_lossy(&output.stdout));
            assert!(
                output.status.success(),
                "Pinned Pi context inspection failed: {}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
        assert!(
            !context.contains("REPORT_SECRET"),
            "adopted owner context still contains a report: {context}"
        );
        assert!(context.contains("Keep my human reply"));
        assert!(context.contains("Keep the answer"));
        assert_ne!(
            selected, "chat",
            "adoption must start an independent Pi conversation"
        );
        assert_eq!(
            fs::read(&original).unwrap(),
            bytes,
            "original Pi prefix was edited"
        );
        assert_eq!(
            store::open(h)
                .unwrap()
                .query_row(
                    "SELECT prompt,options FROM native_sessions WHERE stored_id='chat'",
                    [],
                    |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?))
                )
                .unwrap(),
            frozen
        );
        let history = store::history(h, selected).unwrap();
        assert!(
            history
                .iter()
                .any(|m| m["text"] == "REPORT_SECRET" && m["dream"] == true)
        );
        assert_eq!(
            history
                .iter()
                .filter(|m| m["text"] == "Keep my human reply")
                .count(),
            1
        );
        assert_eq!(
            catalog::chat_section(h, "alice", "owl").unwrap()["id"],
            selected
        );
        assert!(
            !serde_json::to_string(
                &store::compaction_summaries(h, selected, 0., f64::MAX).unwrap()
            )
            .unwrap()
            .contains("REPORT_SECRET")
        );
        assert_eq!(store::usage(h, selected).unwrap()["total_tokens"], 0);
        let digest = hexbot_core::dreaming::build_digest(h, "owl", 0., f64::MAX, None).unwrap();
        assert!(!digest.to_string().contains("REPORT_SECRET"));
        assert!(digest.to_string().contains("Keep my human reply"));
        assert!(
            digest["sections"]
                .as_array()
                .unwrap()
                .iter()
                .all(|section| section["id"] != "chat")
        );
        store::append(
            h,
            "chat",
            json!({"role":"user","text":"Late old-client reply","timestamp":9}),
        )
        .unwrap();
        let later = hexbot_core::dreaming::build_digest(h, "owl", 0., f64::MAX, None)
            .unwrap()
            .to_string();
        assert!(later.contains("Late old-client reply"));
        assert!(!later.contains("REPORT_SECRET"));
    }
}
