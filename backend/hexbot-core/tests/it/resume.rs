//! Work the daemon cut off when it stopped, as it does to update, carries on
//! at its next start (resume.rs): a bot's reply in its chat, a scheduled job,
//! a dream and a heartbeat. Each test stops a daemon mid-run and starts a
//! second one on the same home.
use crate::support;
use hexbot_core::{db, events::Event, resume, runtime_store, server::App};
use serde_json::{Value, json};
use std::{fs, path::Path, sync::Arc, time::Duration};
use tokio::sync::broadcast::Receiver;

/// Each run starts a Pi process; parallel test runs can make that slow.
const WAIT: Duration = Duration::from_secs(60);

/// Logs every prompt to PROMPTS, one line each. While HANG exists a prompt
/// never finishes, like a reply the daemon stops partway; otherwise it
/// answers `Carried on` to the note that carries a reply on and `Done` to
/// anything else. While HANG exists, a prompt saying `compact first` only
/// starts summarising older messages, before Pi takes it, and a heartbeat whose checklist says
/// `send: TEXT` messages the user with TEXT and then hangs.
const FAKE_PI: &str = r#"#!/usr/bin/env node
const fs=require('node:fs');const rl=require('node:readline').createInterface({input:process.stdin});const emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
const finish=text=>{emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}});emit({type:'agent_end'});emit({type:'agent_settled'});};
const bridge=(name,args)=>emit({type:'extension_ui_request',id:'tool-1',method:'input',title:'__HEXBOT_TOOL__'+JSON.stringify({name,args})});
rl.on('line',l=>{const c=JSON.parse(l);
if(c.type==='extension_ui_response'){if(!fs.existsSync(HANG))finish('Posted');return;}
if(c.type==='prompt'&&fs.existsSync(HANG)&&c.message.includes('compact first')){fs.appendFileSync(PROMPTS,c.message+'\n');emit({type:'auto_compaction_start'});return;}
if(c.type==='follow_up'){emit({type:'response',id:c.id,command:c.type,success:true,data:{disposition:'queued'}});return;}
emit({type:'response',id:c.id,command:c.type,success:true,data:{}});
if(c.type==='prompt'){fs.appendFileSync(PROMPTS,c.message.replace(/\n/g,' ')+'\n');
emit({type:'agent_start'});emit({type:'message_end',message:{role:'user',content:c.message}});
const send=/send: ([^\n]*)/.exec(c.message);
if(send&&c.message.startsWith('# Heartbeat')){bridge('hexbot_notify',{message:send[1]});return;}
if(fs.existsSync(HANG))return;
finish(c.message.startsWith('Hexbot restarted')?'Carried on':c.message==='On Friday'?'Booked':'Done');}
if(c.type==='abort')emit({type:'agent_settled'});});
"#;

fn home() -> support::TestHome {
    let h = support::TestHome::new();
    db::migrate(h.path()).unwrap();
    // Past the dream time the scheduler also starts the day's dream, which
    // sends a prompt of its own. These tests start only the work they cut off.
    db::open(h.path())
        .unwrap()
        .execute(
            "INSERT INTO settings(key,value) VALUES('workspace_dir',?),('dream_enabled','false')",
            [json!(h.workspace()).to_string()],
        )
        .unwrap();
    let pi = h.path().join("fake-pi.cjs");
    fs::write(
        &pi,
        FAKE_PI
            .replace("PROMPTS", &json!(h.path().join("prompts.log")).to_string())
            .replace("HANG", &json!(h.path().join("hang")).to_string()),
    )
    .unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&pi, fs::Permissions::from_mode(0o755)).unwrap();
    }
    h
}

fn start(h: &support::TestHome) -> Arc<App> {
    App::new(
        h.path().into(),
        "127.0.0.1:0".parse().unwrap(),
        h.path().join("fake-pi.cjs"),
        None,
    )
    .unwrap()
}

/// Every prompt from now on stops partway until `release`.
fn hang(h: &support::TestHome) {
    fs::write(h.path().join("hang"), "").unwrap();
}

fn release(h: &support::TestHome) {
    fs::remove_file(h.path().join("hang")).unwrap();
}

/// The prompts sent, without the daemon's own requests for a bot description.
fn prompts(home: &Path) -> Vec<String> {
    fs::read_to_string(home.join("prompts.log"))
        .unwrap_or_default()
        .lines()
        .filter(|line| !line.starts_with('{'))
        .map(str::to_owned)
        .collect()
}

/// The payload of the next event of `kind` that `matches`.
async fn next(events: &mut Receiver<Event>, kind: &str, matches: impl Fn(&Value) -> bool) -> Value {
    tokio::time::timeout(WAIT, async {
        loop {
            let event = events.recv().await.unwrap();
            let params = &event.frame["params"];
            if params["type"] == kind && matches(params) {
                return params["payload"].clone();
            }
        }
    })
    .await
    .unwrap()
}

async fn bot(app: &Arc<App>) {
    app.call("local", "hexbot.bots.create", &json!({"name":"owl"}))
        .await
        .unwrap();
}

/// The bot's chat, opened: its stored and live ids.
async fn chat(app: &Arc<App>) -> (String, String) {
    let section = app
        .call("local", "hexbot.sections.create", &json!({"bot":"owl"}))
        .await
        .unwrap()["section"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let live = app
        .call("local", "hexbot.sections.open", &json!({"id":section}))
        .await
        .unwrap()["section"]["live_session_id"]
        .as_str()
        .unwrap()
        .to_owned();
    (section, live)
}

#[tokio::test]
async fn a_reply_cut_off_by_a_stop_carries_on_in_the_chat_at_the_next_start() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    let (section, live) = chat(&app).await;
    hang(&h);
    let mut events = app.events.subscribe();
    app.call(
        "local",
        "prompt.submit",
        &json!({"session_id":live,"text":"Write the report"}),
    )
    .await
    .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.shutdown().await;
    release(&h);

    let app = start(&h);
    let mut events = app.events.subscribe();
    app.runtime.resume_chats().unwrap();
    let done = next(&mut events, "message.complete", |p| {
        p["payload"]["section_id"] == section
    })
    .await;
    assert_eq!(done["text"], "Carried on");
    assert_eq!(done["chat"], true, "{done}");
    let sent = prompts(h.path());
    assert_eq!(sent.len(), 2, "{sent:?}");
    assert!(sent[1].starts_with("Hexbot restarted while you were working"));
    // The note stays out of sight; the reply is the bot's, in its chat.
    let rows = runtime_store::open(h.path())
        .unwrap()
        .prepare("SELECT message_json FROM native_messages WHERE session_id=? ORDER BY seq")
        .unwrap()
        .query_map([&section], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|row| serde_json::from_str::<Value>(&row.unwrap()).unwrap())
        .collect::<Vec<_>>();
    let note = rows
        .iter()
        .find(|row| {
            row["text"]
                .as_str()
                .is_some_and(|t| t.starts_with("Hexbot restarted"))
        })
        .expect("the note is stored");
    assert_eq!(note["display_kind"], "hidden");
    assert_eq!(rows.last().unwrap()["text"], "Carried on");
    // Carried on once.
    assert!(resume::take(h.path(), resume::CHAT).unwrap().is_empty());
    app.shutdown().await;
}

#[tokio::test]
async fn a_reply_the_user_stopped_and_an_idle_chat_do_not_carry_on() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    let (_, live) = chat(&app).await;
    hang(&h);
    let mut events = app.events.subscribe();
    app.call(
        "local",
        "prompt.submit",
        &json!({"session_id":live,"text":"Write the report"}),
    )
    .await
    .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.call("local", "session.interrupt", &json!({"session_id":live}))
        .await
        .unwrap();
    app.shutdown().await;
    assert!(resume::take(h.path(), resume::CHAT).unwrap().is_empty());
}

#[tokio::test]
async fn a_scheduled_job_cut_off_by_a_stop_runs_again_without_counting_the_cut_run() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    let job = app
        .dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"create","prompt":"Summarize the inbox","schedule":"every 2 hours"}),
        )
        .await
        .unwrap()["job"]
        .clone();
    let id = job["id"].as_str().unwrap();
    hang(&h);
    let mut events = app.events.subscribe();
    app.dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"run","job_id":id,"prompt":"Only unread mail"}),
        )
        .await
        .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.shutdown().await;
    let jobs = app
        .dreaming
        .tool_call("local", "owl", &json!({"action":"list"}))
        .await
        .unwrap();
    let cut = &jobs["jobs"][0];
    assert_eq!(cut["state"], "scheduled", "{cut}");
    assert!(cut["last_status"].is_null(), "{cut}");
    assert_eq!(cut["repeat"]["completed"].as_u64().unwrap_or(0), 0, "{cut}");
    release(&h);

    let app = start(&h);
    let mut events = app.events.subscribe();
    app.dreaming.start().await.unwrap();
    let done = next(&mut events, "hexbot.scheduled.changed", |p| {
        p["payload"]["job"]["last_status"] == "success"
    })
    .await;
    assert_eq!(done["job"]["repeat"]["completed"], 1, "{done}");
    let sent = prompts(h.path());
    assert_eq!(sent.len(), 2, "{sent:?}");
    // The run starts again with what was asked for it.
    assert!(
        sent[1].contains("For this run only: Only unread mail"),
        "{sent:?}"
    );
    app.shutdown().await;
}

#[tokio::test]
async fn a_job_paused_while_it_ran_does_not_run_again() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    let job = app
        .dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"create","prompt":"Summarize","schedule":"every 2 hours"}),
        )
        .await
        .unwrap()["job"]
        .clone();
    let id = job["id"].as_str().unwrap();
    hang(&h);
    let mut events = app.events.subscribe();
    app.dreaming
        .tool_call("local", "owl", &json!({"action":"run","job_id":id}))
        .await
        .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.dreaming
        .tool_call("local", "owl", &json!({"action":"pause","job_id":id}))
        .await
        .unwrap();
    app.shutdown().await;
    assert!(resume::take(h.path(), resume::JOB).unwrap().is_empty());
}

#[tokio::test]
async fn a_dream_cut_off_by_a_stop_dreams_again_and_keeps_the_memory_it_started_from() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    hang(&h);
    let mut events = app.events.subscribe();
    app.call("local", "hexbot.dreaming.run_now", &json!({"bot":"owl"}))
        .await
        .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.shutdown().await;
    release(&h);

    let app = start(&h);
    let mut events = app.events.subscribe();
    app.dreaming.start().await.unwrap();
    next(&mut events, "hexbot.dreaming.changed", |p| {
        p["payload"]["dream"]["status"] == "complete"
    })
    .await;
    let dreams = app
        .call("local", "hexbot.dreaming.list", &json!({"bot":"owl"}))
        .await
        .unwrap()["dreams"]
        .clone();
    let statuses = dreams
        .as_array()
        .unwrap()
        .iter()
        .map(|d| d["status"].as_str().unwrap().to_owned())
        .collect::<Vec<_>>();
    assert_eq!(statuses, ["complete", "failed"], "{dreams}");
    assert!(dreams[1]["memory_before"].is_string(), "{dreams}");
    app.shutdown().await;
}

#[tokio::test]
async fn a_heartbeat_cut_off_by_a_stop_runs_again_as_the_kind_it_was() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    app.call(
        "local",
        "hexbot.heartbeat.set",
        &json!({"bot":"owl","text":"- Check the inbox"}),
    )
    .await
    .unwrap();
    hang(&h);
    let mut events = app.events.subscribe();
    app.call("local", "hexbot.heartbeat.run_now", &json!({"bot":"owl"}))
        .await
        .unwrap();
    next(&mut events, "message.start", |_| true).await;
    app.shutdown().await;
    release(&h);

    let app = start(&h);
    let mut events = app.events.subscribe();
    app.dreaming.start().await.unwrap();
    tokio::time::timeout(WAIT, async {
        loop {
            let status = app
                .call("local", "hexbot.heartbeat.status", &json!({"bot":"owl"}))
                .await
                .unwrap();
            if status["running"] == false
                && db::open(h.path())
                    .unwrap()
                    .query_row("SELECT COUNT(*) FROM heartbeats", [], |r| {
                        r.get::<_, i64>(0)
                    })
                    .unwrap()
                    == 2
            {
                break;
            }
            while events.recv().await.unwrap().frame["params"]["type"] != "hexbot.heartbeat.changed"
            {
            }
        }
    })
    .await
    .unwrap();
    let runs = db::open(h.path())
        .unwrap()
        .prepare("SELECT kind,status FROM heartbeats ORDER BY started_at")
        .unwrap()
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .unwrap()
        .map(Result::unwrap)
        .collect::<Vec<_>>();
    assert_eq!(
        runs,
        [
            ("manual".to_owned(), "failed".to_owned()),
            ("manual".to_owned(), "complete".to_owned())
        ]
    );
    app.shutdown().await;
}

#[tokio::test]
async fn messages_accepted_while_summarising_survive_a_restart_in_order() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    let (section, live) = chat(&app).await;
    hang(&h);
    let mut events = app.events.subscribe();
    let messages = [
        "Please compact first, then plan the trip",
        "By train",
        "On Friday",
    ];
    app.call(
        "local",
        "prompt.submit",
        &json!({"session_id":live,"text":messages[0]}),
    )
    .await
    .unwrap();
    next(&mut events, "status.update", |p| {
        p["payload"]["text"] == "Summarising older messages"
    })
    .await;
    for text in &messages[1..] {
        let reply = app
            .call(
                "local",
                "prompt.submit",
                &json!({"session_id":live,"text":text,"interrupt":true}),
            )
            .await
            .unwrap();
        assert_eq!(reply["status"], "submitted");
    }
    let shown = || {
        runtime_store::history(h.path(), &section)
            .unwrap()
            .into_iter()
            .filter(|row| row["display_kind"] != "hidden")
            .map(|row| row["text"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    assert_eq!(shown(), messages);
    app.shutdown().await;

    // The first replay is still in preflight when the daemon stops again.
    // Even the inputs Pi hasn't received yet have to survive.
    let app = start(&h);
    let mut events = app.events.subscribe();
    app.runtime.resume_chats().unwrap();
    // The spawned opener hasn't run on this current-thread executor yet.
    // A shutdown here must still find the queue on disk.
    let saved = || {
        let db = runtime_store::open(h.path()).unwrap();
        db.query_row(
            "SELECT EXISTS(SELECT 1 FROM native_resumes WHERE target=? AND json_array_length(extra)=3)",
            [&section],
            |row| row.get::<_, bool>(0),
        ).unwrap()
    };
    assert!(saved());
    next(&mut events, "status.update", |p| {
        p["payload"]["text"] == "Summarising older messages"
    })
    .await;
    assert!(!saved());
    app.shutdown().await;
    release(&h);

    let app = start(&h);
    let mut events = app.events.subscribe();
    app.runtime.resume_chats().unwrap();
    // Multiple prompts can share one turn. Wait for the last reply.
    next(&mut events, "message.complete", |p| {
        p["payload"]["section_id"] == section && p["payload"]["text"] == "Booked"
    })
    .await;
    assert_eq!(&prompts(h.path())[2..], messages);
    assert_eq!(
        shown(),
        [
            messages[0],
            "Done",
            messages[1],
            "Done",
            messages[2],
            "Booked"
        ]
    );
    app.shutdown().await;
}

#[tokio::test]
async fn a_heartbeat_that_already_messaged_the_user_does_not_run_again() {
    let h = home();
    let app = start(&h);
    bot(&app).await;
    app.call(
        "local",
        "hexbot.heartbeat.set",
        &json!({"bot":"owl","text":"- send: The build is red"}),
    )
    .await
    .unwrap();
    hang(&h);
    let mut events = app.events.subscribe();
    app.call("local", "hexbot.heartbeat.run_now", &json!({"bot":"owl"}))
        .await
        .unwrap();
    next(&mut events, "hexbot.heartbeat.message", |_| true).await;
    app.shutdown().await;
    release(&h);

    let app = start(&h);
    app.dreaming.start().await.unwrap();
    // A heartbeat saves its run as it starts, before `start` returns.
    let runs: i64 = db::open(h.path())
        .unwrap()
        .query_row("SELECT COUNT(*) FROM heartbeats", [], |r| r.get(0))
        .unwrap();
    assert_eq!(runs, 1);
    assert!(
        resume::take(h.path(), resume::HEARTBEAT)
            .unwrap()
            .is_empty()
    );
    app.shutdown().await;
}
