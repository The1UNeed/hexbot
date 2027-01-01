use super::*;

#[test]
fn replies_precede_pending_follow_ups_while_the_next_reply_is_streaming() {
    let home = common::TestHome::new();
    let h = home.path();
    append(h, "chat", json!({"role":"user","text":"first"})).unwrap();
    for text in ["second", "third"] {
        let id = stage_prompt(h, "chat", text, "normal").unwrap();
        answer_prompt(h, "chat", &id, &[]).unwrap();
    }
    for (role, content) in [("assistant", "reply"), ("user", "second")] {
        let message = json!({"role":role,"content":content});
        project_seeded(h, "chat", "alice", "owl", &message, None, None).unwrap();
    }
    let rows = history(h, "chat").unwrap();
    let texts = rows
        .iter()
        .map(|row| row["text"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(texts, ["first", "reply", "second", "third"]);
}

#[test]
fn history_cursor_is_scoped_to_its_conversation_and_rejects_bad_positions() {
    let home = common::TestHome::new();
    let h = home.path();
    for stored in ["old", "replacement"] {
        append(h, stored, json!({"role":"user","text":stored})).unwrap();
    }
    let (_, cursor, _) = history_since(h, "old", None).unwrap();
    let (rows, _, delta) = history_since(h, "replacement", Some(&cursor)).unwrap();
    assert!(!delta);
    assert_eq!(rows[0]["text"], "replacement");
    let prefix = cursor.rsplit_once(':').unwrap().0;
    for bad in [
        format!("{prefix}:-1"),
        format!("{prefix}:2"),
        format!("{prefix}:9223372036854775808"),
        format!("{cursor}:extra"),
        String::new(),
    ] {
        let (rows, _, delta) = history_since(h, "old", Some(&bad)).unwrap();
        assert!(!delta, "{bad}");
        assert_eq!(rows[0]["text"], "old");
    }
    let (rows, cursor, delta) = history_since(h, "empty", None).unwrap();
    assert!(!delta);
    assert!(rows.is_empty());
    append(h, "empty", json!({"role":"user","text":"first"})).unwrap();
    let (rows, _, delta) = history_since(h, "empty", Some(&cursor)).unwrap();
    assert!(delta);
    assert_eq!(rows[0]["text"], "first");
}

#[test]
fn history_cursor_resets_for_backfills_reordering_and_journal_visibility_changes() {
    for case in [
        "backfill",
        "reorder",
        "hide",
        "reveal",
        "hidden_link",
        "unlink",
        "duplicate_link",
        "move_link",
    ] {
        let home = common::TestHome::new();
        let h = home.path();
        for text in ["one", "two", "three"] {
            append(h, "chat", json!({"role":"user","text":text})).unwrap();
        }
        let conn = open(h).unwrap();
        if case == "backfill" {
            conn.execute(
                "DELETE FROM native_messages WHERE session_id='chat' AND seq=2",
                [],
            )
            .unwrap();
        }
        if matches!(
            case,
            "hide" | "reveal" | "unlink" | "duplicate_link" | "move_link"
        ) {
            conn.execute("INSERT INTO native_pi_journal(journal_id,session_id,raw_json,projection_seq,active) VALUES('j','chat','{}',1,?)", [i64::from(!matches!(case, "reveal" | "unlink"))]).unwrap();
        }
        let (before, cursor, _) = history_since(h, "chat", None).unwrap();
        match case {
            "backfill" => {
                conn.execute("INSERT INTO native_messages VALUES('chat',2,'{\"role\":\"user\",\"text\":\"middle\"}')", []).unwrap();
            }
            "reorder" => reorder_projection(&conn, "chat", &[3, 1, 2]).unwrap(),
            "hide" => {
                conn.execute(
                    "UPDATE native_pi_journal SET active=0 WHERE journal_id='j'",
                    [],
                )
                .unwrap();
            }
            "reveal" => {
                conn.execute(
                    "UPDATE native_pi_journal SET active=1 WHERE journal_id='j'",
                    [],
                )
                .unwrap();
            }
            "hidden_link" => {
                conn.execute("INSERT INTO native_pi_journal(journal_id,session_id,raw_json,projection_seq,active) VALUES('j','chat','{}',1,0)", []).unwrap();
            }
            "unlink" => {
                conn.execute("DELETE FROM native_pi_journal WHERE journal_id='j'", [])
                    .unwrap();
            }
            "duplicate_link" => {
                conn.execute("INSERT INTO native_pi_journal(journal_id,session_id,raw_json,projection_seq) VALUES('j2','chat','{}',1)", []).unwrap();
            }
            "move_link" => {
                conn.execute(
                    "UPDATE native_pi_journal SET projection_seq=2,active=0 WHERE journal_id='j'",
                    [],
                )
                .unwrap();
            }
            _ => unreachable!(),
        }
        let (after, next, delta) = history_since(h, "chat", Some(&cursor)).unwrap();
        assert!(!delta, "{case}");
        assert_ne!(after, before, "{case}");
        assert_eq!(after, history(h, "chat").unwrap(), "{case}");
        let (rows, _, delta) = history_since(h, "chat", Some(&next)).unwrap();
        assert!(delta, "{case}");
        assert!(rows.is_empty(), "{case}");
    }
}

#[test]
fn purge_removes_history_rewrite_counters_for_the_whole_owned_tree() {
    let home = common::TestHome::new();
    let h = home.path();
    crate::db::migrate(h).unwrap();
    let conn = open(h).unwrap();
    conn.execute_batch("INSERT INTO native_sessions VALUES('parent','alice','owl','','{}'),('child','alice','owl','','{\"parent_session\":\"parent\"}');").unwrap();
    for stored in ["parent", "child"] {
        append(h, stored, json!({"role":"user","text":"gone"})).unwrap();
        conn.execute("UPDATE native_messages SET message_json=json_set(message_json,'$.text','edited') WHERE session_id=?", [stored]).unwrap();
        let rewrites: i64 = conn
            .query_row(
                "SELECT count FROM native_history_rewrites WHERE session_id=?",
                [stored],
                |r| r.get(0),
            )
            .unwrap();
        assert!(rewrites > 0);
    }
    delete(h, "parent").unwrap();
    for stored in ["parent", "child"] {
        for table in [
            "native_history_versions",
            "native_history_rewrites",
            "native_messages",
            "native_pi_journal",
        ] {
            let count: i64 = conn
                .query_row(
                    &format!("SELECT count(*) FROM {table} WHERE session_id=?"),
                    [stored],
                    |r| r.get(0),
                )
                .unwrap();
            assert_eq!(count, 0, "{stored}: {table}");
        }
        assert!(append(h, stored, json!({"role":"user","text":"late"})).is_err());
    }
}

#[test]
fn chat_fork_refuses_a_target_with_a_history_rewrite_counter() {
    let home = common::TestHome::new();
    let h = home.path();
    let conn = open(h).unwrap();
    conn.execute("INSERT INTO native_history_rewrites VALUES('target',1)", [])
        .unwrap();
    assert!(prepare_chat_fork(h, "source", "target", "owl", "alice").is_err());
    let count: i64 = conn
        .query_row("SELECT count(*) FROM native_pending_chat_forks", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(count, 0);
}

#[test]
fn a_store_set_up_once_is_set_up_again_when_its_schema_changes_or_the_file_is_replaced() {
    let home = common::TestHome::new();
    let h = home.path();
    let table = |conn: &Connection| -> bool {
        conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM sqlite_master WHERE name='native_fresh')",
            [],
            |r| r.get(0),
        )
        .unwrap()
    };
    assert!(table(&open(h).unwrap()));
    // Another connection drops a table: the next open sees the schema move.
    open(h)
        .unwrap()
        .execute_batch("DROP TABLE native_fresh")
        .unwrap();
    assert!(table(&open(h).unwrap()));
    // A file replaced while the daemon runs starts empty and is set up again.
    for suffix in ["", "-wal", "-shm"] {
        let _ = fs::remove_file(h.join(format!("hexbot-runtime.db{suffix}")));
    }
    assert!(table(&open(h).unwrap()));
}

#[test]
fn history_reads_leave_out_image_bytes_and_keep_the_words() {
    let home = common::TestHome::new();
    let h = home.path();
    let shot = json!({"type":"image","mimeType":"image/png","data":"iVBORw0KGgo"});
    append(
        h,
        "chat",
        json!({"role":"tool","text":"typed","content":[{"type":"text","text":"typed"},shot]}),
    )
    .unwrap();
    let (rows, cursor, _) = history_since(h, "chat", None).unwrap();
    let words = json!([{"type":"text","text":"typed"},{"type":"image","mimeType":"image/png"}]);
    assert_eq!(rows[0]["content"], words);
    assert_eq!(rows[0]["text"], "typed");
    // A delta read leaves them out the same way.
    append(
        h,
        "chat",
        json!({"role":"user","text":"look","content":[{"type":"text","text":"look"},shot]}),
    )
    .unwrap();
    let (rows, _, delta) = history_since(h, "chat", Some(&cursor)).unwrap();
    assert!(delta);
    assert_eq!(
        rows[0]["content"][1],
        json!({"type":"image","mimeType":"image/png"})
    );
    // The stored rows, which the bot's context is built from, keep the image.
    assert_eq!(history(h, "chat").unwrap()[0]["content"][1], shot);
}

/// Exchanges of a user row, an assistant row and a tool row, numbered from 1.
fn exchanges(h: &Path, stored: &str, count: usize) {
    for n in 1..=count {
        append(h, stored, json!({"role":"user","text":format!("ask {n}")})).unwrap();
        append(h, stored, json!({"role":"assistant","text":format!("call {n}"),"tool_calls":[{"id":format!("t{n}")}]})).unwrap();
        append(
            h,
            stored,
            json!({"role":"tool","tool_call_id":format!("t{n}"),"text":format!("result {n}")}),
        )
        .unwrap();
    }
}

fn texts(page: &Value) -> Vec<String> {
    page["messages"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| m["text"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn history_limit_sends_the_newest_exchanges_and_pages_back_to_the_start() {
    let home = common::TestHome::new();
    let h = home.path();
    exchanges(h, "chat", 30);
    // 20 rows reach back into exchange 24; the page starts at its user row.
    let tail = history_page(h, "chat", &json!({"history_limit":20})).unwrap();
    assert_eq!(tail["history_delta"], false);
    let rows = texts(&tail);
    assert_eq!(rows.len(), 21);
    assert_eq!(rows[0], "ask 24");
    assert_eq!(rows.last().unwrap(), "result 30");
    let mut before = tail["history_before"].as_str().unwrap().to_owned();
    let mut all = rows;
    loop {
        let page = history_page(
            h,
            "chat",
            &json!({"history_before":before,"history_limit":20}),
        )
        .unwrap();
        let older = texts(&page);
        assert_eq!(older[0].split(' ').next(), Some("ask"));
        all.splice(0..0, older);
        match page["history_before"].as_str() {
            Some(next) => before = next.to_owned(),
            None => break,
        }
    }
    assert_eq!(all.len(), 90);
    assert_eq!(all[0], "ask 1");
    let whole: Vec<_> = history(h, "chat")
        .unwrap()
        .iter()
        .map(|m| m["text"].as_str().unwrap().to_owned())
        .collect();
    assert_eq!(all, whole);
    // A short chat is whole: nothing before it.
    exchanges(h, "short", 2);
    let page = history_page(h, "short", &json!({"history_limit":20})).unwrap();
    assert_eq!(texts(&page).len(), 6);
    assert!(page["history_before"].is_null());
}

#[test]
fn history_bytes_stops_after_a_large_exchange_and_keeps_the_rest_reachable() {
    let home = common::TestHome::new();
    let h = home.path();
    exchanges(h, "chat", 1);
    append(h, "chat", json!({"role":"user","text":"large ask"})).unwrap();
    append(h, "chat", json!({"role":"tool","text":"x".repeat(4096)})).unwrap();
    append(h, "chat", json!({"role":"user","text":"look"})).unwrap();
    append(
        h,
        "chat",
        json!({"role":"tool","text":"screenshot","content":[{"type":"image","data":"x".repeat(4096)}]}),
    )
    .unwrap();
    exchanges(h, "chat", 7);
    let tail = history_page(h, "chat", &json!({"history_limit":20})).unwrap();
    let page = history_page(
        h,
        "chat",
        &json!({"history_before":tail["history_before"],"history_limit":100,"history_bytes":2048}),
    )
    .unwrap();
    assert_eq!(
        texts(&page),
        ["large ask", &"x".repeat(4096), "look", "screenshot"]
    );
    let rest = history_page(
        h,
        "chat",
        &json!({"history_before":page["history_before"],"history_bytes":2048}),
    )
    .unwrap();
    assert_eq!(texts(&rest), ["ask 1", "call 1", "result 1"]);
    assert!(rest["history_before"].is_null());
}

#[test]
fn a_page_at_the_most_rows_still_reaches_back_to_its_exchange() {
    let home = common::TestHome::new();
    let h = home.path();
    exchanges(h, "chat", 1);
    append(h, "chat", json!({"role":"user","text":"long ask"})).unwrap();
    for n in 0..2004 {
        append(h, "chat", json!({"role":"tool","text":format!("step {n}")})).unwrap();
    }
    // 2000 rows end inside the long exchange; the page grows back to its user row.
    let page = history_page(h, "chat", &json!({"history_limit":2000})).unwrap();
    let rows = texts(&page);
    assert_eq!(rows.len(), 2005);
    assert_eq!(rows[0], "long ask");
    assert!(page["history_before"].is_string());
}

#[test]
fn history_limit_appends_after_a_cursor_unless_too_much_came_since() {
    let home = common::TestHome::new();
    let h = home.path();
    exchanges(h, "chat", 30);
    let tail = history_page(h, "chat", &json!({"history_limit":20})).unwrap();
    let cursor = tail["history_cursor"].as_str().unwrap().to_owned();
    // The same cursor the whole read gives: either kind of read can follow.
    assert_eq!(cursor, history_since(h, "chat", None).unwrap().1);
    exchanges(h, "chat", 1);
    let next = history_page(
        h,
        "chat",
        &json!({"history_limit":20,"history_cursor":cursor}),
    )
    .unwrap();
    assert_eq!(next["history_delta"], true);
    assert_eq!(texts(&next), ["ask 1", "call 1", "result 1"]);
    assert!(next.get("history_before").is_none());
    // More than the limit since: the newest rows again, to replace what is held.
    exchanges(h, "chat", 10);
    let late = history_page(
        h,
        "chat",
        &json!({"history_limit":20,"history_cursor":cursor}),
    )
    .unwrap();
    assert_eq!(late["history_delta"], false);
    assert_eq!(texts(&late).last().unwrap(), "result 10");
    assert!(late["history_before"].is_string());
    // Without a limit nothing changes: the whole history, or what came since.
    let whole = history_page(h, "chat", &json!({})).unwrap();
    assert_eq!(texts(&whole).len(), 123);
    assert!(whole.get("history_before").is_none());
}

#[test]
fn history_before_refuses_a_chat_that_changed_and_strips_images() {
    let home = common::TestHome::new();
    let h = home.path();
    exchanges(h, "chat", 30);
    append(h, "chat", json!({"role":"user","text":"look","content":[{"type":"image","data":"AAAA","mimeType":"image/png"}]})).unwrap();
    let tail = history_page(h, "chat", &json!({"history_limit":20})).unwrap();
    let last = tail["messages"].as_array().unwrap().last().unwrap().clone();
    assert!(last["content"][0].get("data").is_none());
    let before = tail["history_before"].as_str().unwrap().to_owned();
    open(h)
        .unwrap()
        .execute(
            "DELETE FROM native_messages WHERE session_id='chat' AND seq=2",
            [],
        )
        .unwrap();
    let error = history_page(h, "chat", &json!({"history_before":before})).unwrap_err();
    assert_eq!(error.code, 4247);
    for bad in ["", "b1:other:0:5", "v1:chat:0:5"] {
        let error = history_page(h, "chat", &json!({"history_before":bad})).unwrap_err();
        assert_eq!(error.code, 4247, "{bad}");
    }
}
