use super::*;

#[tokio::test]
async fn a_bot_signs_in_with_a_password_it_never_sees() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    db::open(h)
        .unwrap()
        .execute_batch("INSERT INTO bots(name,owner_id) VALUES('fox','alice');")
        .unwrap();
    // On a daemon from before computers every bot has Computer use; any
    // program stands in for Cua here.
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: /bin/sh\n",
    )
    .unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == "hexbot_vault"));
    // With nothing saved, the bot is told to use the card, not the chat.
    let empty = runtime
        .tool(&s, "hexbot_vault", &json!({"action":"list"}))
        .await
        .unwrap();
    assert!(empty["note"].as_str().unwrap().contains("call ask"));
    let secret = "hunter2-correct-horse";
    let mut events = hub.subscribe();
    let asked = {
        let runtime = runtime.clone();
        let s = s.clone();
        tokio::spawn(async move {
            runtime
                .tool(
                    &s,
                    "hexbot_vault",
                    &json!({"action":"ask","title":"Schoology","url":"https://app.schoology.com/login"}),
                )
                .await
        })
    };
    let card = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["type"] == "approval.request" {
                break event.frame["params"]["payload"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(card["command"], "Sign in to Schoology");
    assert_eq!(card["form"]["site"], "app.schoology.com");
    assert_eq!(card["form"]["update"], false);
    let respond = |extra: Value| {
        let mut p = json!({"session_id":id,"request_id":card["request_id"],"choice":"once"});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let runtime = runtime.clone();
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };
    // An app that can't show the form can't approve it empty.
    assert_eq!(respond(json!({})).await.unwrap_err().code, 4202);
    respond(json!({"username":"alex","password":secret}))
        .await
        .unwrap();
    let saved = asked.await.unwrap().unwrap();
    assert_eq!(saved["username"], "alex");
    assert!(!saved.to_string().contains(secret));
    let login = saved["id"].as_str().unwrap().to_owned();
    assert_eq!(
        crate::vault::secret(h, "alice", &login, "password").unwrap(),
        secret
    );
    let listed = runtime
        .tool(&s, "hexbot_vault", &json!({"action":"list"}))
        .await
        .unwrap();
    assert_eq!(listed["items"][0]["site"], "app.schoology.com");
    assert!(listed["items"][0].get("bots").is_none());
    // The daemon's browser is retired: a field ref from it is refused.
    let fill = json!({"action":"fill","id":login,"fields":[{"field":"username","ref":"e1"},{"field":"password","ref":"@e2"}]});
    let refused = runtime.tool(&s, "hexbot_vault", &fill).await.unwrap_err();
    assert_eq!(refused.code, 4202);
    assert!(
        refused.message.contains("coordinate"),
        "{}",
        refused.message
    );
    // No event carried it either.
    while let Ok(event) = events.try_recv() {
        assert!(!event.frame.to_string().contains(secret));
    }
    // A login given to other bots is not this bot's to use or manage.
    crate::vault::save(h, "alice", &json!({"id":login,"bots":["fox"]})).unwrap();
    assert!(
        runtime
            .tool(&s, "hexbot_vault", &json!({"action":"list"}))
            .await
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault", &fill)
            .await
            .unwrap_err()
            .code,
        4302
    );
    assert_eq!(
        runtime
            .tool(
                &s,
                "hexbot_vault",
                &json!({"action":"share","id":login,"bots":null})
            )
            .await
            .unwrap_err()
            .code,
        4210
    );
    runtime.shutdown().await;
}

#[tokio::test]
async fn filling_on_the_bots_computer_needs_it_in_the_conversations_computers() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: /bin/sh\n",
    )
    .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == "hexbot_vault"));
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Mail","url":"https://mail.example","username":"alex","password":"pw"}),
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    // The conversation started with this computer's desktop only; the bots'
    // computer granted since doesn't count until its next message.
    store::open(h)
        .unwrap()
        .execute(
            "UPDATE native_sessions SET options=json_set(options,'$.computers',json('[{\"id\":\"host\",\"terminal\":false,\"desktop\":true}]')) WHERE stored_id='first'",
            [],
        )
        .unwrap();
    // An identity is typed only where the user sees the page: never by ref.
    let me = crate::vault::save(
        h,
        "alice",
        &json!({"type":"identity","title":"Me","fields":{"passport":"LA123456"}}),
    )
    .unwrap()["id"]
        .clone();
    let refused = runtime
        .tool(
            &s,
            "hexbot_vault",
            &json!({"action":"fill","id":me,"fields":[{"field":"passport","ref":"e1"}]}),
        )
        .await
        .unwrap_err();
    assert!(
        refused.message.contains("coordinate"),
        "{}",
        refused.message
    );
    let err = runtime
        .tool(
            &s,
            "hexbot_vault",
            &json!({"action":"fill","id":login,"fields":[{"field":"password","coordinate":[10,10]}]}),
        )
        .await
        .unwrap_err();
    assert!(
        err.message.contains("can't use the bots' computer"),
        "{}",
        err.message
    );
}

#[tokio::test]
async fn a_bot_asks_for_an_api_key_and_a_command_gets_it_unseen() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    // A terminal alone is enough to use keys.
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [terminal]\n",
    )
    .unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == "hexbot_vault"));
    let secret = "sk-live-correct-horse-battery";
    let mut events = hub.subscribe();
    let asked = {
        let runtime = runtime.clone();
        let s = s.clone();
        tokio::spawn(async move {
            runtime
                .tool(
                    &s,
                    "hexbot_vault",
                    &json!({"action":"ask","type":"api_key","title":"OpenAI","url":"https://platform.openai.com"}),
                )
                .await
        })
    };
    let card = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["type"] == "approval.request" {
                break event.frame["params"]["payload"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(card["command"], "Add your OpenAI API key");
    assert_eq!(card["form"]["kind"], "vault_secret");
    assert_eq!(card["form"]["type"], "api_key");
    assert_eq!(card["form"]["variable"], "OPENAI_API_KEY");
    let respond = |extra: Value| {
        let mut p = json!({"session_id":id,"request_id":card["request_id"],"choice":"once"});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let runtime = runtime.clone();
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };
    assert_eq!(respond(json!({})).await.unwrap_err().code, 4202);
    // A key too short to be one keeps the card open for another try.
    assert_eq!(
        respond(json!({"secret": "abc"})).await.unwrap_err().code,
        4202
    );
    respond(json!({"secret": secret})).await.unwrap();
    let saved = asked.await.unwrap().unwrap();
    assert_eq!(saved["variable"], "OPENAI_API_KEY");
    assert!(!saved.to_string().contains(secret));
    let key = saved["id"].as_str().unwrap().to_owned();

    // The extension checks first, for the approval card, then leases.
    let checked = runtime
        .tool(&s, "hexbot_vault_lease", &json!({"ids":[key],"check":true}))
        .await
        .unwrap();
    assert_eq!(
        checked["titles"],
        json!(["OpenAI API key (as $OPENAI_API_KEY)"])
    );
    assert!(!checked.to_string().contains(secret));
    let revisions = checked["revisions"].clone();
    // Nothing is handed over without what the approval saw.
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault_lease", &json!({"ids":[key]}))
            .await
            .unwrap_err()
            .code,
        4302
    );
    let lease = runtime
        .tool(
            &s,
            "hexbot_vault_lease",
            &json!({"ids":[key],"revisions":revisions}),
        )
        .await
        .unwrap();
    assert_eq!(lease["env"]["OPENAI_API_KEY"], secret);
    assert_eq!(lease["blank"], json!([secret]));
    runtime
        .tool(&s, "hexbot_vault_release", &json!({"lease":lease["lease"]}))
        .await
        .unwrap();
    // A key replaced after the approval is not the one that was allowed.
    crate::vault::save(h, "alice", &json!({"id":key,"key":"sk-live-another-one"})).unwrap();
    let changed = runtime
        .tool(
            &s,
            "hexbot_vault_lease",
            &json!({"ids":[key],"revisions":revisions}),
        )
        .await
        .unwrap_err();
    assert!(
        changed.message.contains("changed after"),
        "{}",
        changed.message
    );
    // Only on this computer, only keys, only what is shared.
    assert_eq!(
        runtime
            .tool(
                &s,
                "hexbot_vault_lease",
                &json!({"ids":[key],"computer":"vm"})
            )
            .await
            .unwrap_err()
            .code,
        4302
    );
    let login = crate::vault::save(h, "alice", &json!({"url":"https://x.test","password":"pw"}))
        .unwrap()["id"]
        .clone();
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault_lease", &json!({"ids":[login]}))
            .await
            .unwrap_err()
            .code,
        4202
    );
    crate::vault::save(h, "alice", &json!({"id":key,"bots":[]})).unwrap();
    // Taken from every bot means the primary bot too: it manages the vault,
    // and uses only what it is given.
    db::open(h)
        .unwrap()
        .execute("UPDATE bots SET is_primary=1 WHERE name='owl'", [])
        .unwrap();
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault_lease", &json!({"ids":[key]}))
            .await
            .unwrap_err()
            .code,
        4302
    );
    assert_eq!(
        runtime
            .tool(
                &s,
                "hexbot_vault",
                &json!({"action":"fill","id":key,"fields":[{"field":"password","ref":"e1"}]})
            )
            .await
            .unwrap_err()
            .code,
        4302,
        "not shared, so not filled either"
    );
    while let Ok(event) = events.try_recv() {
        assert!(!event.frame.to_string().contains(secret));
    }
    runtime.shutdown().await;
}

#[tokio::test]
async fn a_command_signs_with_an_ssh_key_it_never_reads() {
    if std::process::Command::new("ssh-agent")
        .arg("-h")
        .stderr(std::process::Stdio::null())
        .status()
        .is_err()
    {
        eprintln!("skipped: no ssh-agent here");
        return;
    }
    let (home, runtime, _hub) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [terminal]\n",
    )
    .unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let made = runtime
        .tool(
            &s,
            "hexbot_vault",
            &json!({"action":"generate","title":"Deploy","host":"git@github.com"}),
        )
        .await
        .unwrap();
    let public = made["public_key"].as_str().unwrap().to_owned();
    assert!(public.starts_with("ssh-ed25519 "));
    assert!(!made.to_string().contains("PRIVATE KEY"));
    let lease_for = |s: Arc<Live>| {
        let runtime = runtime.clone();
        let item = made["id"].clone();
        async move {
            let checked = runtime
                .tool(
                    &s,
                    "hexbot_vault_lease",
                    &json!({"ids":[item],"check":true}),
                )
                .await
                .unwrap();
            assert_eq!(
                checked["titles"],
                json!(["Deploy SSH key (for git@github.com)"])
            );
            runtime
                .tool(
                    &s,
                    "hexbot_vault_lease",
                    &json!({"ids":[item],"revisions":checked["revisions"]}),
                )
                .await
                .unwrap()
        }
    };
    let lease = lease_for(s.clone()).await;
    let socket = lease["env"]["SSH_AUTH_SOCK"].as_str().unwrap().to_owned();
    assert!(!lease.to_string().contains("PRIVATE KEY"));
    let listed = std::process::Command::new("ssh-add")
        .arg("-L")
        .env("SSH_AUTH_SOCK", &socket)
        .output()
        .unwrap();
    let listed = String::from_utf8_lossy(&listed.stdout);
    let body = public.split_whitespace().nth(1).unwrap();
    assert!(listed.contains(body), "{listed}");
    let held = lease["lease"].as_str().unwrap().to_owned();
    assert!(super::vault_tool::lease_held(&held));
    runtime
        .tool(&s, "hexbot_vault_release", &json!({"lease":lease["lease"]}))
        .await
        .unwrap();
    assert!(!super::vault_tool::lease_held(&held));
    // The agent and its folder are gone with the lease.
    assert!(!std::path::Path::new(&socket).exists());
    // Stop cancels the extension's release, so the daemon ends it itself.
    let stopped = lease_for(s.clone()).await;
    let held = stopped["lease"].as_str().unwrap().to_owned();
    assert!(super::vault_tool::lease_held(&held));
    runtime
        .call_inner("alice", "session.interrupt", &json!({"session_id":id}))
        .await
        .unwrap();
    assert!(!super::vault_tool::lease_held(&held));
    runtime.shutdown().await;
}

#[tokio::test]
async fn a_scheduled_job_lists_the_vault_but_makes_no_keys() {
    let (home, runtime, _) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: /bin/sh\n",
    )
    .unwrap();
    let job = runtime
        .open_session_with_tools(
            "alice",
            "owl",
            "cron-job-1-run",
            None,
            Some(&json!({"job":"job-1"})),
            false,
        )
        .await
        .unwrap();
    assert!(job.tools.iter().any(|t| t["name"] == "hexbot_vault"));
    runtime
        .tool(&job, "hexbot_vault", &json!({"action":"list"}))
        .await
        .unwrap();
    let refused = runtime
        .tool(
            &job,
            "hexbot_vault",
            &json!({"action":"generate","title":"Nightly"}),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.code, 4302, "{}", refused.message);
    assert!(crate::vault::list(h, "alice", None).unwrap().is_empty());
}

/// Stands in for `cua`: a running computer that logs each action and holds
/// a click while `hold` exists.
const HOLDING_CUA: &str = r#"#!/usr/bin/env python3
import json,sys,pathlib,time
here=pathlib.Path(__file__).parent
args=sys.argv[1:]
if args[:2]==['runtime','doctor']:
    print(json.dumps({'backends':[{'backend':'container','ready':True}]})); sys.exit(0)
if args[:2]==['sb','info']:
    print(json.dumps({'name':args[2],'state':'running','status':'ready'})); sys.exit(0)
if args[:1]!=['mcp']: sys.exit(0)
for line in sys.stdin:
    r=json.loads(line)
    if 'id' not in r: continue
    result={'content':[{'type':'text','text':'{}'}]}
    if r['method']=='initialize': result={'protocolVersion':'2024-11-05','capabilities':{'tools':{}},'serverInfo':{'name':'cua','version':'1'}}
    elif r['method']=='tools/list': result={'tools':[]}
    elif r['method']=='tools/call':
        name=r['params']['name']
        with (here/'actions.log').open('a') as f: f.write(name+'\n')
        while name=='computer_click' and (here/'hold').exists(): time.sleep(0.02)
    print(json.dumps({'jsonrpc':'2.0','id':r['id'],'result':result}),flush=True)
"#;

#[tokio::test]
async fn stop_during_a_fill_types_nothing() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-holding");
    fs::write(&cua, HOLDING_CUA).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    // Whether there is a bots' computer is the daemon's own setting: without
    // it, only a computer with Cua installed would run this.
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    db::open(h)
        .unwrap()
        .execute_batch("UPDATE bots SET approval_mode='off'")
        .unwrap();
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"url":"https://a.test","password":"hunter2-correct-horse"}),
    )
    .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let actions = || fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    let fill = json!({"action":"fill","id":login["id"],"fields":[{"field":"password","coordinate":[10,10]}]});
    // Left alone, it clicks and types.
    runtime.tool(&s, "hexbot_vault", &fill).await.unwrap();
    assert_eq!(actions().matches("computer_type").count(), 1);

    // Stopped while the click is under way, it types nothing more.
    fs::write(h.join("hold"), "").unwrap();
    let filling = {
        let (runtime, s) = (runtime.clone(), s.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while actions().matches("computer_click").count() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let stop = StopGuard::start(&s).unwrap();
    fs::remove_file(h.join("hold")).unwrap();
    let stopped = filling.await.unwrap().unwrap_err();
    assert_eq!(stopped.code, 5201, "{}", stopped.message);
    assert_eq!(actions().matches("computer_type").count(), 1);
    drop(stop);
}
