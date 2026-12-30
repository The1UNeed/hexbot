use super::*;
use triggers::Found;

fn schedule(text: &str) -> Value {
    parse_schedule(text, 0.0).unwrap()
}

#[test]
fn triggers_are_told_from_times() {
    assert_eq!(schedule("Webhook")["kind"], "webhook");
    let mail = schedule("on mail from:ana invoice");
    assert_eq!(
        (&mail["kind"], &mail["source"], &mail["filter"]),
        (&json!("event"), &json!("mail"), &json!("from:ana invoice"))
    );
    // What was typed is what the job shows, and what an edit sends back.
    assert_eq!(schedule(mail["display"].as_str().unwrap()), mail);
    assert_eq!(schedule("on calendar 1h standup")["minutes"], 60);
    assert_eq!(schedule("on calendar standup")["minutes"], 15);
    assert_eq!(schedule("on calendar standup")["filter"], "standup");
    assert_eq!(schedule("on calendar day off")["filter"], "day off");
    let github = schedule("on github The1UNeed/Hexbot pulls login");
    assert_eq!(
        (&github["repo"], &github["only"], &github["filter"]),
        (&json!("The1UNeed/Hexbot"), &json!("pulls"), &json!("login"))
    );
    let all = schedule("on github a/b all issues");
    assert_eq!(
        (&all["only"], &all["filter"]),
        (&Value::Null, &json!("issues"))
    );
    for bad in [
        "on github",
        "on github hexbot",
        "on github a/../b",
        "on github a/b?x=1",
        "on calendar 3d",
        "on calendar 0m",
        "on tuesday",
    ] {
        assert!(parse_schedule(bad, 0.0).is_err(), "{bad}");
    }
    assert_eq!(schedule("every monday 9am")["kind"], "cron");
    assert_eq!(next_run(&mail, 0.0).unwrap(), None);
}

fn found(key: &str, at: f64) -> Found {
    Found {
        key: key.into(),
        at,
        number: None,
        data: json!({"key":key}),
    }
}
fn keys(items: Vec<Found>) -> Vec<String> {
    items.into_iter().map(|f| f.key).collect()
}

#[test]
fn only_what_is_new_starts_a_job_and_only_once() {
    let mut state = json!({"since":100.0});
    assert_eq!(
        keys(fresh(
            &mut state,
            vec![found("b", 120.0), found("a", 110.0), found("old", 90.0)],
            false
        )),
        ["a", "b"]
    );
    // An old message that moves up once a newer one is deleted stays old.
    assert!(
        fresh(
            &mut state,
            vec![found("a", 110.0), found("older", 80.0)],
            false
        )
        .is_empty()
    );
    assert_eq!(
        keys(fresh(
            &mut state,
            vec![found("c", 130.0), found("b", 120.0)],
            false
        )),
        ["c"]
    );
    // An event written down long ago starts now.
    assert_eq!(
        keys(fresh(&mut state, vec![found("standup", 50.0)], true)),
        ["standup"]
    );
    // One that stays in the list is never new again, however many pass it.
    for n in 0..400 {
        let items = vec![found(&format!("n{n}"), 200.0), found("c", 130.0)];
        assert_eq!(fresh(&mut state, items, false).len(), 1);
    }
    assert_eq!(state["seen"].as_array().unwrap().len(), SEEN);

    // A mailbox's own numbers decide, whatever the sender's clock says.
    let numbered = |key: &str, at: f64, n: u32| Found {
        number: Some(("inbox".into(), n)),
        ..found(key, at)
    };
    let mut state = json!({"since":100.0});
    assert_eq!(
        keys(fresh(
            &mut state,
            vec![numbered("m6", 150.0, 6), numbered("m5", 20.0, 5)],
            false
        )),
        ["m6"]
    );
    assert_eq!(
        keys(fresh(
            &mut state,
            vec![
                numbered("m7", 1.0, 7),
                numbered("m6", 150.0, 6),
                numbered("m4", 999.0, 4)
            ],
            false
        )),
        ["m7"]
    );
}

fn setup() -> (
    common::TestHome,
    Arc<Dreaming>,
    tokio::sync::broadcast::Receiver<crate::events::Event>,
) {
    let home = common::TestHome::new();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch("INSERT OR IGNORE INTO users(id,display_name,role,created_at) VALUES('local','You','admin',0); INSERT INTO bots(name,owner_id) VALUES('owl','local'),('fox','local'); UPDATE bots SET dream_enabled=0;").unwrap();
    fs::create_dir_all(home.path().join("profiles/owl")).unwrap();
    fs::create_dir_all(home.path().join("profiles/fox")).unwrap();
    fs::write(
        home.path().join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: test-model\n",
    )
    .unwrap();
    // Answers every prompt and writes it down.
    let pi = home.path().join("pi.cjs");
    fs::write(&pi, format!(r##"#!/usr/bin/env node
const fs=require('node:fs');const rl=require('node:readline').createInterface({{input:process.stdin}});const emit=v=>process.stdout.write(JSON.stringify(v)+'\n');
rl.on('line',l=>{{const c=JSON.parse(l);emit({{type:'response',id:c.id,command:c.type,success:true,data:{{}}}});if(c.type==='prompt'){{fs.appendFileSync({},JSON.stringify(c.message)+'\n');emit({{type:'agent_start'}});emit({{type:'message_end',message:{{role:'user',content:c.message}}}});emit({{type:'message_end',message:{{role:'assistant',content:[{{type:'text',text:fs.existsSync({})?'Nothing new.\n[SILENT]':'Done'}}],usage:{{input:1,output:2,cost:{{total:0}}}},stopReason:'stop'}}}});emit({{type:'agent_end'}});emit({{type:'agent_settled'}});}}if(c.type==='abort')emit({{type:'agent_settled'}});}});
"##, json!(home.path().join("prompts.log")), json!(home.path().join("quiet")))).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&pi, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let events = EventHub::new();
    let receiver = events.subscribe();
    let runtime = Runtime::new(home.path().into(), events.clone(), pi).unwrap();
    let dreaming = Dreaming::new(home.path().into(), runtime, events);
    (home, dreaming, receiver)
}
async fn finished(receiver: &mut tokio::sync::broadcast::Receiver<crate::events::Event>) -> Value {
    tokio::time::timeout(Duration::from_secs(20), async {
        loop {
            let event = receiver.recv().await.unwrap();
            let params = &event.frame["params"];
            if params["type"] == "hexbot.scheduled.changed"
                && params["payload"]["job"]["last_status"].is_string()
            {
                return params["payload"]["job"].clone();
            }
        }
    })
    .await
    .unwrap()
}
fn prompts(home: &Path) -> Vec<String> {
    fs::read_to_string(home.join("prompts.log"))
        .unwrap_or_default()
        .lines()
        .map(|l| serde_json::from_str(l).unwrap())
        .collect()
}
/// As if the job's last run ended long ago.
fn rest(home: &Path) {
    runtime_store::open(home).unwrap().execute("UPDATE native_jobs SET job_json=json_set(job_json,'$.last_run_at','2020-01-01T00:00:00+00:00')", []).unwrap();
}
fn waiting(home: &Path) -> i64 {
    runtime_store::open(home)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM native_job_events", [], |r| r.get(0))
        .unwrap()
}

#[tokio::test]
async fn a_call_to_its_address_starts_a_job_with_what_was_sent() {
    let (home, dreaming, mut receiver) = setup();
    let h = home.path();
    let made = dreaming.tool_call("local", "owl", &json!({"action":"create","name":"Deploys","prompt":"Say what was deployed","schedule":"webhook"})).await.unwrap();
    let id = made["job"]["id"].as_str().unwrap().to_owned();
    assert!(made["job"]["next_run_at"].is_null());
    let address = |p: Value| {
        let dreaming = dreaming.clone();
        async move {
            dreaming
                .call("local", "hexbot.jobs.hook", &p)
                .await
                .unwrap()
        }
    };
    let path = address(json!({"bot":"owl","job_id":id})).await.unwrap()["path"]
        .as_str()
        .unwrap()
        .to_owned();
    let token = path.strip_prefix("/api/hooks/").unwrap().to_owned();
    assert_eq!(token.len(), 64);
    // Neither the bot that made the job nor its list ever has the address.
    let listed = dreaming
        .tool_call("local", "owl", &json!({"action":"list"}))
        .await
        .unwrap();
    assert!(!made.to_string().contains(&token) && !listed.to_string().contains(&token));

    assert_eq!(dreaming.hook("0123", "x").unwrap(), Hook::Unknown);
    assert_eq!(
        dreaming.hook(&token, "{\"version\":\"1.2\"}").unwrap(),
        Hook::Taken
    );
    let job = finished(&mut receiver).await;
    assert_eq!(
        (&job["last_status"], &job["state"], &job["next_run_at"]),
        (&json!("success"), &json!("scheduled"), &Value::Null)
    );
    let prompt = prompts(h).remove(0);
    assert!(
        prompt.contains(INTRO)
            && prompt.contains("\n\n--- 1 ---\n{\"version\":\"1.2\"}\n\n--- end "),
        "{prompt}"
    );
    assert!(!prompt.contains("For this run only"));
    assert_eq!(waiting(h), 0);

    // Right after a run calls wait, and the next run takes them together.
    assert_eq!(dreaming.hook(&token, "second").unwrap(), Hook::Taken);
    assert_eq!(dreaming.hook(&token, "third").unwrap(), Hook::Taken);
    assert_eq!((waiting(h), prompts(h).len()), (2, 1));
    rest(h);
    dreaming.tick_at(common::now()).await.unwrap();
    finished(&mut receiver).await;
    let both = prompts(h).remove(1);
    assert!(
        both.contains("--- 1 ---\nsecond") && both.contains("--- 2 ---\nthird"),
        "{both}"
    );

    // A full queue refuses, a paused job too; what was accepted stays.
    for _ in 0..WAITING {
        assert_eq!(dreaming.hook(&token, "again").unwrap(), Hook::Taken);
    }
    assert_eq!(dreaming.hook(&token, "again").unwrap(), Hook::Full);
    dreaming
        .tool_call("local", "owl", &json!({"action":"pause","job_id":id}))
        .await
        .unwrap();
    assert_eq!(dreaming.hook(&token, "again").unwrap(), Hook::Paused);
    dreaming
        .tool_call("local", "owl", &json!({"action":"resume","job_id":id}))
        .await
        .unwrap();
    assert_eq!(waiting(h), WAITING as i64);
    // Another name keeps the address; renewing ends the old one.
    dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"update","job_id":id,"name":"Releases"}),
        )
        .await
        .unwrap();
    assert_eq!(
        address(json!({"bot":"owl","job_id":id})).await.unwrap()["path"],
        path.as_str()
    );
    let renewed = address(json!({"bot":"owl","job_id":id,"renew":true}))
        .await
        .unwrap()["path"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_ne!(renewed, path);
    assert_eq!(dreaming.hook(&token, "x").unwrap(), Hook::Unknown);
    assert!(address(json!({"bot":"fox","job_id":id})).await.is_err());
    // Gone with the job, and with another trigger.
    dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"update","job_id":id,"schedule":"every hour"}),
        )
        .await
        .unwrap();
    assert_eq!(
        dreaming
            .hook(renewed.rsplit('/').next().unwrap(), "x")
            .unwrap(),
        Hook::Unknown
    );
    assert!(address(json!({"bot":"owl","job_id":id})).await.is_err());
    dreaming
        .tool_call("local", "owl", &json!({"action":"remove","job_id":id}))
        .await
        .unwrap();
    let left: i64 = runtime_store::open(h).unwrap().query_row("SELECT (SELECT COUNT(*) FROM native_job_hooks)+(SELECT COUNT(*) FROM native_job_watches)+(SELECT COUNT(*) FROM native_job_events)", [], |r| r.get(0)).unwrap();
    assert_eq!(left, 0);
}

#[tokio::test]
async fn an_event_job_runs_only_when_something_new_is_found() {
    let (home, dreaming, mut receiver) = setup();
    let h = home.path();
    // No connector to watch: refused when it is made, in words for the user.
    for (what, name) in [
        ("on mail", "mail"),
        ("on calendar", "calendar"),
        ("on github a/b", "GitHub"),
    ] {
        let error = dreaming
            .tool_call(
                "local",
                "owl",
                &json!({"action":"create","prompt":"Read","schedule":what}),
            )
            .await
            .unwrap_err();
        assert!(
            error.message.contains(name) && error.message.contains("Settings, Plugins"),
            "{}",
            error.message
        );
    }
    let job = json!({"id":"watch","name":"New issues","prompt":"Sort it","enabled":true,"state":"scheduled","schedule":schedule("on github a/b"),"repeat":{"times":null,"completed":0}});
    arm(h, "local", "owl", &job, Value::Null).unwrap();
    let now = common::now();
    let issue = |n: i64, at: f64| Found {
        data: json!({"number":n,"title":"Broken"}),
        ..found(&format!("a/b#{n}"), at)
    };

    // What a look finds that began before the job was saved is not for it.
    dreaming
        .record(
            "local",
            "owl",
            &job,
            now - 60.0,
            Ok((vec![issue(9, now + 1.0)], None)),
        )
        .unwrap();
    assert_eq!((waiting(h), prompts(h).len()), (0, 0));

    // Nothing new: no run, and the job does not say it ran.
    dreaming
        .record(
            "local",
            "owl",
            &job,
            now,
            Ok((vec![issue(1, now - 900.0)], None)),
        )
        .unwrap();
    let quiet = dreaming.job("local", "owl", "watch").unwrap();
    assert!(quiet["last_run_at"].is_null() && quiet["repeat"]["completed"] == 0);
    // A look that fails is shown on the job and says nothing in the chat.
    dreaming
        .record(
            "local",
            "owl",
            &job,
            now,
            Err(Error::new(5240, "GitHub answered with an error (502).")),
        )
        .unwrap();
    let listed = dreaming
        .tool_call("local", "owl", &json!({"action":"list"}))
        .await
        .unwrap();
    assert_eq!(
        listed["jobs"][0]["trigger_error"],
        "GitHub answered with an error (502)."
    );

    dreaming
        .record(
            "local",
            "owl",
            &job,
            now,
            Ok((vec![issue(2, now + 5.0), issue(1, now - 900.0)], None)),
        )
        .unwrap();
    assert_eq!(finished(&mut receiver).await["last_status"], "success");
    assert!(prompts(h)[0].contains("\"number\":2") && !prompts(h)[0].contains("\"number\":1,"));
    let listed = dreaming
        .tool_call("local", "owl", &json!({"action":"list"}))
        .await
        .unwrap();
    assert!(listed["jobs"][0]["trigger_error"].is_null());
    // Seen again, it starts nothing.
    rest(h);
    dreaming
        .record(
            "local",
            "owl",
            &job,
            now,
            Ok((vec![issue(2, now + 5.0)], None)),
        )
        .unwrap();
    assert_eq!((waiting(h), prompts(h).len()), (0, 1));
    // What a look found after the job was paused is dropped.
    dreaming
        .tool_call("local", "owl", &json!({"action":"pause","job_id":"watch"}))
        .await
        .unwrap();
    dreaming
        .record(
            "local",
            "owl",
            &job,
            now,
            Ok((vec![issue(3, now + 9.0)], None)),
        )
        .unwrap();
    assert_eq!(waiting(h), 0);
}

#[tokio::test]
async fn a_watched_page_wakes_the_bot_only_once_it_changes() {
    let (home, dreaming, mut receiver) = setup();
    let h = home.path();
    fs::write(
        h.join("config.yaml"),
        "browser:\n  allow_private_urls: true\n",
    )
    .unwrap();
    // Pages: one that stays until it is changed, one that never does, one drawn by scripts.
    let shown = Arc::new(Mutex::new(json!({"results":[{"id":1,"title":"Plan"}]})));
    let (page, count) = (shown.clone(), Arc::new(Mutex::new(0)));
    let router = axum::Router::new()
        .route(
            "/pages",
            axum::routing::get(move || {
                let body = page.lock().unwrap().to_string();
                async move { body }
            }),
        )
        .route(
            "/blank",
            axum::routing::get(|| async { "<html><script>draw()</script></html>" }),
        )
        .route(
            "/clock",
            axum::routing::get(move || {
                *count.lock().unwrap() += 1;
                let body = format!("Visit {}", count.lock().unwrap());
                async move { body }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let server = tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    let create = |path: &str| json!({"action":"create","name":"Launch","prompt":"Summarise the page","notify":true,"repeat":1,"schedule":"on change","watch":{"what":"a page is added","url":format!("http://{address}/{path}"),"extra":1}});
    for (path, why) in [
        ("clock", "different every time"),
        ("nowhere", "404"),
        ("blank", "empty"),
    ] {
        let error = dreaming
            .tool_call("local", "owl", &create(path))
            .await
            .unwrap_err();
        assert!(error.message.contains(why), "{}", error.message);
    }
    let made = dreaming
        .tool_call("local", "owl", &create("pages"))
        .await
        .unwrap();
    let job = &made["job"];
    assert!(job["next_run_at"].is_null() && job["schedule"]["watch"]["extra"].is_null());
    assert!(made["watching_now"].as_str().unwrap().contains("Plan"));
    let id = job["id"].as_str().unwrap();
    let look = |now: f64| {
        let (dreaming, job) = (dreaming.clone(), job.clone());
        async move { dreaming.look("local", "owl", &job, now).await.unwrap() }
    };

    // Nothing changed: the bot is not asked.
    look(common::now()).await;
    assert_eq!((waiting(h), prompts(h).len()), (0, 0));

    // A change that is not the one: a run, but no report, and it doesn't count.
    fs::write(h.join("quiet"), "").unwrap();
    *shown.lock().unwrap() = json!({"results":[{"id":1,"title":"Plan B"}]});
    look(common::now()).await;
    let quiet = finished(&mut receiver).await;
    assert_eq!(
        (&quiet["last_status"], &quiet["state"]),
        (&json!("skipped"), &json!("scheduled"))
    );
    assert!(job_report(&quiet).is_none() && quiet["repeat"]["completed"] == 0);
    assert!(prompts(h)[0].contains("This job is for: a page is added."));
    assert_eq!(quiet["quiet_runs"], 1);
    // Each one in a row rests longer, so a noisy page costs less and less.
    let conn = runtime_store::open(h).unwrap();
    let ran = |ago: f64, quiet: i64| {
        let at = now_iso(common::now() - ago);
        conn.execute("UPDATE native_jobs SET job_json=json_set(job_json,'$.last_run_at',?1,'$.quiet_runs',?2)", params![at, quiet]).unwrap();
        dreaming.job("local", "owl", id).unwrap()
    };
    queue(&conn, id, "later").unwrap();
    assert!(
        !dreaming
            .start_waiting("local", "owl", ran(1100.0, 3)["id"].as_str().unwrap())
            .unwrap()
    );
    assert!(
        !dreaming
            .start_waiting("local", "owl", ran(3500.0, 40)["id"].as_str().unwrap())
            .unwrap()
    );
    conn.execute("DELETE FROM native_job_events", []).unwrap();

    // The one it waits for: told what is new, and not what was there. While
    // the job rests, changes wait as one, however many there are.
    fs::remove_file(h.join("quiet")).unwrap();
    for n in 0..3 {
        *shown.lock().unwrap() =
            json!({"results":[{"id":9,"title":format!("Ad {n}")},{"id":1,"title":"Plan B"}]});
        look(common::now()).await;
        assert_eq!(waiting(h), 1);
    }
    rest(h);
    *shown.lock().unwrap() =
        json!({"results":[{"id":2,"title":"Launch"},{"id":1,"title":"Plan B"}]});
    look(common::now()).await;
    let done = finished(&mut receiver).await;
    assert_eq!(
        (&done["last_output"], &done["state"]),
        (&json!("Done"), &json!("completed"))
    );
    let prompt = prompts(h).remove(1);
    assert!(
        prompt.contains(INTRO)
            && prompt.contains("\"title\":\"Launch\"")
            && !prompt.contains("Plan B")
            && !prompt.contains("Ad "),
        "{prompt}"
    );
    assert!(dreaming.job("local", "owl", id).is_ok());
    server.abort();
}

#[test]
fn a_change_is_told_new_first_and_one_long_thing_hides_nothing() {
    let text = told(&json!({"gone":["Old"],"new_or_changed":["x".repeat(9_000), {"id":2}]}));
    assert!(text.starts_with("New or changed:\n- xxx"), "{text}");
    assert!(text.contains("… (cut)\n- {\"id\":2}\nGone:\n- Old"));
    let many: Vec<_> = (0..90).map(|n| format!("{n}{}", "y".repeat(400))).collect();
    let text = told(&json!({"new_or_changed":many}));
    assert!(text.len() < CHANGE_CAP + 100 && text.contains("more not shown)"));
}

#[tokio::test]
async fn a_failed_run_gets_what_it_was_given_once_more() {
    let (home, dreaming, mut receiver) = setup();
    let h = home.path();
    let made = dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"create","prompt":"Read","schedule":"webhook","repeat":2,"notify":true,"skills":["gone"]}),
        )
        .await
        .unwrap();
    let id = made["job"]["id"].as_str().unwrap();
    let conn = runtime_store::open(h).unwrap();
    queue(&conn, id, "order 7").unwrap();
    dreaming.tick_at(common::now()).await.unwrap();
    let failed = finished(&mut receiver).await;
    // It will be tried again, so it neither counts nor bothers the user yet.
    let told = || {
        let chat = crate::catalog::chat_section(h, "local", "owl").unwrap();
        runtime_store::history(h, chat["id"].as_str().unwrap())
            .unwrap()
            .len()
    };
    assert_eq!(
        (
            &failed["last_status"],
            &failed["repeat"]["completed"],
            told()
        ),
        (&json!("error"), &json!(0), 0)
    );
    assert_eq!(waiting(h), 1);
    // Not at once: what broke the run needs a moment.
    dreaming.tick_at(common::now()).await.unwrap();
    assert_eq!(waiting(h), 1);
    // What came meanwhile has both its tries, and one that ran twice does not.
    queue(&conn, id, "order 8").unwrap();
    rest(h);
    dreaming.tick_at(common::now()).await.unwrap();
    // One was dropped for good: that is said, whatever still waits.
    assert_eq!(finished(&mut receiver).await["repeat"]["completed"], 1);
    assert_eq!(told(), 1);
    let left = || -> Vec<(String, i64)> {
        conn.prepare("SELECT text,tries FROM native_job_events WHERE running=0")
            .unwrap()
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap()
            .collect::<rusqlite::Result<_>>()
            .unwrap()
    };
    assert_eq!(left(), [("order 8".to_owned(), 1)]);
    // The run finds its skill again, and hears that this is the second time.
    fs::remove_file(h.join("prompts.log")).ok();
    dreaming
        .tool_call(
            "local",
            "owl",
            &json!({"action":"update","job_id":id,"skills":[]}),
        )
        .await
        .unwrap();
    rest(h);
    dreaming.tick_at(common::now()).await.unwrap();
    let done = finished(&mut receiver).await;
    assert_eq!(
        (&done["last_status"], &done["state"]),
        (&json!("success"), &json!("completed"))
    );
    assert!(prompts(h)[0].contains(&format!("--- 1 ---\n{RETRIED}order 8")));
    assert_eq!(waiting(h), 0);
}

#[test]
fn what_a_run_was_given_outlives_the_daemon() {
    let (home, _dreaming, _) = setup();
    let h = home.path();
    let conn = runtime_store::open(h).unwrap();
    let given = |tries: i64| {
        conn.execute("DELETE FROM native_job_events", []).unwrap();
        queue(&conn, "j", "order 7").unwrap();
        conn.execute("UPDATE native_job_events SET running=1,tries=?", [tries])
            .unwrap();
    };
    let tries = || -> Option<i64> {
        conn.query_row(
            "SELECT tries FROM native_job_events WHERE running=0",
            [],
            |r| r.get(0),
        )
        .optional()
        .unwrap()
    };
    // Stopped in good order it always runs again; a crash allows one more, so
    // a run that brings the daemon down cannot do so forever.
    given(TRIES);
    assert!(put_back(h, "j").unwrap());
    assert_eq!(tries(), Some(TRIES));
    given(1);
    recover(h).unwrap();
    assert_eq!(tries(), Some(1));
    given(TRIES);
    recover(h).unwrap();
    assert_eq!(tries(), None);
    assert!(!put_back(h, "j").unwrap());
}

#[tokio::test]
async fn a_jobs_address_answers_over_http() {
    let home = common::TestHome::new();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let address = listener.local_addr().unwrap();
    let app = crate::server::App::new(home.path().into(), address, "unused".into(), None).unwrap();
    app.call("local", "hexbot.bots.create", &json!({"name":"owl"}))
        .await
        .unwrap();
    let job = app
        .call(
            "local",
            "hexbot.jobs.create",
            &json!({"bot":"owl","prompt":"Read","schedule":"webhook"}),
        )
        .await
        .unwrap();
    let id = &job["job"]["id"];
    let hook = app
        .call(
            "local",
            "hexbot.jobs.hook",
            &json!({"bot":"owl","job_id":id}),
        )
        .await
        .unwrap();
    assert_eq!(hook["local_only"], true);
    // With Hex Connect, services on the internet have an address too.
    let connect = home.path().join("connect.json");
    common::atomic_write(&connect, br#"{"daemon_id":"d","owner_id":"a","issuer":"i","keys":[{}],"tunnel_hostname":"owl.hexbot.app"}"#).unwrap();
    let outside = app
        .call(
            "local",
            "hexbot.jobs.hook",
            &json!({"bot":"owl","job_id":id}),
        )
        .await
        .unwrap();
    fs::remove_file(&connect).unwrap();
    assert_eq!(outside["local_only"], false);
    assert!(
        outside["urls"][1]
            .as_str()
            .unwrap()
            .starts_with("https://owl.hexbot.app/api/hooks/")
    );
    let url = hook["urls"][0].as_str().unwrap().to_owned();
    assert_eq!(
        url,
        format!("http://{address}{}", hook["path"].as_str().unwrap())
    );
    app.call(
        "local",
        "hexbot.jobs.pause",
        &json!({"bot":"owl","job_id":id}),
    )
    .await
    .unwrap();
    let server = tokio::spawn({
        let router = crate::server::router(app.clone());
        async move { axum::serve(listener, router).await.unwrap() }
    });
    let client = crate::http::client(10, 0).unwrap();
    let send = |url: String, body: String| {
        let client = client.clone();
        async move {
            client
                .post(url)
                .body(body)
                .send()
                .await
                .unwrap()
                .status()
                .as_u16()
        }
    };
    assert_eq!(send(url.clone(), "{}".into()).await, 409);
    assert_eq!(send(format!("{url}0"), "{}".into()).await, 404);
    assert_eq!(send(url.clone(), "x".repeat(70_000)).await, 413);
    // Opening it in a browser starts nothing.
    assert_eq!(
        client.get(&url).send().await.unwrap().status().as_u16(),
        405
    );
    app.call(
        "local",
        "hexbot.jobs.resume",
        &json!({"bot":"owl","job_id":id}),
    )
    .await
    .unwrap();
    assert_eq!(send(format!("{url}?env=live"), "{}".into()).await, 202);
    server.abort();
    app.shutdown().await;
}
