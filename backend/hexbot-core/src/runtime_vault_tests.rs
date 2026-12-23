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
async fn vault_ssh_asks_even_in_bypass_and_rechecks_the_shared_login_and_terminal() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [terminal]\n",
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute_batch("UPDATE bots SET approval_mode='off',is_primary=1")
        .unwrap();
    let session = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let secret = "private login";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({
            "title":"Lab", "url":"https://box.test", "username":"alex@example.org", "password":secret
        }),
    )
    .unwrap();
    let id = &login["id"];
    let args = json!({"action":"ssh", "id":id, "command":"whoami"});
    let mut redirected = args.clone();
    redirected["host"] = json!("elsewhere.test");
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault", &redirected)
            .await
            .unwrap_err()
            .code,
        4202
    );
    let mut events = hub.subscribe();
    for change in ["deny", "password", "terminal", "grant"] {
        let task = {
            let (runtime, s, args) = (runtime.clone(), s.clone(), args.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &args).await })
        };
        let card = tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                assert!(!event.frame.to_string().contains(secret));
                if event.frame["params"]["type"] == "approval.request" {
                    break event.frame["params"]["payload"].clone();
                }
            }
        })
        .await
        .unwrap();
        assert_eq!(card["choices"], json!(["once", "deny"]));
        assert_eq!(card["command"], "whoami");
        let reason = card["reason"].as_str().unwrap();
        assert!(
            reason.contains("Lab")
                && reason.contains("alex@example.org on box.test")
                && reason.contains("port 22")
        );
        let config = h.join("profiles/owl/config.yaml");
        let original = fs::read(&config).unwrap();
        match change {
            "password" => {
                crate::vault::save(
                    h,
                    "alice",
                    &json!({"id":id,"password":"another private login"}),
                )
                .unwrap();
            }
            "terminal" => fs::write(&config, "tools:\n  enabled_toolsets: []\n").unwrap(),
            "grant" => {
                crate::vault::save(h, "alice", &json!({"id":id,"bots":[]})).unwrap();
            }
            _ => {}
        }
        let choice = if change == "deny" { "deny" } else { "once" };
        runtime
            .call(
                "alice",
                "approval.respond",
                &json!({"session_id":session,"request_id":card["request_id"],"choice":choice}),
            )
            .await
            .unwrap()
            .unwrap();
        let error = task.await.unwrap().unwrap_err();
        assert_eq!(error.code, 4302, "{change}: {error}");
        assert!(!error.message.contains(secret));
        fs::write(config, original).unwrap();
    }
    // A primary bot can manage the item but cannot sign in after revocation.
    assert_eq!(
        runtime
            .tool(&s, "hexbot_vault", &args)
            .await
            .unwrap_err()
            .code,
        4302
    );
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
    // The process-wide lease registry releases by chat ID. A parallel test
    // stopping its own "first" chat must not terminate this fixture's agent.
    let stored = common::id();
    db::open(h)
        .unwrap()
        .execute("UPDATE sections SET id=? WHERE id='first'", [&stored])
        .unwrap();
    let s = runtime.open_session("alice", "owl", &stored).await.unwrap();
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
        .call_inner("alice", "session.interrupt", &json!({"session_id":s.id}))
        .await
        .unwrap();
    assert!(!super::vault_tool::lease_held(&held));
    runtime.shutdown().await;
}

#[tokio::test]
async fn a_bot_makes_a_login_with_a_password_it_never_sees() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [terminal]\n",
    )
    .unwrap();
    let s = runtime.open_session("alice", "owl", "first").await.unwrap();
    let make = |args: Value| {
        let (runtime, s) = (runtime.clone(), s.clone());
        async move { runtime.tool(&s, "hexbot_vault", &args).await }
    };
    let made = make(json!({
        "action":"generate","type":"login","title":"Workstation",
        "url":"https://workstation.example","username":"alice",
    }))
    .await
    .unwrap();
    let id = made["id"].as_str().unwrap();
    let password = crate::vault::secret(h, "alice", id, "password").unwrap();
    assert_eq!(password.len(), 24);
    assert!(!made.to_string().contains(&password));
    assert_eq!(made["username"], "alice");
    assert_eq!(made["site"], "workstation.example");

    let short = make(json!({"action":"generate","type":"login","title":"Router","length":12}))
        .await
        .unwrap();
    let id = short["id"].as_str().unwrap();
    let other = crate::vault::secret(h, "alice", id, "password").unwrap();
    assert_eq!(other.len(), 12);

    for bad in [
        json!({"action":"generate","type":"login","title":"Bad","length":4}),
        json!({"action":"generate","type":"login","title":"Bad","length":"20"}),
        json!({"action":"generate","type":"api_key","title":"Bad"}),
        json!({"action":"generate","type":"login"}),
    ] {
        make(bad).await.unwrap_err();
    }
    assert_eq!(crate::vault::list(h, "alice", None).unwrap().len(), 2);
    runtime.shutdown().await;
}

#[tokio::test]
async fn a_scheduled_job_lists_the_vault_but_makes_no_secrets() {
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
            &json!({"action":"generate","type":"login","title":"Nightly"}),
        )
        .await
        .unwrap_err();
    assert_eq!(refused.code, 4302, "{}", refused.message);
    assert!(crate::vault::list(h, "alice", None).unwrap().is_empty());
}

/// Stands in for `cua`: a running computer that logs each action and holds
/// a click while `hold` exists.
const HOLDING_CUA: &str = r#"#!/usr/bin/env python3
import json,socket,sys,pathlib,time
here=pathlib.Path(__file__).parent
def hold_port(path):
    if not path.exists():
        return
    port=int(path.read_text().strip())
    try:
        path.unlink()
    except FileNotFoundError:
        pass
    with socket.create_connection(("127.0.0.1", port), timeout=10) as s:
        s.sendall(b"held\n")
        s.recv(16)
args=sys.argv[1:]
if args[:2]==['runtime','doctor']:
    print(json.dumps({'backends':[{'backend':'container','ready':True}]})); sys.exit(0)
if args[:2]==['sb','info']:
    print(json.dumps({'name':args[2],'state':'running','status':'ready'})); sys.exit(0)
if args[:2]==['sb','exec']:
    with (here/'actions.log').open('a') as f: f.write('sb_exec\n')
    hold_port(here/'hold-exec-port')
    sys.exit(0)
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
        if name=='computer_type': hold_port(here/'hold-type-port')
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
    runtime.shutdown().await;
}

#[tokio::test]
async fn filling_on_the_bots_computer_runs_in_auto_and_bypass_and_asks_in_manual() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, hub) = setup();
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
    // Whether there is a bots' computer is the daemon's own setting.
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();

    let secret = "portal-secret-42";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let identity = crate::vault::save(
        h,
        "alice",
        &json!({"type":"identity","title":"Me","fields":{"email":"demo@example.com"}}),
    )
    .unwrap()["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let fill_login = json!({
        "action": "fill",
        "id": login,
        "fields": [
            {"field": "username", "coordinate": [511, 331]},
            {"field": "password", "coordinate": [512, 372]}
        ]
    });
    let fill_identity = json!({
        "action": "fill",
        "id": identity,
        "fields": [{"field": "email", "coordinate": [200, 120]}]
    });
    let set_mode = |mode: &str| {
        db::open(h)
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
                [json!(mode).to_string()],
            )
            .unwrap();
    };
    let typed_count = || {
        fs::read_to_string(h.join("actions.log"))
            .unwrap_or_default()
            .matches("computer_type")
            .count()
    };

    // 1. Auto mode in a visible chat fills both logins and identities without prompting.
    set_mode("smart");
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let mut events = hub.subscribe();
    let fill_without_prompt = |session: &Arc<Live>, args: &Value| {
        let (runtime, session, args) = (runtime.clone(), session.clone(), args.clone());
        async move {
            tokio::time::timeout(
                Duration::from_secs(10),
                runtime.tool(&session, "hexbot_vault", &args),
            )
            .await
            .expect("unprompted fill timed out (may have opened an approval card)")
        }
    };
    let filled = fill_without_prompt(&s, &fill_login).await.unwrap();
    assert_eq!(filled["filled"], "username and password");
    assert!(!filled.to_string().contains(secret));
    assert_eq!(typed_count(), 2);
    // An equivalent uppercase UUID spelling still matches the item's canonical epoch.
    let upper_login = json!({
        "action": "fill",
        "id": login.to_ascii_uppercase(),
        "fields": [{"field": "username", "coordinate": [100, 120]}],
    });
    fill_without_prompt(&s, &upper_login).await.unwrap();
    assert_eq!(typed_count(), 3);
    fill_without_prompt(&s, &fill_identity).await.unwrap();
    assert_eq!(typed_count(), 4);
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.frame["params"]["type"], "approval.request");
        assert!(!event.frame.to_string().contains(secret));
    }

    // 2. Scheduled job (canAsk = false) fills without prompting in Auto, and
    //    when the bot/daemon is in Bypass (which jobs downgrade to Auto).
    let job_session = runtime
        .open_session_with_tools(
            "alice",
            "owl",
            "cron-portal-1",
            None,
            Some(&json!({"job": "job-1"})),
            false,
        )
        .await
        .unwrap();
    assert_eq!(
        runtime.session_settings(&job_session).unwrap()["canAsk"],
        false
    );
    assert_eq!(
        runtime.session_settings(&job_session).unwrap()["approvalMode"],
        "smart"
    );
    fill_without_prompt(&job_session, &fill_login)
        .await
        .unwrap();
    assert_eq!(typed_count(), 6);
    set_mode("off");
    assert_eq!(
        runtime.session_settings(&job_session).unwrap()["approvalMode"],
        "smart"
    );
    fill_without_prompt(&job_session, &fill_login)
        .await
        .unwrap();
    assert_eq!(typed_count(), 8);

    // 3. Bypass mode in a visible chat also fills without prompting.
    fill_without_prompt(&s, &fill_login).await.unwrap();
    assert_eq!(typed_count(), 10);
    while let Ok(event) = events.try_recv() {
        assert_ne!(event.frame["params"]["type"], "approval.request");
    }

    // 4. Mid-fill changes in Auto (switch to Manual, item edit, grant revoke)
    //    all abort before typing the field.
    let wait_for_click = |before: usize| async move {
        tokio::time::timeout(Duration::from_secs(10), async {
            while fs::read_to_string(h.join("actions.log"))
                .unwrap_or_default()
                .matches("computer_click")
                .count()
                <= before
            {
                tokio::task::yield_now().await;
            }
        })
        .await
        .unwrap();
    };
    let clicks_now = || {
        fs::read_to_string(h.join("actions.log"))
            .unwrap_or_default()
            .matches("computer_click")
            .count()
    };

    // 4a. Switching from Auto to Manual mid-fill aborts with 4302.
    set_mode("smart");
    let clicks_before = clicks_now();
    fs::write(h.join("hold"), "").unwrap();
    let mid_fill = {
        let (runtime, s, fill_identity) = (runtime.clone(), s.clone(), fill_identity.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill_identity).await })
    };
    wait_for_click(clicks_before).await;
    set_mode("manual");
    fs::remove_file(h.join("hold")).unwrap();
    let switched = tokio::time::timeout(Duration::from_secs(10), mid_fill)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(switched.code, 4302, "{}", switched.message);
    assert!(switched.message.contains("Manual"), "{}", switched.message);
    assert_eq!(typed_count(), 10);

    // 4b. Editing the vault item mid-fill aborts with 4209 and types nothing.
    set_mode("smart");
    let clicks_before = clicks_now();
    fs::write(h.join("hold"), "").unwrap();
    let mid_edit = {
        let (runtime, s, fill_identity) = (runtime.clone(), s.clone(), fill_identity.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill_identity).await })
    };
    wait_for_click(clicks_before).await;
    crate::vault::save(
        h,
        "alice",
        &json!({
            "id": identity,
            "fields": {"email": "updated@example.com"},
        }),
    )
    .unwrap();
    fs::remove_file(h.join("hold")).unwrap();
    let edited = tokio::time::timeout(Duration::from_secs(10), mid_edit)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(edited.code, 4209, "{}", edited.message);
    assert_eq!(typed_count(), 10);

    // 4c. Revoking the bot's grant on the item mid-fill aborts and types nothing.
    let clicks_before = clicks_now();
    fs::write(h.join("hold"), "").unwrap();
    let mid_revoke = {
        let (runtime, s, fill_identity) = (runtime.clone(), s.clone(), fill_identity.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill_identity).await })
    };
    wait_for_click(clicks_before).await;
    crate::vault::save(h, "alice", &json!({"id": identity, "bots": []})).unwrap();
    fs::remove_file(h.join("hold")).unwrap();
    let revoked = tokio::time::timeout(Duration::from_secs(10), mid_revoke)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(revoked.code, 4302, "{}", revoked.message);
    assert_eq!(typed_count(), 10);

    // 5. Manual mode in a scheduled job is refused without calling Cua.
    set_mode("manual");
    let err = fill_without_prompt(&job_session, &fill_login)
        .await
        .unwrap_err();
    assert!(err.message.contains("visible section"), "{}", err.message);
    assert_eq!(typed_count(), 10);

    // 6. Manual mode in a visible chat asks before typing (deny stops it; allow types it).
    let asked_deny = {
        let (runtime, s, fill_login) = (runtime.clone(), s.clone(), fill_login.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill_login).await })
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
    assert_eq!(card["tool"], "hexbot_vault");
    assert!(
        card["command"]
            .as_str()
            .unwrap()
            .contains("Type your Example Portal username and password")
    );
    runtime
        .call(
            "alice",
            "approval.respond",
            &json!({"session_id": id, "request_id": card["request_id"], "choice": "deny"}),
        )
        .await
        .unwrap()
        .unwrap();
    let denied = asked_deny.await.unwrap().unwrap_err();
    assert_eq!(denied.code, 4302);
    assert_eq!(typed_count(), 10);

    let asked_allow = {
        let (runtime, s, fill_login) = (runtime.clone(), s.clone(), fill_login.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill_login).await })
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
    runtime
        .call(
            "alice",
            "approval.respond",
            &json!({"session_id": id, "request_id": card["request_id"], "choice": "once"}),
        )
        .await
        .unwrap()
        .unwrap();
    asked_allow.await.unwrap().unwrap();
    assert_eq!(typed_count(), 12);

    runtime.shutdown().await;
}

#[tokio::test]
async fn vault_fill_dispatch_boundary_blocks_commits_before_write_and_releases_before_reply() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-boundary");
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
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":"boundary-secret"}),
    )
    .unwrap();
    let set_mode = |mode: &str| {
        db::open(h)
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
                [json!(mode).to_string()],
            )
            .unwrap();
    };
    set_mode("smart");
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let actions = || fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [
            {"field": "username", "coordinate": [100, 120]},
            {"field": "password", "coordinate": [100, 180]},
        ]
    });

    let probe = crate::computers::dispatch_probe(h);
    let wait_for_dispatch = |after: usize| {
        let probe = probe.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let notified = probe.notify.notified();
                    if probe.count.load(std::sync::atomic::Ordering::Acquire) > after {
                        break;
                    }
                    notified.await;
                }
            })
            .await
            .expect("dispatch did not reach dispatch_gate");
        }
    };

    // 1. A Manual switch committed under dispatch_gate after computer_click
    //    finishes prevents computer_type from being written to Cua.
    fs::write(h.join("hold"), "").unwrap();
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while actions().matches("computer_click").count() < 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        fs::remove_file(h.join("hold")).unwrap();
        // Wait until computer_type explicitly reaches dispatch_gate.
        wait_for_dispatch(seen).await;
        set_mode("manual");
    }
    let switched = tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(switched.code, 4302, "{}", switched.message);
    assert_eq!(actions().matches("computer_type").count(), 0);

    // 2. Queuing a fill on dispatch_gate FIRST behind another gate holder and
    //    then calling the real Stop RPC still prevents computer_type from
    //    being written, because Stop publishes its stop_epoch before waiting
    //    on dispatch_gate.
    set_mode("smart");
    fs::write(h.join("hold"), "").unwrap();
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while actions().matches("computer_click").count() < 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    let stop_rpc = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen_fill = probe.count.load(std::sync::atomic::Ordering::Acquire);
        fs::remove_file(h.join("hold")).unwrap();
        // Ensure the fill is already queued FIRST on dispatch_gate.
        wait_for_dispatch(seen_fill).await;
        let epoch_before = s.state.lock().unwrap().stop_epoch;
        let seen_stop = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let stop_rpc = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.interrupt_stored("alice", "first").await }
        });
        wait_for_dispatch(seen_stop).await;
        assert!(
            s.state.lock().unwrap().stop_epoch > epoch_before,
            "Stop must publish stop_epoch before waiting on dispatch_gate"
        );
        stop_rpc
    };
    let stopped = tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(stopped.code, 5201, "{}", stopped.message);
    assert_eq!(actions().matches("computer_type").count(), 0);
    tokio::time::timeout(Duration::from_secs(10), stop_rpc)
        .await
        .unwrap()
        .unwrap()
        .unwrap();

    // 3. Once computer_type has been written and flushed, dispatch_gate is
    //    released BEFORE Cua replies, so daemon mutations never deadlock on
    //    a slow MCP response.
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let hold_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hold_port = hold_listener.local_addr().unwrap().port();
        fs::write(h.join("hold-type-port"), hold_port.to_string()).unwrap();
        let filling = {
            let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
        };
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), hold_listener.accept())
            .await
            .expect("computer_type did not reach hold handshake")
            .unwrap();
        let mut ack = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
            .await
            .expect("computer_type did not acknowledge hold")
            .unwrap();
        assert_eq!(&ack, b"held\n");
        let gate = tokio::time::timeout(
            Duration::from_secs(2),
            crate::computers::dispatch_gate(h).lock_owned(),
        )
        .await
        .expect("dispatch_gate must be released before awaiting the MCP reply");
        drop(gate);
        sock.write_all(b"go\n").await.unwrap();
        drop(sock);
        tokio::time::timeout(Duration::from_secs(10), filling)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
    assert_eq!(actions().matches("computer_type").count(), 2);

    // 4. ABA invalidation: switching Auto -> Manual -> Auto, revoking and
    //    re-granting the vault item, or revoking and restoring Computer Use
    //    while a click is pending still aborts the in-flight fill before typing.
    let run_aba = |trigger: &str| {
        let (runtime, s, fill, login_id, h, probe, wait_for_dispatch) = (
            runtime.clone(),
            s.clone(),
            fill.clone(),
            login["id"].as_str().unwrap().to_owned(),
            h.to_owned(),
            probe.clone(),
            wait_for_dispatch,
        );
        let trigger = trigger.to_owned();
        async move {
            let clicks_before = fs::read_to_string(h.join("actions.log"))
                .unwrap_or_default()
                .matches("computer_click")
                .count();
            fs::write(h.join("hold"), "").unwrap();
            let filling =
                tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await });
            tokio::time::timeout(Duration::from_secs(10), async {
                while fs::read_to_string(h.join("actions.log"))
                    .unwrap_or_default()
                    .matches("computer_click")
                    .count()
                    <= clicks_before
                {
                    tokio::task::yield_now().await;
                }
            })
            .await
            .unwrap();
            {
                let _gate = crate::computers::dispatch_gate(&h).lock_owned().await;
                let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
                fs::remove_file(h.join("hold")).unwrap();
                wait_for_dispatch(seen).await;
                match trigger.as_str() {
                    "mode" => {
                        crate::settings::update(&h, "alice", &json!({"approval_mode": "manual"}))
                            .unwrap();
                        crate::settings::update(&h, "alice", &json!({"approval_mode": "smart"}))
                            .unwrap();
                    }
                    "vault" => {
                        crate::vault::save(&h, "alice", &json!({"id": login_id, "bots": []}))
                            .unwrap();
                        crate::vault::save(&h, "alice", &json!({"id": login_id, "bots": null}))
                            .unwrap();
                    }
                    "desktop" => {
                        crate::machines::set_computer_use(&h, "owl", false).unwrap();
                        crate::machines::set_computer_use(&h, "owl", true).unwrap();
                    }
                    _ => unreachable!(),
                }
            }
            tokio::time::timeout(Duration::from_secs(10), filling)
                .await
                .unwrap()
                .unwrap()
                .unwrap_err()
        }
    };
    let mode_aba = run_aba("mode").await;
    assert_eq!(mode_aba.code, 4302, "{}", mode_aba.message);
    assert_eq!(actions().matches("computer_type").count(), 2);

    let vault_aba = run_aba("vault").await;
    assert_eq!(vault_aba.code, 4209, "{}", vault_aba.message);
    assert_eq!(actions().matches("computer_type").count(), 2);

    let desktop_aba = run_aba("desktop").await;
    assert_eq!(desktop_aba.code, 4302, "{}", desktop_aba.message);
    assert_eq!(actions().matches("computer_type").count(), 2);

    // 5. Drive actual production extension request admission (`runtime.event`
    //    at runtime.rs:7544) on the healthy session: edit the item
    //    synchronously after admission (before the spawned handler task polls
    //    its first line) and verify the admitted vault_item_epoch rejects the
    //    fill with zero clicks or types.
    assert!(!s.state.lock().unwrap().dialogs_cancelled());
    let login_id = login["id"].as_str().unwrap();
    let clicks_before = actions().matches("computer_click").count();
    runtime
        .event(
            &s,
            json!({
                "type": "extension_ui_request",
                "id": "dlg-fill-adm",
                "method": "input",
                "title": format!(
                    "__HEXBOT_TOOL__{}",
                    json!({"name": "hexbot_vault", "args": fill})
                ),
            }),
        )
        .unwrap();
    assert!(
        s.state
            .lock()
            .unwrap()
            .tool_dialogs
            .contains("dlg-fill-adm")
    );
    crate::vault::save(
        h,
        "alice",
        &json!({"id": login_id, "password": "replaced-after-admission"}),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = s.tool_replied.notified();
            if !s
                .state
                .lock()
                .unwrap()
                .tool_dialogs
                .contains("dlg-fill-adm")
            {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("admitted fill extension request should finish and reply");
    assert_eq!(actions().matches("computer_click").count(), clicks_before);
    assert_eq!(actions().matches("computer_type").count(), 2);

    // 6. Dropping a Stop RPC future while dispatch_gate is held does not
    //    cancel the Stop: stop_epoch is published immediately and the spawned
    //    Stop task still completes finish_stop once dispatch_gate is released.
    let epoch_before = s.state.lock().unwrap().stop_epoch;
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let stop_call = tokio::spawn({
            let runtime = runtime.clone();
            async move { runtime.interrupt_stored("alice", "first").await }
        });
        // Wait explicitly until the inner Stop task has reached dispatch_gate,
        // verify Stop intent is already published, then cancel the RPC caller.
        wait_for_dispatch(seen).await;
        assert!(s.state.lock().unwrap().stop_epoch > epoch_before);
        assert!(s.state.lock().unwrap().stops > 0);
        stop_call.abort();
        let _ = stop_call.await;
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while s.state.lock().unwrap().stops > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("owned Stop task should complete finish_stop after caller cancellation");

    // 7. Room-style multi-session stop marks every live session stopped
    //    immediately before waiting on dispatch_gate and completes cleanup
    //    even after caller abort.
    let second = runtime
        .open_session_with_tools("alice", "owl", "room-bot-2", None, None, false)
        .await
        .unwrap();
    let e1 = s.state.lock().unwrap().stop_epoch;
    let e2 = second.state.lock().unwrap().stop_epoch;
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let room_stop = tokio::spawn({
            let runtime = runtime.clone();
            async move {
                runtime
                    .interrupt_many_stored("alice", &["first".into(), "room-bot-2".into()])
                    .await
            }
        });
        wait_for_dispatch(seen).await;
        assert!(s.state.lock().unwrap().stop_epoch > e1);
        assert!(second.state.lock().unwrap().stop_epoch > e2);
        assert!(s.state.lock().unwrap().stops > 0);
        assert!(second.state.lock().unwrap().stops > 0);
        room_stop.abort();
        let _ = room_stop.await;
    }
    tokio::time::timeout(Duration::from_secs(5), async {
        while s.state.lock().unwrap().stops > 0 || second.state.lock().unwrap().stops > 0 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect(
        "interrupt_many_stored should finish stopping all live room sessions after caller abort",
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn admitted_vm_terminal_request_stopped_before_handler_starts_does_not_dispatch() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-terminal");
    fs::write(&cua, HOLDING_CUA).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    crate::machines::set(
        h,
        crate::machines::VM,
        crate::machines::TERMINAL,
        "owl",
        true,
    )
    .unwrap();
    let set_mode = |mode: &str| {
        db::open(h)
            .unwrap()
            .execute(
                "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
                [json!(mode).to_string()],
            )
            .unwrap();
    };
    set_mode("smart");
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let actions = || fs::read_to_string(h.join("actions.log")).unwrap_or_default();

    // 1. Simulate extension request admission (runtime.rs:7481) followed by Stop
    //    that has ALREADY settled (StopGuard dropped, so dialogs_cancelled() is
    //    false and the dialog id is still present) before the handler starts.
    //    Rejection must come from the admission stop_epoch itself.
    let (admitted_epoch, admitted_intent_epoch) = {
        let mut state = s.state.lock().unwrap();
        state.tool_dialogs.insert("dlg-term-1".into());
        (
            state.stop_epoch,
            s.stop_intent_epoch_atomic.load(Ordering::Acquire),
        )
    };
    let stop = StopGuard::start(&s).unwrap();
    drop(stop);
    {
        let state = s.state.lock().unwrap();
        assert_eq!(state.stops, 0);
        assert!(!state.dialogs_cancelled());
        assert!(state.tool_dialogs.contains("dlg-term-1"));
    }
    let err = tokio::time::timeout(
        Duration::from_secs(5),
        TOOL_CALL.scope(
            ToolCall {
                id: Some("call-term-1".into()),
                fragment: json!({}),
                dialog: "dlg-term-1".into(),
                dialog_cancelled: Arc::new(AtomicBool::new(false)),
                stop_epoch: admitted_epoch,
                stop_intent_epoch: admitted_intent_epoch,
                approval_epoch: crate::computers::approval_epoch(h, "owl"),
                desktop_epoch: crate::computers::desktop_epoch(h, "owl"),
                vault_item_epoch: None,
            },
            runtime.tool(
                &s,
                "hexbot_terminal",
                &json!({"computer": "vm", "command": "echo should-not-run", "mode": "smart"}),
            ),
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err.code, 5201, "{}", err.message);
    assert!(
        !actions().contains("sb_exec"),
        "stopped terminal request must not dispatch to cua sb exec"
    );

    // 2. A Manual switch committed under dispatch_gate while a VM terminal
    //    command is queued right before `cua sb exec` spawn prevents launch.
    let probe = crate::computers::dispatch_probe(h);
    let running = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let running = {
            let (runtime, s) = (runtime.clone(), s.clone());
            tokio::spawn(async move {
                runtime
                    .tool(
                        &s,
                        "hexbot_terminal",
                        &json!({"computer": "vm", "command": "echo blocked-at-gate", "mode": "smart"}),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("VM terminal did not reach dispatch_gate");
        set_mode("manual");
        running
    };
    let switched = tokio::time::timeout(Duration::from_secs(10), running)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(switched.code, 4302, "{}", switched.message);
    assert!(
        !actions().contains("sb_exec"),
        "Manual switch before spawn must prevent cua sb exec"
    );

    // 3. Once `cua sb exec` spawns, dispatch_gate is released before command
    //    output finishes so daemon mutations never block on a running command.
    set_mode("smart");
    {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let hold_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let hold_port = hold_listener.local_addr().unwrap().port();
        fs::write(h.join("hold-exec-port"), hold_port.to_string()).unwrap();
        let running = {
            let (runtime, s) = (runtime.clone(), s.clone());
            tokio::spawn(async move {
                runtime
                    .tool(
                        &s,
                        "hexbot_terminal",
                        &json!({"computer": "vm", "command": "echo runs-ok", "mode": "smart"}),
                    )
                    .await
            })
        };
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), hold_listener.accept())
            .await
            .expect("sb exec did not reach hold handshake")
            .unwrap();
        let mut ack = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
            .await
            .expect("sb exec did not acknowledge hold")
            .unwrap();
        assert_eq!(&ack, b"held\n");
        let gate = tokio::time::timeout(
            Duration::from_secs(2),
            crate::computers::dispatch_gate(h).lock_owned(),
        )
        .await
        .expect("dispatch_gate must be released before waiting for VM command output");
        drop(gate);
        sock.write_all(b"go\n").await.unwrap();
        drop(sock);
        tokio::time::timeout(Duration::from_secs(10), running)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }

    runtime.shutdown().await;
}

#[tokio::test]
async fn vault_fill_external_edit_and_per_bot_approval_scoping() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-r8");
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
    fs::create_dir_all(h.join("profiles/fox")).unwrap();
    fs::write(
        h.join("profiles/fox/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\n",
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,display_name,owner_id,is_primary,approval_mode) VALUES('fox','Fox','alice',0,'inherit')",
            [],
        )
        .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":"r8-secret"}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let actions = || fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [
            {"field": "username", "coordinate": [100, 120]},
            {"field": "password", "coordinate": [100, 180]},
        ]
    });
    let probe = crate::computers::dispatch_probe(h);
    let wait_for_dispatch = |after: usize| {
        let probe = probe.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let notified = probe.notify.notified();
                    if probe.count.load(std::sync::atomic::Ordering::Acquire) > after {
                        break;
                    }
                    notified.await;
                }
            })
            .await
            .expect("dispatch did not reach dispatch_gate");
        }
    };

    // 1. An external KeePassXC-style file replacement committed between
    //    `before_gate` and `dispatch_gate` (without touching Hexbot's in-memory
    //    item epoch) is detected by `vault::file_stamp` and prevents typing.
    let filling = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let filling = {
            let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
        };
        wait_for_dispatch(seen).await;
        let kdbx = h.join("users/alice/vault/vault.kdbx");
        let tmp = h.join("users/alice/vault/vault.kdbx.external");
        fs::write(&tmp, fs::read(&kdbx).unwrap()).unwrap();
        fs::rename(&tmp, &kdbx).unwrap();
        filling
    };
    let err = tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4209, "{}", err.message);
    assert_eq!(
        actions().matches("computer_type").count(),
        0,
        "external vault replacement before dispatch must prevent typing"
    );

    // 2. Updating another bot's (`fox`) approval mode does NOT cancel `owl`'s
    //    in-flight fill.
    let _ = fs::remove_file(h.join("actions.log"));
    let filling = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let filling = {
            let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
        };
        wait_for_dispatch(seen).await;
        crate::catalog::call(
            h,
            "alice",
            "hexbot.bots.update",
            &json!({"name": "fox", "approval_mode": "manual"}),
        )
        .unwrap()
        .unwrap();
        filling
    };
    tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .expect("updating another bot's approval mode must not cancel owl's fill");
    assert_eq!(actions().matches("computer_type").count(), 2);

    // 3. When `owl` has its own explicit approval_mode ('smart'), updating the
    //    global approval_mode does NOT cancel `owl`'s in-flight fill.
    let _ = fs::remove_file(h.join("actions.log"));
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name": "owl", "approval_mode": "smart"}),
    )
    .unwrap()
    .unwrap();
    let filling = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let filling = {
            let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
        };
        wait_for_dispatch(seen).await;
        crate::settings::update(h, "alice", &json!({"approval_mode": "manual"})).unwrap();
        filling
    };
    tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .expect("global approval change must not cancel a bot with an explicit approval_mode");
    assert_eq!(actions().matches("computer_type").count(), 2);

    runtime.shutdown().await;
}

#[tokio::test]
async fn stalled_mcp_stdin_releases_dispatch_gate_before_mcp_timeout() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::AsyncReadExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let stall_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stall_port = stall_listener.local_addr().unwrap().port();
    let script = h.join("stalled-mcp.py");
    fs::write(
        &script,
        format!(
            r#"#!/usr/bin/env python3
import json, socket, sys
line = sys.stdin.readline()
req = json.loads(line)
sys.stdout.write(json.dumps({{
    "jsonrpc": "2.0",
    "id": req["id"],
    "result": {{"protocolVersion": "2025-03-26", "capabilities": {{}}, "serverInfo": {{"name": "stalled", "version": "1"}}}}
}}) + "\n")
sys.stdout.flush()
try:
    with socket.create_connection(("127.0.0.1", {stall_port}), timeout=30) as s:
        s.recv(16)
except OSError:
    pass
"#,
            stall_port = stall_port,
        ),
    )
    .unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    let server = json!({
        "command": script,
        "args": [],
        "isolated_env": true,
    });
    let started = std::time::Instant::now();
    // 512 KB exceeds the OS pipe buffer (64 KB on macOS/Linux) so write_all
    // blocks until DISPATCH_WRITE_TIMEOUT fires.
    let err = crate::connectors::mcp_call_config_checked(
        h,
        "owl",
        "stalled-cua",
        &server,
        "computer_type",
        json!({"text": "x".repeat(512 * 1024)}),
        false,
        || Ok(()),
        || Ok(()),
    )
    .await
    .unwrap_err();
    drop(stall_listener);
    let elapsed = started.elapsed();
    assert!(
        err.message.contains("request dispatch timed out"),
        "expected DISPATCH_WRITE_TIMEOUT error, got: {}",
        err.message
    );
    assert!(
        elapsed < Duration::from_secs(5),
        "stalled stdin write should fail at DISPATCH_WRITE_TIMEOUT, not MCP_TIMEOUT (took {elapsed:?}, err={})",
        err.message
    );
    let gate = tokio::time::timeout(
        Duration::from_secs(1),
        crate::computers::dispatch_gate(h).lock_owned(),
    )
    .await
    .expect("dispatch_gate must be released after stalled write timeout");
    drop(gate);
    assert!(
        !crate::connectors::config_session_ready(h, "owl", "stalled-cua", &server)
            .await
            .unwrap(),
        "timed-out MCP session must be closed and removed from cache"
    );

    // A first-write broken pipe (child closes fd 0 while keeping stdout open)
    // must also evict the dead session from cache, while a pre-first-byte
    // policy refusal preserves a healthy session.
    let epipe_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let epipe_port = epipe_listener.local_addr().unwrap().port();
    let epipe_script = h.join("epipe-mcp.py");
    fs::write(
        &epipe_script,
        format!(
            r#"#!/usr/bin/env python3
import json, os, socket, sys
req = json.loads(sys.stdin.readline())
sys.stdout.write(json.dumps({{
    "jsonrpc": "2.0",
    "id": req["id"],
    "result": {{"protocolVersion": "2025-03-26", "capabilities": {{}}, "serverInfo": {{"name": "epipe", "version": "1"}}}}
}}) + "\n")
sys.stdout.flush()
sys.stdin.readline()
os.close(0)
try:
    with socket.create_connection(("127.0.0.1", {epipe_port}), timeout=10) as s:
        s.sendall(b"closed\n")
        s.recv(16)
except OSError:
    pass
"#,
            epipe_port = epipe_port,
        ),
    )
    .unwrap();
    fs::set_permissions(&epipe_script, fs::Permissions::from_mode(0o700)).unwrap();
    let epipe_server = json!({
        "command": epipe_script,
        "args": [],
        "isolated_env": true,
    });
    // First call connects and refuses before writing: session stays cached.
    let refused = crate::connectors::mcp_call_config_checked(
        h,
        "owl",
        "epipe-cua",
        &epipe_server,
        "computer_type",
        json!({"text": "ok"}),
        false,
        || Err(Error::new(4302, "refused before first byte")),
        || Ok(()),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.code, 4302);
    assert!(
        crate::connectors::config_session_ready(h, "owl", "epipe-cua", &epipe_server)
            .await
            .unwrap(),
        "clean pre-first-byte policy refusal must preserve the cached session"
    );
    // Wait until the child has closed fd 0 (while keeping stdout open so the
    // failure is guaranteed to be EPIPE on the first write, not stdout EOF).
    let (mut epipe_sock, _) = tokio::time::timeout(Duration::from_secs(5), epipe_listener.accept())
        .await
        .expect("epipe fixture did not close stdin")
        .unwrap();
    let mut ack = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(5), epipe_sock.read_exact(&mut ack))
        .await
        .expect("epipe fixture did not acknowledge stdin close")
        .unwrap();
    assert_eq!(&ack, b"closed\n");
    let broken = crate::connectors::mcp_call_config_checked(
        h,
        "owl",
        "epipe-cua",
        &epipe_server,
        "computer_type",
        json!({"text": "x".repeat(8192)}),
        true,
        || Ok(()),
        || Ok(()),
    )
    .await
    .unwrap_err();
    drop(epipe_sock);
    assert!(
        broken.message.to_ascii_lowercase().contains("broken pipe"),
        "expected first-write broken pipe error, got: {}",
        broken.message
    );
    assert!(
        !crate::connectors::config_session_ready(h, "owl", "epipe-cua", &epipe_server)
            .await
            .unwrap(),
        "first-write transport failure must evict the dead MCP session"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn vault_commit_serializes_rename_and_epoch_with_dispatch_write() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-vault-commit");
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
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":"commit-secret"}),
    )
    .unwrap();
    let login_id = login["id"].as_str().unwrap().to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let actions = || fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    let fill = json!({
        "action": "fill",
        "id": login_id,
        "fields": [
            {"field": "username", "coordinate": [100, 120]},
            {"field": "password", "coordinate": [100, 180]},
        ]
    });
    let probe = crate::computers::dispatch_probe(h);
    let wait_for_dispatch = |after: usize| {
        let probe = probe.clone();
        async move {
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let notified = probe.notify.notified();
                    if probe.count.load(std::sync::atomic::Ordering::Acquire) > after {
                        break;
                    }
                    notified.await;
                }
            })
            .await
            .expect("vault commit did not reach dispatch_gate");
        }
    };

    // 1. Pause field #1's `computer_type` right AFTER `still_allowed()` passed
    //    and BEFORE `input.write_all` writes to Cua. Attempt a Vault revocation
    //    via `vault::save_async` during that window: the prepared temp file
    //    must wait on `dispatch_gate` so `vault.kdbx` is NOT renamed and the
    //    item epoch is NOT bumped until the already-checked write finishes.
    let hold = crate::computers::install_write_hold(h, "computer_type");
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hold.hit.notified();
            if hold.entered.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type did not pause between still_allowed() and write_all");
    let stamp_before = crate::vault::file_stamp(h, "alice").unwrap();
    let epoch_before = crate::computers::vault_item_epoch(h, &login_id);
    let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
    let revoke = {
        let home = h.to_owned();
        let id = login_id.clone();
        tokio::spawn(async move {
            crate::vault::save_async(&home, "alice", &json!({"id": id, "bots": []})).await
        })
    };
    // Wait until `vault::save_async` finishes preparing the encrypted file and
    // blocks right before acquiring `dispatch_gate` for the rename + epoch bump.
    wait_for_dispatch(seen).await;
    assert_eq!(
        crate::vault::file_stamp(h, "alice").unwrap(),
        stamp_before,
        "vault.kdbx rename must not commit while an already-checked fill write holds dispatch_gate"
    );
    assert_eq!(
        crate::computers::vault_item_epoch(h, &login_id),
        epoch_before,
        "vault_item_epoch must not bump before the in-flight fill write completes"
    );
    assert!(
        !revoke.is_finished(),
        "vault::save_async must wait for dispatch_gate before committing"
    );
    assert_eq!(actions().matches("computer_type").count(), 0);

    // Also start a concurrent Vault reader on this single-threaded Tokio runtime
    // while `revoke` holds the vault mutex waiting on `dispatch_gate`: wait on
    // an explicit barrier proving the reader reached `vault::lock`, and guard
    // the single-threaded runtime with an external OS-thread watchdog so a
    // worker-thread deadlock fails immediately instead of hanging.
    let (done_tx, done_rx) = std::sync::mpsc::channel::<()>();
    let watchdog = std::thread::spawn(move || {
        if done_rx.recv_timeout(Duration::from_secs(10)).is_err() {
            eprintln!("deadlock: concurrent Vault reader stalled the current_thread Tokio worker");
            std::process::abort();
        }
    });
    let lock_probe = crate::computers::vault_lock_probe(h);
    let seen_lock = lock_probe.count.load(std::sync::atomic::Ordering::Acquire);
    let reader = {
        let (runtime, s) = (runtime.clone(), s.clone());
        tokio::spawn(async move {
            runtime
                .tool(&s, "hexbot_vault", &json!({"action": "list"}))
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = lock_probe.notify.notified();
            if lock_probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_lock {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("concurrent Vault reader did not reach vault::lock");

    // Release the held write: field #1 writes and drops dispatch_gate, the
    // revocation commits immediately after, the concurrent reader finishes, and
    // field #2 (`password`) aborts.
    hold.released
        .store(true, std::sync::atomic::Ordering::Release);
    hold.release.notify_waiters();
    tokio::time::timeout(Duration::from_secs(10), revoke)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let listed = tokio::time::timeout(Duration::from_secs(10), reader)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = done_tx.send(());
    watchdog.join().unwrap();
    assert!(listed["items"].is_array());
    let err = tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(
        matches!(err.code, 4209 | 4302),
        "expected revocation error on second field, got {}: {}",
        err.code,
        err.message
    );
    assert_eq!(
        actions().matches("computer_type").count(),
        1,
        "field #2 (password) must not be typed after the revocation committed"
    );
    assert_ne!(crate::vault::file_stamp(h, "alice").unwrap(), stamp_before);
    assert!(crate::computers::vault_item_epoch(h, &login_id) > epoch_before);

    // 2. When `vault::call_async` deletes the item while `computer_click` is
    //    awaiting its MCP reply (dispatch_gate free), the delete commits before
    //    `computer_type` and prevents any secret from being typed.
    let _ = fs::remove_file(h.join("actions.log"));
    crate::vault::save_async(h, "alice", &json!({"id": login_id, "bots": null}))
        .await
        .unwrap();
    fs::write(h.join("hold"), "").unwrap();
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        while actions().matches("computer_click").count() < 1 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .unwrap();
    crate::vault::call_async(h, "alice", "hexbot.vault.delete", &json!({"id": login_id}))
        .await
        .unwrap()
        .unwrap();
    fs::remove_file(h.join("hold")).unwrap();
    let deleted = tokio::time::timeout(Duration::from_secs(10), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert!(
        matches!(deleted.code, 4204 | 4209),
        "expected delete rejection before typing, got {}: {}",
        deleted.code,
        deleted.message
    );
    assert_eq!(
        actions().matches("computer_type").count(),
        0,
        "deleted item must never be typed"
    );

    // 3. If KeePassXC replaces `vault.kdbx` while a staged `vault::save_async`
    //    is queued waiting for `dispatch_gate`, `finish_staged` detects the
    //    changed file stamp under the gate, returns 5301, and preserves the
    //    newer external file instead of overwriting it.
    let kept = crate::vault::save_async(
        h,
        "alice",
        &json!({"title":"Before External","url":"https://portal.example.test","username":"demo","password":"p1"}),
    )
    .await
    .unwrap();
    let kept_id = kept["id"].as_str().unwrap().to_owned();
    let external_bytes = b"keepassxc-newer-vault-bytes".to_vec();
    let staged_save = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let save_task = {
            let home = h.to_owned();
            let id = kept_id.clone();
            tokio::spawn(async move {
                crate::vault::save_async(&home, "alice", &json!({"id": id, "title": "Stale Save"}))
                    .await
            })
        };
        wait_for_dispatch(seen).await;
        let kdbx = h.join("users/alice/vault/vault.kdbx");
        let tmp = h.join("users/alice/vault/vault.kdbx.keepassxc");
        fs::write(&tmp, &external_bytes).unwrap();
        fs::rename(&tmp, &kdbx).unwrap();
        save_task
    };
    let conflict = tokio::time::timeout(Duration::from_secs(10), staged_save)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(conflict.code, 5301, "{}", conflict.message);
    assert_eq!(
        fs::read(h.join("users/alice/vault/vault.kdbx")).unwrap(),
        external_bytes,
        "staged save must not overwrite a newer KeePassXC vault file"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn stop_after_final_check_while_pipe_unwritable_writes_nothing() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (home, runtime, _) = setup();
    let h = home.path();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = listener.local_addr().unwrap().port();
    let cua = h.join("cua-pipe-full");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

home = {home:?}
gate_port = {gate_port}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
fd = sys.stdin.fileno()
buf = b""
def read_line():
    global buf
    while b"\n" not in buf:
        chunk = os.read(fd, 4096)
        if not chunk:
            return None
        buf += chunk
    line, buf = buf.split(b"\n", 1)
    return line.decode("utf-8", errors="replace")

while True:
    line = read_line()
    if line is None:
        break
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{
            "protocolVersion": "2024-11-05",
            "capabilities": {{"tools": {{}}}},
            "serverInfo": {{"name": "pipe-full", "version": "1"}}
        }}
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/list":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"tools": []}}}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(json.dumps(req["params"]) + "\n")
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"content": [{{"type": "text", "text": "{{}}"}}]}}}}) + "\n")
        sys.stdout.flush()
        if name == "computer_click":
            # Stop reading stdin so the kernel pipe fills up until the test
            # asks us over the handshake socket to drain and inspect every byte
            # that entered stdin.
            with socket.create_connection(("127.0.0.1", gate_port), timeout=30) as s:
                s.sendall(b"paused\n")
                s.recv(16)
                os.set_blocking(fd, False)
                while True:
                    try:
                        chunk = os.read(fd, 65536)
                        if not chunk:
                            break
                        buf += chunk
                    except BlockingIOError:
                        break
                with open(log_path, "a") as f:
                    for raw in buf.decode("utf-8", errors="replace").splitlines():
                        if not raw.strip():
                            continue
                        try:
                            msg = json.loads(raw)
                        except Exception:
                            f.write("RAW:" + raw + "\n")
                            continue
                        if msg.get("method") == "tools/call":
                            f.write(json.dumps(msg["params"]) + "\n")
                s.sendall(b"done\n")
            sys.exit(0)
"#,
        home = h.to_str().unwrap(),
        gate_port = gate_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let secret = "unwritable-pipe-secret-99";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });

    // Saturate the real kernel stdin pipe right after `still_allowed()` passes
    // for `computer_type` so the first write syscall hits EAGAIN (`Pending`)
    // with 0 bytes written, and wait explicitly for that `Poll::Pending` signal.
    let pending_probe = crate::computers::first_write_pending_probe(h);
    let seen_pending = pending_probe
        .count
        .load(std::sync::atomic::Ordering::Acquire);
    let hold = crate::computers::install_write_hold_saturating(h, "computer_type");
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = pending_probe.notify.notified();
            if pending_probe
                .count
                .load(std::sync::atomic::Ordering::Acquire)
                > seen_pending
            {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type first_write did not hit Poll::Pending on full pipe");
    assert!(hold.entered.load(std::sync::atomic::Ordering::Acquire));

    // Issue the real Stop RPC while the pipe is parked in `Poll::Pending`.
    // Stop must wake the parked write immediately via `stop_notify` (strictly
    // before the 500 ms DISPATCH_WRITE_TIMEOUT can fire), abort the fill with
    // 5201, and send zero bytes of `computer_type`.
    let stop_started = std::time::Instant::now();
    let stop_rpc = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.interrupt_stored("alice", "first").await })
    };
    let err = tokio::time::timeout(Duration::from_secs(5), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    let fill_elapsed = stop_started.elapsed();
    assert_eq!(err.code, 5201, "{}", err.message);
    assert!(
        fill_elapsed < Duration::from_millis(350),
        "Stop must wake the parked write immediately before DISPATCH_WRITE_TIMEOUT (500ms), took {fill_elapsed:?}"
    );
    let stopped_ok = tokio::time::timeout(Duration::from_secs(10), stop_rpc)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(stopped_ok);

    // Drain every byte that ever entered the child's stdin pipe and verify
    // neither `computer_type` nor the secret was written.
    let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .expect("pipe-full Cua fixture did not enter pause handshake")
        .unwrap();
    let mut ack = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
        .await
        .expect("pipe-full Cua fixture did not acknowledge pause")
        .unwrap();
    assert_eq!(&ack, b"paused\n");
    sock.write_all(b"drain\n").await.unwrap();
    let mut done = [0u8; 5];
    tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut done))
        .await
        .expect("pipe-full Cua fixture did not finish draining stdin")
        .unwrap();
    assert_eq!(&done, b"done\n");
    drop(sock);
    let log = fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    assert!(
        log.contains("computer_click"),
        "expected click in log: {log}"
    );
    assert!(
        !log.contains("computer_type"),
        "stopped fill must write zero bytes of computer_type while pipe was unwritable: {log}"
    );
    assert!(
        !log.contains(secret),
        "secret must never enter stdin after Stop: {log}"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn stop_after_short_first_write_discards_session_and_never_completes_frame() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let _stall_listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let stall_port = _stall_listener.local_addr().unwrap().port();
    let cua = h.join("cua-short-write");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

home = {home:?}
stall_port = {stall_port}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
fd = sys.stdin.fileno()
buf = b""
def read_line():
    global buf
    while b"\n" not in buf:
        chunk = os.read(fd, 4096)
        if not chunk:
            return None
        buf += chunk
    line, buf = buf.split(b"\n", 1)
    return line.decode("utf-8", errors="replace")

while True:
    line = read_line()
    if line is None:
        break
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{
            "protocolVersion": "2024-11-05",
            "capabilities": {{"tools": {{}}}},
            "serverInfo": {{"name": "short-write", "version": "1"}}
        }}
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/list":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"tools": []}}}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(json.dumps(req["params"]) + "\n")
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"content": [{{"type": "text", "text": "{{}}"}}]}}}}) + "\n")
        sys.stdout.flush()
        if name == "computer_click":
            # Stop reading stdin after click so chunk 2 after a short first
            # write genuinely blocks on EAGAIN until session eviction kills us.
            try:
                with socket.create_connection(("127.0.0.1", stall_port), timeout=30) as s:
                    s.recv(16)
            except OSError:
                pass
"#,
        home = h.to_str().unwrap(),
        stall_port = stall_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let secret = "short-write-secret-77";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });

    // Force a real 16-byte short first write for `computer_type` (before the
    // secret or `\n` delimiter), then saturate the remaining pipe capacity so
    // chunk 2 genuinely parks in `Poll::Pending`.
    let pending_probe = crate::computers::first_write_pending_probe(h);
    let seen_pending = pending_probe
        .count
        .load(std::sync::atomic::Ordering::Acquire);
    let hold = crate::computers::install_short_write_hold(h, "computer_type", 16);
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = pending_probe.notify.notified();
            if hold.entered.load(std::sync::atomic::Ordering::Acquire)
                && pending_probe
                    .count
                    .load(std::sync::atomic::Ordering::Acquire)
                    > seen_pending
            {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("chunk 2 after short first write did not hit Poll::Pending");
    assert!(
        crate::computers::cua_session_ready_for_tests(h, "owl")
            .await
            .unwrap(),
        "Cua session should be cached before Stop discards the partial frame"
    );

    // Issue the real Stop RPC while chunk 2 is parked: Stop must cancel
    // immediately (well before 500ms DISPATCH_WRITE_TIMEOUT), never write the
    // rest of the request/delimiter, and discard the MCP session so the partial
    // frame can never be completed.
    let stop_started = std::time::Instant::now();
    let stop_rpc = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.interrupt_stored("alice", "first").await })
    };
    let err = tokio::time::timeout(Duration::from_secs(5), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    let fill_elapsed = stop_started.elapsed();
    assert_eq!(err.code, 5201, "{}", err.message);
    assert!(
        fill_elapsed < Duration::from_millis(350),
        "Stop after short first write must cancel immediately before DISPATCH_WRITE_TIMEOUT, took {fill_elapsed:?}"
    );
    assert!(
        tokio::time::timeout(Duration::from_secs(10), stop_rpc)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    // Verify the MCP session was evicted (closing stdin and killing the child)
    // and that no complete `computer_type` request was ever received.
    assert!(
        !crate::computers::cua_session_ready_for_tests(h, "owl")
            .await
            .unwrap(),
        "partial frame cancelled by Stop must evict the MCP session"
    );
    let log = fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    assert!(
        log.contains("computer_click"),
        "expected click in log: {log}"
    );
    assert!(
        !log.contains("computer_type"),
        "short first write cancelled by Stop must never complete a computer_type frame: {log}"
    );
    assert!(!log.contains(secret));

    runtime.shutdown().await;
}

#[tokio::test]
async fn external_vault_edit_while_pipe_unwritable_prevents_typing() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let (home, runtime, _) = setup();
    let h = home.path();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = listener.local_addr().unwrap().port();
    let cua = h.join("cua-pipe-resume");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

home = {home:?}
gate_port = {gate_port}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
fd = sys.stdin.fileno()
buf = b""
def read_line():
    global buf
    while b"\n" not in buf:
        chunk = os.read(fd, 65536)
        if not chunk:
            return None
        buf += chunk
    line, buf = buf.split(b"\n", 1)
    return line.decode("utf-8", errors="replace")

while True:
    line = read_line()
    if line is None:
        break
    if not line.strip():
        continue
    req = json.loads(line)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{
            "protocolVersion": "2024-11-05",
            "capabilities": {{"tools": {{}}}},
            "serverInfo": {{"name": "pipe-resume", "version": "1"}}
        }}
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/list":
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"tools": []}}}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(json.dumps(req["params"]) + "\n")
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"content": [{{"type": "text", "text": "{{}}"}}]}}}}) + "\n")
        sys.stdout.flush()
        if name == "computer_click":
            # Stop reading stdin until the test signals resume over the
            # handshake socket so the next write genuinely hits EAGAIN
            # (`Poll::Pending`), then resume draining the pipe so the daemon's
            # write future wakes up on writability.
            with socket.create_connection(("127.0.0.1", gate_port), timeout=30) as s:
                s.sendall(b"paused\n")
                s.recv(16)
"#,
        home = h.to_str().unwrap(),
        gate_port = gate_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let secret = "stale-keepassxc-secret-42";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });

    // Saturate the real kernel stdin pipe AFTER `check_policy()` passes for
    // `computer_type` so the first write parks in `Poll::Pending` with 0 bytes
    // sent.
    let pending_probe = crate::computers::first_write_pending_probe(h);
    let seen_pending = pending_probe
        .count
        .load(std::sync::atomic::Ordering::Acquire);
    let hold = crate::computers::install_write_hold_saturating(h, "computer_type");
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = pending_probe.notify.notified();
            if pending_probe
                .count
                .load(std::sync::atomic::Ordering::Acquire)
                > seen_pending
            {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type did not park in Poll::Pending on full pipe");
    assert!(hold.entered.load(std::sync::atomic::Ordering::Acquire));

    // While `computer_type` is waiting for pipe capacity, simulate an external
    // KeePassXC save replacing `vault.kdbx` on disk (without touching Hexbot's
    // in-memory `vault_item_epoch`), then resume the fixture so stdin becomes
    // writable again. The retried write must recheck `file_stamp` and refuse
    // with 4209 before sending a single byte of the old secret.
    let kdbx = h.join("users/alice/vault/vault.kdbx");
    let tmp = h.join("users/alice/vault/vault.kdbx.keepassxc");
    fs::write(&tmp, fs::read(&kdbx).unwrap()).unwrap();
    fs::rename(&tmp, &kdbx).unwrap();
    let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .expect("pipe-resume Cua fixture did not enter pause handshake")
        .unwrap();
    let mut ack = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
        .await
        .expect("pipe-resume Cua fixture did not acknowledge pause")
        .unwrap();
    assert_eq!(&ack, b"paused\n");
    let resumed_at = std::time::Instant::now();
    sock.write_all(b"go\n").await.unwrap();
    drop(sock);

    let err = tokio::time::timeout(Duration::from_secs(5), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    let elapsed = resumed_at.elapsed();
    assert_eq!(err.code, 4209, "{}", err.message);
    assert!(
        elapsed < Duration::from_millis(350),
        "pipe wakeup must reject via rechecked file_stamp before DISPATCH_WRITE_TIMEOUT (500ms), took {elapsed:?}"
    );
    assert!(
        crate::computers::cua_session_ready_for_tests(h, "owl")
            .await
            .unwrap(),
        "clean pre-first-byte file_stamp refusal must keep the Cua session alive"
    );
    runtime.shutdown().await;
    let log = fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    assert!(
        log.contains("computer_click"),
        "expected click in log: {log}"
    );
    assert!(
        !log.contains("computer_type"),
        "KeePassXC edit while waiting for pipe capacity must prevent computer_type: {log}"
    );
    assert!(
        !log.contains(secret),
        "stale secret must never enter stdin after external vault edit: {log}"
    );
}

// Multi-thread flavor: Part 2 artificially holds synchronous `dispatch_critical`
// on an OS thread until the test harness observes contention and replaces
// `vault.kdbx` on disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn external_vault_edit_on_immediately_writable_first_write_prevents_typing() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-immediate-write");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, sys

home = {home:?}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{
            "protocolVersion": "2024-11-05",
            "capabilities": {{"tools": {{}}}},
            "serverInfo": {{"name": "immediate-write", "version": "1"}}
        }}
    elif method == "tools/list":
        result = {{"tools": []}}
    elif method == "tools/call":
        with open(log_path, "a") as f:
            f.write(json.dumps(req["params"]) + "\n")
        result = {{"content": [{{"type": "text", "text": "{{}}"}}]}}
    else:
        result = {{}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
        home = h.to_str().unwrap()
    );
    fs::write(&cua, &script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let secret = "immediate-writable-stale-secret-88";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });

    // Pause `computer_type` AFTER the JSON-RPC payload is serialized and
    // `dispatch_gate` is acquired, on an immediately writable pipe (no
    // saturation). Also hold `s.state` across the check + refusal to prove
    // `check_stop` is lock-free and never blocks on `Live::state` (which
    // SQLite prompt staging may hold). Perform an external KeePassXC-style
    // file replacement right before the first `poll_write`: the pre-write
    // `check_policy` inside `poll_fn` must reject with 4209 and send zero bytes.
    let hold = crate::computers::install_write_hold(h, "computer_type");
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hold.hit.notified();
            if hold.entered.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type did not reach immediately-writable write hold");

    let kdbx = h.join("users/alice/vault/vault.kdbx");
    let tmp = h.join("users/alice/vault/vault.kdbx.keepassxc-fast");
    fs::write(&tmp, fs::read(&kdbx).unwrap()).unwrap();
    fs::rename(&tmp, &kdbx).unwrap();

    // Hold `s.state` on a separate OS thread while the write completes its
    // lock-free check, verifying `check_stop` never waits on `Live::state`.
    let (state_locked_tx, state_locked_rx) = std::sync::mpsc::channel::<()>();
    let (state_release_tx, state_release_rx) = std::sync::mpsc::channel::<()>();
    let s_hold = s.clone();
    let state_holder = std::thread::spawn(move || {
        let _state = s_hold.state.lock().unwrap();
        let _ = state_locked_tx.send(());
        let _ = state_release_rx.recv();
    });
    state_locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("OS thread did not lock Live::state");

    hold.released
        .store(true, std::sync::atomic::Ordering::Release);
    hold.release.notify_waiters();

    let err = tokio::time::timeout(Duration::from_secs(5), filling)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    let _ = state_release_tx.send(());
    state_holder.join().unwrap();
    assert_eq!(err.code, 4209, "{}", err.message);
    assert!(
        crate::computers::cua_session_ready_for_tests(h, "owl")
            .await
            .unwrap(),
        "clean pre-first-byte refusal must preserve the Cua session"
    );
    runtime.shutdown().await;
    let log = fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    assert!(
        log.contains("computer_click"),
        "expected click in log: {log}"
    );
    assert!(
        !log.contains("computer_type"),
        "external edit before immediately-writable first write must prevent computer_type: {log}"
    );
    assert!(
        !log.contains(secret),
        "stale secret must never enter stdin: {log}"
    );

    // Part 2: An external KeePassXC save landing AFTER `check_policy()` #1
    // already passed while waiting on a contended `dispatch_critical` lock
    // (e.g. another conversation's Stop) must trigger a post-contention
    // `file_stamp` recheck and refuse with 4209 without writing a single byte.
    let _ = fs::remove_file(h.join("actions.log"));
    let (home2, runtime2, _) = setup();
    let h2 = home2.path();
    let cua2 = h2.join("cua-crit-contention");
    fs::write(
        &cua2,
        script.replace(h.to_str().unwrap(), h2.to_str().unwrap()),
    )
    .unwrap();
    fs::set_permissions(&cua2, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h2.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua2.display()
        ),
    )
    .unwrap();
    let mut config2 = crate::common::read_config(h2).unwrap();
    config2["computer_use"]["command"] = json!(cua2);
    crate::common::write_config(h2, &config2).unwrap();
    let secret2 = "post-crit-contention-secret-91";
    let login2 = crate::vault::save(
        h2,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret2}),
    )
    .unwrap();
    db::open(h2)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode',?)",
            [json!("smart").to_string()],
        )
        .unwrap();
    open(&runtime2).await;
    let s2 = runtime2.sessions.lock().unwrap()["first"].clone();
    let fill2 = json!({
        "action": "fill",
        "id": login2["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });
    let hold2 = crate::computers::install_write_hold(h2, "computer_type");
    let filling2 = {
        let (runtime2, s2, fill2) = (runtime2.clone(), s2.clone(), fill2.clone());
        tokio::spawn(async move { runtime2.tool(&s2, "hexbot_vault", &fill2).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hold2.hit.notified();
            if hold2.entered.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("part 2 computer_type did not reach write hold");
    // Hold `dispatch_critical(h2)` on a dedicated OS thread before releasing
    // the write hold, so `computer_type` passes `check_policy()` #1 with the
    // OLD stamp and then blocks on `dispatch_critical` contention.
    let (crit_locked_tx, crit_locked_rx) = std::sync::mpsc::channel::<()>();
    let (crit_release_tx, crit_release_rx) = std::sync::mpsc::channel::<()>();
    let h2_owned = h2.to_owned();
    let crit_holder = std::thread::spawn(move || {
        let _crit = crate::computers::dispatch_critical(&h2_owned);
        let _ = crit_locked_tx.send(());
        let _ = crit_release_rx.recv();
    });
    crit_locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("OS thread did not acquire dispatch_critical");
    let crit_probe = crate::computers::critical_contention_probe(h2);
    let seen_crit = crit_probe.count.load(std::sync::atomic::Ordering::Acquire);
    hold2
        .released
        .store(true, std::sync::atomic::Ordering::Release);
    hold2.release.notify_waiters();
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = crit_probe.notify.notified();
            if crit_probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_crit {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type did not hit dispatch_critical contention after check_policy #1");
    // `check_policy()` #1 already passed! Now simulate an external KeePassXC
    // file replacement before releasing `dispatch_critical`.
    let kdbx2 = h2.join("users/alice/vault/vault.kdbx");
    let tmp2 = h2.join("users/alice/vault/vault.kdbx.keepassxc-crit");
    fs::write(&tmp2, fs::read(&kdbx2).unwrap()).unwrap();
    fs::rename(&tmp2, &kdbx2).unwrap();
    let _ = crit_release_tx.send(());
    crit_holder.join().unwrap();

    let err2 = tokio::time::timeout(Duration::from_secs(5), filling2)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err2.code, 4209, "{}", err2.message);
    assert!(
        !err2.message.contains("after the user allowed"),
        "Auto mode refusal should not claim the user allowed it: {}",
        err2.message
    );
    assert!(
        crate::computers::cua_session_ready_for_tests(h2, "owl")
            .await
            .unwrap()
    );
    runtime2.shutdown().await;
    let log2 = fs::read_to_string(h2.join("actions.log")).unwrap_or_default();
    assert!(log2.contains("computer_click"), "{log2}");
    assert!(
        !log2.contains("computer_type") && !log2.contains(secret2),
        "external vault edit during dispatch_critical contention must prevent typing: {log2}"
    );
}

#[tokio::test]
async fn queued_vm_computer_use_action_aborts_when_stopped() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-vm-stop");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, sys

home = {home:?}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "vm-stop", "version": "1"}}}}
    elif method == "tools/list":
        result = {{"tools": []}}
    elif method == "tools/call":
        with open(log_path, "a") as f:
            f.write(req["params"]["name"] + "\n")
        result = {{"content": [{{"type": "text", "text": "{{}}"}}]}}
    else:
        result = {{}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
        home = h.to_str().unwrap()
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    // Warm up the VM Cua MCP session first.
    runtime
        .tool(
            &s,
            "computer_use",
            &json!({"computer": "vm", "action": "click", "coordinate": [10, 10]}),
        )
        .await
        .unwrap();
    let _ = fs::remove_file(h.join("actions.log"));

    // 1. Pause bots while an ordinary VM `computer_use` action is queued on
    //    `dispatch_gate` (after passing its pre-gate pause check): the final
    //    policy check under `dispatch_gate` must refuse with 4302 and write
    //    zero `computer_key`.
    let probe = crate::computers::dispatch_probe(h);
    let paused_acting = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let acting = {
            let (runtime, s) = (runtime.clone(), s.clone());
            tokio::spawn(async move {
                runtime
                    .tool(
                        &s,
                        "computer_use",
                        &json!({"computer": "vm", "action": "key", "keys": "enter"}),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("VM computer_use action did not queue on dispatch_gate for pause test");
        // Simulate Pause bots committing under `dispatch_gate` right before
        // the queued action runs.
        crate::computers::set_paused_for_tests(h, true);
        acting
    };
    let pause_err = tokio::time::timeout(Duration::from_secs(10), paused_acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(pause_err.code, 4302, "{}", pause_err.message);
    assert!(
        !fs::read_to_string(h.join("actions.log"))
            .unwrap_or_default()
            .contains("computer_key"),
        "paused VM computer_use action must never dispatch computer_key"
    );
    crate::computers::call(h, "hexbot.computer.control", &json!({"holder": "bot"}))
        .await
        .unwrap()
        .unwrap();

    // 2. Queue an ordinary VM `computer_use` action behind a held `dispatch_gate`,
    //    then issue the real Stop RPC before releasing the gate: the queued VM
    //    action must abort with 5201 and never dispatch `computer_key`.
    let (acting, stop_rpc) = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let acting = {
            let (runtime, s) = (runtime.clone(), s.clone());
            tokio::spawn(async move {
                runtime
                    .tool(
                        &s,
                        "computer_use",
                        &json!({"computer": "vm", "action": "key", "keys": "enter"}),
                    )
                    .await
            })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("VM computer_use action did not queue on dispatch_gate");
        let seen_stop = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let stop_rpc = {
            let runtime = runtime.clone();
            tokio::spawn(async move { runtime.interrupt_stored("alice", "first").await })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_stop {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("Stop RPC did not reach dispatch_gate");
        (acting, stop_rpc)
    };
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 5201, "{}", err.message);
    assert!(
        tokio::time::timeout(Duration::from_secs(10), stop_rpc)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    let log = fs::read_to_string(h.join("actions.log")).unwrap_or_default();
    assert!(
        !log.contains("computer_key"),
        "stopped VM computer_use action must never dispatch computer_key: {log}"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lockfree_stop_publishes_while_conversation_locks_are_held_and_cancels_vault_commits() {
    use std::os::unix::fs::PermissionsExt;
    let (home, runtime, _) = setup();
    let h = home.path();
    let cua = h.join("cua-lockfree-stop");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, sys

home = {home:?}
args = sys.argv[1:]
if args[:2] == ["runtime", "doctor"]:
    print(json.dumps({{"backends": [{{"backend": "container", "ready": True}}]}}))
    sys.exit(0)
if args[:2] == ["sb", "info"]:
    print(json.dumps({{"name": args[2], "state": "running", "status": "ready"}}))
    sys.exit(0)
if args[:1] != ["mcp"]:
    sys.exit(0)
log_path = os.path.join(home, "actions.log")
for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "lockfree-stop", "version": "1"}}}}
    elif method == "tools/list":
        result = {{"tools": []}}
    elif method == "tools/call":
        with open(log_path, "a") as f:
            f.write(json.dumps(req["params"]) + "\n")
        result = {{"content": [{{"type": "text", "text": "{{}}"}}]}}
    else:
        result = {{}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
        home = h.to_str().unwrap()
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        format!(
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: []\ncomputer_use:\n  command: {}\n",
            cua.display()
        ),
    )
    .unwrap();
    let mut config = crate::common::read_config(h).unwrap();
    config["computer_use"]["command"] = json!(cua);
    crate::common::write_config(h, &config).unwrap();
    let secret = "lockfree-state-secret-11";
    let login = crate::vault::save(
        h,
        "alice",
        &json!({"title":"Example Portal","url":"https://portal.example.test","username":"demo","password":secret}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute_batch(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('approval_mode','\"smart\"');
             UPDATE bots SET is_primary=1 WHERE name='owl';",
        )
        .unwrap();
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let fill = json!({
        "action": "fill",
        "id": login["id"],
        "fields": [{"field": "password", "coordinate": [100, 180]}]
    });

    // 1. Hold `Live::state` on a separate OS thread while `check_policy()`
    //    SUCCEEDS (no vault edit): `check_stop()` actually runs and succeeds
    //    without touching `Live::state` (would deadlock if it acquired `state`).
    let hold = crate::computers::install_write_hold(h, "computer_type");
    let filling = {
        let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
    };
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hold.hit.notified();
            if hold.entered.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_type did not reach write hold");
    let (state_locked_tx, state_locked_rx) = std::sync::mpsc::channel::<()>();
    let (state_release_tx, state_release_rx) = std::sync::mpsc::channel::<()>();
    let s_hold = s.clone();
    let state_holder = std::thread::spawn(move || {
        let _state = s_hold.state.lock().unwrap();
        let _ = state_locked_tx.send(());
        let _ = state_release_rx.recv();
    });
    state_locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("OS thread did not lock Live::state");
    hold.released
        .store(true, std::sync::atomic::Ordering::Release);
    hold.release.notify_waiters();
    tokio::time::timeout(Duration::from_secs(5), filling)
        .await
        .expect("check_stop must not block on held Live::state when policy succeeds")
        .unwrap()
        .unwrap();
    let _ = state_release_tx.send(());
    state_holder.join().unwrap();
    assert!(
        fs::read_to_string(h.join("actions.log"))
            .unwrap_or_default()
            .contains(secret)
    );

    // 2. Queue a fill on `dispatch_gate`, THEN hold BOTH `event_gate` and
    //    `Live::state` (simulating SQLite prompt staging), then issue real Stop
    //    RPC: Stop must publish `stop_pending_atomic` + `stop_intent_epoch_atomic`
    //    BEFORE waiting on `event_gate`/`Live::state`, so releasing
    //    `dispatch_gate` aborts the fill with 5201 BEFORE `event_gate`/`state`
    //    are released and writes ZERO `computer_type`.
    let _ = fs::remove_file(h.join("actions.log"));
    let probe = crate::computers::dispatch_probe(h);
    let (locks_release_tx, conv_holder, status_thread, filling2, stop_rpc) = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let filling2 = {
            let (runtime, s, fill) = (runtime.clone(), s.clone(), fill.clone());
            tokio::spawn(async move { runtime.tool(&s, "hexbot_vault", &fill).await })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("fill2 did not queue on dispatch_gate");
        let (locks_held_tx, locks_held_rx) = std::sync::mpsc::channel::<()>();
        let (locks_release_tx, locks_release_rx) = std::sync::mpsc::channel::<()>();
        let s_locks = s.clone();
        let conv_holder = std::thread::spawn(move || {
            let _eg = s_locks.event_gate.lock().unwrap();
            let _st = s_locks.state.lock().unwrap();
            let _ = locks_held_tx.send(());
            let _ = locks_release_rx.recv();
        });
        locks_held_rx
            .recv_timeout(Duration::from_secs(5))
            .expect("OS thread did not lock event_gate + state");
        // Also park a status/diagnostics caller on `Live::state`: it must drop
        // `self.sessions` BEFORE waiting on `Live::state` so `session.interrupt`
        // can look up the session and publish Stop intent immediately.
        let status_at_state = s.status_before_state.notified();
        tokio::pin!(status_at_state);
        status_at_state.as_mut().enable();
        let runtime_status = runtime.clone();
        let status_thread = std::thread::spawn(move || {
            let _ = runtime_status.status_for_bot("alice", "owl");
            let _ = runtime_status.diagnostic_load();
        });
        tokio::time::timeout(Duration::from_secs(5), status_at_state)
            .await
            .expect("status_for_bot did not reach Live::state boundary");
        let stop_rpc = {
            let runtime = runtime.clone();
            let session_id = s.id.clone();
            tokio::spawn(async move {
                runtime
                    .call(
                        "alice",
                        "session.interrupt",
                        &json!({"session_id": session_id}),
                    )
                    .await
                    .expect("session.interrupt must match runtime RPC")
            })
        };
        // Wait until the real `session.interrupt` RPC publishes lock-free Stop
        // intent while `event_gate` + `state` are still held by the OS thread
        // and `status_for_bot` is waiting on `Live::state`!
        tokio::time::timeout(Duration::from_secs(5), async {
            while s.stop_pending_atomic.load(Ordering::Acquire) == 0 {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect(
            "session.interrupt must publish stop_pending_atomic before waiting on event_gate/state",
        );
        (
            locks_release_tx,
            conv_holder,
            status_thread,
            filling2,
            stop_rpc,
        )
    };
    // `dispatch_gate` is now released while `event_gate` + `state` are STILL
    // held: fill2 must immediately abort with 5201 without typing!
    let err2 = tokio::time::timeout(Duration::from_secs(5), filling2)
        .await
        .expect("queued fill must abort immediately once Stop intent is published")
        .unwrap()
        .unwrap_err();
    assert_eq!(err2.code, 5201, "{}", err2.message);
    assert!(
        !fs::read_to_string(h.join("actions.log"))
            .unwrap_or_default()
            .contains("computer_type"),
        "queued fill must never type while Stop waits on event_gate/state"
    );
    let _ = locks_release_tx.send(());
    conv_holder.join().unwrap();
    status_thread.join().unwrap();
    let stopped_reply = tokio::time::timeout(Duration::from_secs(10), stop_rpc)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert_eq!(stopped_reply["status"], "interrupted");

    // Wait for Scenario 2's `agent_settled` event to clear `interrupted_atomic`
    // before reusing session `s` in Scenario 3.
    let mut ended = s.run_ended.subscribe();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if !s.interrupted_atomic.load(Ordering::Acquire)
                && s.stops_atomic.load(Ordering::Acquire) == 0
                && s.stop_pending_atomic.load(Ordering::Acquire) == 0
            {
                break;
            }
            let _ = ended.changed().await;
        }
    })
    .await
    .expect("previous Stop did not settle before Scenario 3");

    // 3. Vault tool mutation (`update`) preparing on a blocking worker outside
    //    `dispatch_gate` must NOT rename `vault.kdbx` if Stop aborts the tool
    //    before `finish_staged` acquires `dispatch_gate`.
    let stamp_before = crate::vault::file_stamp(h, "alice").unwrap();
    let (updating, stop_rpc2) = {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let updating = {
            let (runtime, s, id) = (runtime.clone(), s.clone(), login["id"].clone());
            tokio::spawn(async move {
                runtime
                    .tool(
                        &s,
                        "hexbot_vault",
                        &json!({"action": "update", "id": id, "title": "Should Not Commit"}),
                    )
                    .await
            })
        };
        // Wait until the blocking worker finishes encrypting the temp file and
        // blocks at `finish_staged`'s `dispatch_gate`.
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("vault update did not reach finish_staged dispatch_gate");
        let seen_stop = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let stop_rpc2 = {
            let runtime = runtime.clone();
            tokio::spawn(async move { runtime.interrupt_stored("alice", "first").await })
        };
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen_stop {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("Stop RPC did not reach dispatch_gate");
        // Simulate Stop aborting the awaiting tool task while the blocking
        // worker is still waiting for `dispatch_gate`.
        updating.abort();
        (updating, stop_rpc2)
    };
    let _ = updating.await;
    assert!(
        tokio::time::timeout(Duration::from_secs(10), stop_rpc2)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    // Once Stop finishes (which joined the `dispatch_gate` barrier), the
    // aborted worker must have seen Stop and skipped the rename.
    assert_eq!(
        crate::vault::file_stamp(h, "alice").unwrap(),
        stamp_before,
        "aborted vault mutation must not rename vault.kdbx after Stop"
    );
    let found = crate::vault::find(h, "alice", login["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        found["title"], "Example Portal",
        "aborted vault update must leave the original title intact"
    );

    runtime.shutdown().await;
}

#[tokio::test]
async fn idle_stop_followed_by_steer_re_enables_lockfree_computer_tools() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    // Mirror Pi: an idle `abort` sends a success response with NO
    // `agent_settled` event, and a subsequent `steer` starts a fresh run.
    let pi_path = h.join("pi.cjs");
    let script = fs::read_to_string(&pi_path).unwrap().replace(
        "if(c.type==='abort')emit({type:'agent_settled'});",
        "if(c.type==='steer'){emit({type:'agent_start'});}",
    );
    fs::write(&pi_path, script).unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();

    // Idle Stop leaves `interrupted` + `interrupted_atomic` set because no
    // `agent_settled` arrives.
    runtime
        .call("alice", "session.interrupt", &json!({"session_id": id}))
        .await
        .unwrap()
        .unwrap();
    assert!(s.state.lock().unwrap().interrupted);
    assert!(s.interrupted_atomic.load(Ordering::Acquire));

    // Steering from idle clears BOTH `State::interrupted` AND `interrupted_atomic`,
    // so lock-free Stop checks inside computer/vault tools succeed on the new turn.
    runtime
        .call(
            "alice",
            "session.steer",
            &json!({"session_id": id, "text": "continue"}),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(!s.state.lock().unwrap().interrupted);
    assert!(
        !s.interrupted_atomic.load(Ordering::Acquire),
        "idle Stop followed by steer must clear interrupted_atomic"
    );
    let epoch = s.stop_epoch_atomic.load(Ordering::Acquire);
    let intent_epoch = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    assert!(
        !s.is_stopped_lockfree(epoch, intent_epoch, None),
        "new steered turn after idle Stop must not appear stopped to computer tools"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_generation_fence_blocks_stale_turn_and_delayed_stop_skips_newer_generation() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-bot")
        .await
        .unwrap();
    let closed = Arc::new(AtomicBool::new(false));
    let fence = Arc::new(crate::rooms::RoomFence::new(1, closed));

    // 1. Forward race: a room turn (gen 1) waits on the session open lock while
    //    Room Stop advances `RoomFence` (1 -> 2); releasing the open lock must
    //    reject the stale turn before submitting any prompt to Pi.
    let stale_run = {
        let open_lock = runtime.open_lock("room-bot");
        let _held = open_lock.lock().await;
        let runtime = runtime.clone();
        let fence_run = fence.clone();
        let handle = tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-bot",
                    "stale prompt",
                    crate::runtime::RoomTurnCheck {
                        generation: 1,
                        fence: fence_run,
                    },
                )
                .await
        });
        tokio::task::yield_now().await;
        assert_eq!(fence.advance_stopped(h), 2);
        handle
    };
    let err = tokio::time::timeout(Duration::from_secs(5), stale_run)
        .await
        .expect("stale room turn did not finish")
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 5200, "{}", err.message);
    let s = runtime.sessions.lock().unwrap()["room-bot"].clone();
    assert!(
        !s.state.lock().unwrap().busy,
        "stale room turn must not start Pi after Stop"
    );
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 0);

    // 2. Reverse race & immediate RoomFence visibility: resume the room (gen 2)
    //    and start running (`"wait"`). A delayed Stop for gen 1 (`stopped_before = 2`)
    //    must NOT interrupt gen 2, AND delayed reconciliation after a generation
    //    moves on must drop `stop_pending_atomic` without claiming Stop.
    fence.resume();
    let run2 = {
        let runtime = runtime.clone();
        let fence_run = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-bot",
                    "wait",
                    crate::runtime::RoomTurnCheck {
                        generation: 2,
                        fence: fence_run,
                    },
                )
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while s.room_generation_atomic.load(Ordering::Acquire) != 2 {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("generation 2 turn did not enter Pi");
    let epoch = s.stop_epoch_atomic.load(Ordering::Acquire);
    let before_intent = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    assert!(!s.is_stopped_lockfree(epoch, before_intent, None));

    // Delayed Stop targeting `< 2` skips active gen 2.
    runtime
        .interrupt_many_stored_before("alice", &["room-bot".into()], 2)
        .await
        .unwrap();
    assert_eq!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire),
        before_intent,
        "delayed Stop targeting generation < 2 must not interrupt active generation 2"
    );
    // Simulate a pending Stop whose old generation settled/advanced before
    // reconciliation ran: `reconcile_with_critical_before(Some(2))` must clear
    // `stop_pending_atomic` WITHOUT claiming Stop or bumping `stop_epoch`.
    s.stop_pending_atomic.fetch_add(1, Ordering::AcqRel);
    assert!(
        StopGuard::reconcile_with_critical_before(&s, h, Some(2))
            .unwrap()
            .is_none(),
        "stale room Stop reconciliation must skip claiming Stop for active gen 2"
    );
    assert_eq!(s.stop_pending_atomic.load(Ordering::Acquire), 0);
    assert_eq!(s.stop_epoch_atomic.load(Ordering::Acquire), epoch);
    assert!(s.state.lock().unwrap().busy);

    // 3. Immediate fence stop: bumping `RoomFence` (2 -> 3) immediately flips
    //    `is_stopped_lockfree` to `true` even BEFORE `interrupt_many_stored_before`
    //    runs, closing the SQLite-read window against VM commands/fills.
    assert_eq!(fence.advance_stopped(h), 3);
    assert!(
        s.is_stopped_lockfree(epoch, before_intent, None),
        "bumping RoomFence must immediately stop lock-free tool checks before SQLite reads"
    );
    runtime
        .interrupt_many_stored_before("alice", &["room-bot".into()], 3)
        .await
        .unwrap();
    assert!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire) > before_intent,
        "Stop targeting generation < 3 must interrupt active generation 2"
    );
    let _ = tokio::time::timeout(Duration::from_secs(5), run2)
        .await
        .expect("generation 2 turn did not settle after Stop");

    // 4. `close_one` must not hold daemon-wide `dispatch_gate` while waiting on
    //    a session's `event_gate`/`Live::state`, so Stop on another session can
    //    still complete its `dispatch_gate` barrier immediately.
    let _other_id = open(&runtime).await;
    let (locks_tx, locks_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    let s_room = s.clone();
    let holder = std::thread::spawn(move || {
        let _eg = s_room.event_gate.lock().unwrap();
        let _st = s_room.state.lock().unwrap();
        let _ = locks_tx.send(());
        let _ = release_rx.recv();
    });
    locks_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("holder did not lock room session state");
    let closing = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.close_stored("alice", "room-bot").await })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while !s.closed_atomic.load(Ordering::Acquire) {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("close_one must publish closed_atomic before waiting on event_gate/state");
    // While `close_one` is blocked on `room-bot`'s `event_gate`/`state`,
    // Stop on unrelated session `"first"` must pass `dispatch_gate` and return!
    assert!(
        tokio::time::timeout(
            Duration::from_secs(5),
            runtime.interrupt_stored("alice", "first"),
        )
        .await
        .expect("close_one blocked on one session's state must not delay Stop on another session")
        .unwrap()
    );
    let _ = release_tx.send(());
    holder.join().unwrap();
    assert!(
        tokio::time::timeout(Duration::from_secs(5), closing)
            .await
            .unwrap()
            .unwrap()
            .unwrap()
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_stop_reaches_background_result_turn_and_skips_newer_background_turn() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    let engine = Arc::new(crate::rooms::RoomEngine::new(
        h.to_owned(),
        runtime.clone(),
        hub.clone(),
    ));
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Desk", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-bg"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-bg")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-bg"].clone();

    // 1. A background result (`return_result`, submitted with `room_turn: None`)
    //    starting a turn on an idle room session must tag `room_generation_atomic`
    //    with the room's shared fence generation so `RoomEngine::stop` aborts Pi
    //    and immediately flips lock-free tool checks to stopped.
    runtime
        .return_result("alice", "owl", "room-bg", "wait", None)
        .await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !s.state.lock().unwrap().busy || s.room_generation_atomic.load(Ordering::Acquire) == 0
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("background result turn did not start on room session");
    let gen1 = s.room_generation_atomic.load(Ordering::Acquire);
    assert_eq!(gen1, 1);
    let epoch1 = s.stop_epoch_atomic.load(Ordering::Acquire);
    let intent1 = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    assert!(!s.is_stopped_lockfree(epoch1, intent1, None));

    engine.stop("alice", &room_id).await.unwrap();
    assert!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire) > intent1,
        "RoomEngine::stop must interrupt an active background-result turn on a room session"
    );
    assert!(
        s.is_stopped_lockfree(epoch1, intent1, None),
        "RoomEngine::stop must fence computer tools for the background-result turn"
    );
    let mut ended = s.run_ended.subscribe();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let idle = !s.state.lock().unwrap().busy
                && s.room_generation_atomic.load(Ordering::Acquire) == 0
                && !s.interrupted_atomic.load(Ordering::Acquire)
                && s.stops_atomic.load(Ordering::Acquire) == 0
                && s.stop_pending_atomic.load(Ordering::Acquire) == 0;
            if idle {
                break;
            }
            let _ = ended.changed().await;
        }
    })
    .await
    .expect("background-result turn did not settle after RoomEngine::stop");

    // 2. A newer background-result turn admitted AFTER the earlier Stop receives
    //    generation 2: it runs normally (not falsely stopped by the earlier Stop),
    //    is skipped by a delayed Stop targeting `< 2`, and is stopped by a fresh
    //    `RoomEngine::stop` (which advances `2 -> 3`).
    runtime
        .return_result("alice", "owl", "room-bg", "wait", None)
        .await;
    tokio::time::timeout(Duration::from_secs(5), async {
        while !s.state.lock().unwrap().busy || s.room_generation_atomic.load(Ordering::Acquire) != 2
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("second background result turn did not tag generation 2");
    let epoch2 = s.stop_epoch_atomic.load(Ordering::Acquire);
    let intent2 = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    assert!(
        !s.is_stopped_lockfree(epoch2, intent2, None),
        "background result admitted after a prior Stop must not appear stopped"
    );
    runtime
        .interrupt_many_stored_before("alice", &["room-bg".into()], 2)
        .await
        .unwrap();
    assert_eq!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire),
        intent2,
        "delayed Stop targeting generation < 2 must skip newer background turn"
    );
    engine.stop("alice", &room_id).await.unwrap();
    assert!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire) > intent2,
        "fresh RoomEngine::stop must stop the newer background turn"
    );
    engine.shutdown().await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn partial_agent_settled_preserves_room_generation_until_end_turn() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    stop_tests::install_stop_pi(h);
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Desk", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-partial"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-partial")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-partial"].clone();
    let fence = crate::rooms::fence_for(h, &room_id);
    assert_eq!(fence.advance_stopped(h), 2);
    fence.resume();

    // Wait until Pi has projected the first input. A pending display entry
    // would keep the turn busy on its own and mask a premature settlement.
    let mut events = hub.subscribe();
    let run = {
        let runtime = runtime.clone();
        let fence = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-partial",
                    "wait",
                    crate::runtime::RoomTurnCheck {
                        generation: 2,
                        fence,
                    },
                )
                .await
        })
    };
    stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "prompt ready").await;
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 2);
    assert!(s.state.lock().unwrap().busy);
    assert!(s.state.lock().unwrap().display.is_empty());

    // 1. Start a second prompt before the first settles. Without a started
    //    preflight Pi would be continuing the first prompt, sharing its settlement.
    runtime.event(&s, json!({"type": "agent_end"})).unwrap();
    runtime
        .event(
            &s,
            json!({"type":"hexbot_input_preflight","intent":"second","disposition":"started"}),
        )
        .unwrap();
    runtime.event(&s, json!({"type": "agent_start"})).unwrap();
    runtime.event(&s, json!({"type": "agent_settled"})).unwrap();
    assert!(s.state.lock().unwrap().busy);
    assert_eq!(
        s.room_generation_atomic.load(Ordering::Acquire),
        2,
        "!latest early return in agent_settled must not clear room_generation_atomic"
    );

    // 2. `!state.display.is_empty()` early return in `agent_settled`: queue a
    //    pending display entry (simulating an unprojected follow-up), then close
    //    turn 2 with `agent_end` + `agent_settled`. The turn stays busy and MUST
    //    still keep generation 2 so Room Stop reaches it.
    s.state.lock().unwrap().display.push_back("normal".into());
    runtime.event(&s, json!({"type": "agent_end"})).unwrap();
    runtime.event(&s, json!({"type": "agent_settled"})).unwrap();
    assert!(s.state.lock().unwrap().busy);
    assert_eq!(
        s.room_generation_atomic.load(Ordering::Acquire),
        2,
        "!state.display.is_empty() early return in agent_settled must not clear room_generation_atomic"
    );
    let epoch = s.stop_epoch_atomic.load(Ordering::Acquire);
    let before_intent = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    // Bumping the fence immediately stops tool dispatch AND Room Stop reaches
    // the still-busy turn.
    assert_eq!(fence.advance_stopped(h), 3);
    assert!(s.is_stopped_lockfree(epoch, before_intent, None));
    // Clear the synthetic pending display entry before issuing Stop so Pi's
    // abort settlement reaches `end_turn()` and finishes cleanly.
    s.state.lock().unwrap().display.clear();
    runtime
        .interrupt_many_stored_before("alice", &["room-partial".into()], 3)
        .await
        .unwrap();
    assert!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire) > before_intent,
        "Room Stop must still reach a room turn after partial agent_settled early returns"
    );
    let _ = tokio::time::timeout(Duration::from_secs(5), run)
        .await
        .expect("room turn did not settle after Stop");
    assert!(
        !s.state.lock().unwrap().busy && s.room_generation_atomic.load(Ordering::Acquire) == 0,
        "end_turn must clear room_generation_atomic once the turn actually settles"
    );
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_stop_cancels_idle_message_bot_delivery_and_delayed_stop_keeps_newer_delivery() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    let engine = Arc::new(crate::rooms::RoomEngine::new(
        h.to_owned(),
        runtime.clone(),
        hub.clone(),
    ));
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,display_name,owner_id,is_primary) VALUES('fox','Fox','alice',0)",
            [],
        )
        .unwrap();
    for bot in ["owl", "fox"] {
        fs::create_dir_all(h.join("profiles").join(bot)).unwrap();
        fs::write(
            h.join("profiles").join(bot).join("config.yaml"),
            "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets:\n    - hexbot\n",
        )
        .unwrap();
    }
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Desk", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-msg"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-msg")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-msg"].clone();
    // Session `room-msg` is idle (`room_generation_atomic == 0`, `busy == false`)
    // when a `message_bot(wait: false)` background delivery is in flight.
    let sent1 = runtime
        .tool(
            &s,
            "message_bot",
            &json!({"to": "fox", "text": "wait", "wait": false}),
        )
        .await
        .unwrap();
    assert_eq!(sent1["status"], "sent");
    let handle1 = {
        let deliveries = s.room_deliveries.lock().unwrap();
        assert_eq!(deliveries.len(), 1);
        assert_eq!(deliveries[0].0, 1);
        deliveries[0].1.clone()
    };
    assert!(!handle1.is_finished());
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 0);

    // 1. `RoomEngine::stop` advances generation 1 -> 2 and MUST abort the
    //    gen-1 `message_bot` delivery even though `room-msg` is idle (gen 0).
    engine.stop("alice", &room_id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !handle1.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("RoomEngine::stop must cancel an idle room session's background message_bot delivery");
    assert!(s.room_deliveries.lock().unwrap().is_empty());

    // Any reply already handed off to `return_result` for stopped gen 1 MUST
    // be refused instead of starting a new turn under generation 2.
    runtime
        .return_result_with_room_gen("alice", "owl", "room-msg", "wait", None, Some(1))
        .await;
    assert!(
        !s.state.lock().unwrap().busy && s.room_generation_atomic.load(Ordering::Acquire) == 0,
        "return_result for a stopped room generation must be dropped"
    );

    // 2. A newer `message_bot(wait: false)` delivery started under generation 2
    //    MUST NOT be cancelled by a delayed Stop targeting `< 2`, and MUST be
    //    cancelled by a fresh `RoomEngine::stop` (2 -> 3).
    let sent2 = runtime
        .tool(
            &s,
            "message_bot",
            &json!({"to": "fox", "text": "wait", "wait": false}),
        )
        .await
        .unwrap();
    assert_eq!(sent2["status"], "sent");
    let handle2 = {
        let deliveries = s.room_deliveries.lock().unwrap();
        assert_eq!(deliveries.len(), 1);
        assert_eq!(deliveries[0].0, 2);
        deliveries[0].1.clone()
    };
    assert!(!handle2.is_finished());
    runtime
        .interrupt_many_stored_before("alice", &["room-msg".into()], 2)
        .await
        .unwrap();
    assert!(
        !handle2.is_finished() && s.room_deliveries.lock().unwrap().len() == 1,
        "delayed Stop targeting generation < 2 must leave a generation 2 delivery running"
    );

    engine.stop("alice", &room_id).await.unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        while !handle2.is_finished() {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("fresh RoomEngine::stop must cancel the generation 2 delivery");
    engine.shutdown().await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn late_started_event_restores_room_generation_for_room_stop() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    let pi_script = h.join("pi.cjs");
    let patched = fs::read_to_string(&pi_script).unwrap().replace(
        "emit({type:'response',id:c.id,command:c.type,success:true,data:{}});",
        "emit({type:'response',id:c.id,command:c.type,success:true,data:c.type==='clear_queue'?{steering:[],followUp:[]}:{}});",
    );
    fs::write(&pi_script, patched).unwrap();
    let engine = Arc::new(crate::rooms::RoomEngine::new(
        h.to_owned(),
        runtime.clone(),
        hub.clone(),
    ));
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Desk", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-late"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-late")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-late"].clone();
    let fence = crate::rooms::fence_for(h, &room_id);

    // 1. Start a gen-1 turn on `room-late`, then queue a follow-up input during
    //    that active gen-1 turn so `PendingInput.room_generation == 1`.
    let run1 = {
        let runtime = runtime.clone();
        let fence = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-late",
                    "wait",
                    crate::runtime::RoomTurnCheck {
                        generation: 1,
                        fence,
                    },
                )
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), async {
        while s.room_generation_atomic.load(Ordering::Acquire) != 1 || !s.state.lock().unwrap().busy
        {
            tokio::task::yield_now().await;
        }
    })
    .await
    .expect("gen 1 turn did not become busy");

    // Prove queued follow-up admission on the active gen-1 run via
    // `try_input_tagged` captures `room_generation == 1`.
    let stop_epoch_gen1 = s.state.lock().unwrap().stop_epoch;
    let followup_intent = "late-followup-intent".to_owned();
    let followup_cmd =
        json!({"type": "prompt", "message": "wait", "streamingBehavior": "followUp"});
    let (_reply, tagged_gen) = s
        .try_input_tagged(h, &followup_cmd, &followup_intent, false, None, None)
        .map_err(InputTagError::into_error)
        .unwrap();
    assert_eq!(tagged_gen, 1);

    // 2. First Room Stop bumps fence 1 -> 2 and settles the old gen-1 run,
    //    causing `end_turn` to clear `room_generation_atomic` to 0 while the
    //    session stays live in `runtime.sessions`.
    engine.stop("alice", &room_id).await.unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), run1)
        .await
        .expect("gen 1 turn did not settle after first Stop");
    let wait_idle = || {
        tokio::time::timeout(Duration::from_secs(5), async {
            let mut ended = s.run_ended.subscribe();
            loop {
                let idle = {
                    let state = s.state.lock().unwrap();
                    !state.busy
                        && !state.recovering
                        && s.room_generation_atomic.load(Ordering::Acquire) == 0
                        && s.stops_atomic.load(Ordering::Acquire) == 0
                        && s.stop_pending_atomic.load(Ordering::Acquire) == 0
                };
                if idle {
                    break;
                }
                ended.changed().await.unwrap();
            }
        })
    };
    wait_idle()
        .await
        .expect("session did not settle idle after first Stop");
    assert!(runtime.sessions.lock().unwrap().contains_key("room-late"));

    // Pi projects a started input before its abort settles. Hold the fixture's
    // reply until we have supplied that projection for each synthetic start.
    let hold = h.join("hold-abort");
    fs::write(&hold, "").unwrap();
    let mut events = hub.subscribe();
    let mut project_then_release = async || {
        stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "abort waiting").await;
        runtime
            .event(
                &s,
                json!({"type": "message_end", "message": {"role": "user", "content": "wait"}}),
            )
            .unwrap();
        Runtime::command(&s, json!({"type":"release_abort"}))
            .await
            .unwrap();
    };

    // 3. Now a late `"started"` event arrives for the ALREADY-STOPPED pre-Stop
    //    follow-up input (admitted under `stop_epoch_gen1` with `room_generation == 1`,
    //    while fence is already at 2 and the first StopGuard has finished):
    //    `accept_input` MUST restore `room_generation_atomic` to `1`, mark the
    //    session interrupted, claim cancellation immediately (so Pi aborts
    //    without burning model time or waiting for a second Stop), and settle idle.
    s.state.lock().unwrap().inputs.push_back(PendingInput {
        intent: followup_intent.clone(),
        in_pi: true,
        queued: false,
        stop_epoch: stop_epoch_gen1,
        room_generation: tagged_gen,
        preflight: false,
        replaying: false,
        answered: None,
        command: followup_cmd.clone(),
        display: "hidden".into(),
        chain: Chain::default(),
    });
    let epoch_before = s.stop_epoch_atomic.load(Ordering::Acquire);
    let intent_before = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    {
        let _gate = s.event_gate.lock().unwrap();
        runtime
            .accept_input(
                &s,
                &json!({"intent": followup_intent, "disposition": "started"}),
            )
            .unwrap();
        assert_eq!(
            s.room_generation_atomic.load(Ordering::Acquire),
            1,
            "late started event must restore the input's admitted room generation (1), not 0 or 2"
        );
        assert!(
            s.state.lock().unwrap().interrupted,
            "late started event for an already-stopped room generation must immediately mark interrupted"
        );
        assert!(
            s.stops_atomic.load(Ordering::Acquire) > 0,
            "late started event for an already-stopped room generation must immediately claim StopGuard"
        );
        assert!(
            s.is_stopped_lockfree(epoch_before, intent_before, None),
            "restored pre-Stop generation (1) must stay stopped against fence generation 2"
        );
    }
    project_then_release().await;
    wait_idle()
        .await
        .expect("auto-claimed StopGuard for stale late started event did not settle Pi idle");
    assert!(!s.state.lock().unwrap().closed);
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 0);

    // 4. Concurrent mid-`accept_input` Room Stop race:
    //    `fence` is live at gen 2 and `room_generation_atomic == 0` when
    //    `accept_input` begins; a real `RoomEngine::stop` advances `fence`
    //    2 -> 3, observes `room_generation_atomic == 0`, skips this session,
    //    and RETURNS before `accept_input` enters `dispatch_critical`. Because
    //    `accept_input` restores the generation AND checks the fence in the
    //    SAME `dispatch_critical` section, it MUST still detect `stale_room_gen`,
    //    claim `StopGuard`, and abort Pi immediately instead of leaving it busy.
    fence.resume();
    let stop_epoch_race = s.state.lock().unwrap().stop_epoch;
    let race_intent = "late-race-gen2-intent".to_owned();
    s.state.lock().unwrap().inputs.push_back(PendingInput {
        intent: race_intent.clone(),
        in_pi: true,
        queued: false,
        stop_epoch: stop_epoch_race,
        room_generation: 2,
        preflight: false,
        replaying: false,
        answered: None,
        command: followup_cmd.clone(),
        display: "hidden".into(),
        chain: Chain::default(),
    });
    let (arrived_tx, arrived_rx) = std::sync::mpsc::channel::<()>();
    let (release_tx, release_rx) = std::sync::mpsc::channel::<()>();
    *s.before_accept_critical.lock().unwrap() = Some(Box::new(move || {
        let _ = arrived_tx.send(());
        let _ = release_rx.recv();
    }));
    let accept_race = {
        let runtime = runtime.clone();
        let s = s.clone();
        let race_intent = race_intent.clone();
        tokio::task::spawn_blocking(move || {
            let _gate = s.event_gate.lock().unwrap();
            runtime
                .accept_input(
                    &s,
                    &json!({"intent": race_intent, "disposition": "started"}),
                )
                .unwrap();
        })
    };
    arrived_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("accept_input did not reach before_accept_critical hook");
    // While `accept_input` is paused right before `dispatch_critical`, a real
    // `RoomEngine::stop` advances fence 2 -> 3, sees `room_generation_atomic == 0`,
    // skips `s` (so `stops_atomic` stays 0), and returns cleanly!
    engine.stop("alice", &room_id).await.unwrap();
    assert_eq!(fence.current_generation(), 3);
    assert_eq!(
        s.stops_atomic.load(Ordering::Acquire),
        0,
        "RoomEngine::stop must have observed active_gen == 0 and skipped s"
    );
    let _ = release_tx.send(());
    tokio::time::timeout(Duration::from_secs(5), accept_race)
        .await
        .unwrap()
        .unwrap();
    project_then_release().await;
    fs::remove_file(hold).unwrap();
    wait_idle()
        .await
        .expect("concurrent Room Stop during accept_input did not auto-abort Pi idle");
    assert!(!s.state.lock().unwrap().closed);
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 0);

    // 5. Conversely, when a late `"started"` event arrives for a STILL-LIVE
    //    room generation (gen 3, after `fence.resume()` and an earlier settlement
    //    cleared `room_generation_atomic` to 0), `accept_input` restores
    //    `room_generation_atomic == 3` WITHOUT aborting it, so it runs cleanly
    //    and a subsequent Room Stop (3 -> 4) reaches it.
    fence.resume();
    let stop_epoch_gen3 = s.state.lock().unwrap().stop_epoch;
    let live_intent = "late-live-gen3-intent".to_owned();
    s.state.lock().unwrap().inputs.push_back(PendingInput {
        intent: live_intent.clone(),
        in_pi: true,
        queued: false,
        stop_epoch: stop_epoch_gen3,
        room_generation: 3,
        preflight: false,
        replaying: false,
        answered: None,
        command: followup_cmd,
        display: "hidden".into(),
        chain: Chain::default(),
    });
    let intent_before_live = s.stop_intent_epoch_atomic.load(Ordering::Acquire);
    {
        let _gate = s.event_gate.lock().unwrap();
        runtime
            .accept_input(
                &s,
                &json!({"intent": live_intent, "disposition": "started"}),
            )
            .unwrap();
    }
    assert!(s.state.lock().unwrap().busy);
    assert!(!s.state.lock().unwrap().interrupted);
    assert_eq!(
        s.room_generation_atomic.load(Ordering::Acquire),
        3,
        "late started event for live gen 3 must restore room_generation_atomic == 3"
    );
    engine.stop("alice", &room_id).await.unwrap();
    assert!(
        s.stop_intent_epoch_atomic.load(Ordering::Acquire) > intent_before_live,
        "subsequent RoomEngine::stop must reach the busy gen-3 run restored by late started event"
    );
    engine.shutdown().await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn submit_admitted_retries_stop_pending_and_rejects_stale_room_reply_cleanly() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    stop_tests::install_queue_pi(h, false);
    let engine = Arc::new(crate::rooms::RoomEngine::new(
        h.to_owned(),
        runtime.clone(),
        hub.clone(),
    ));
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "RetryRoom", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-retry"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-retry")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-retry"].clone();
    let fence = crate::rooms::fence_for(h, &room_id);
    let _ = s.room_fence.set(fence.clone());
    // Advance room fence from 1 -> 2, then resume gen 2.
    engine.stop("alice", &room_id).await.unwrap();
    assert_eq!(fence.current_generation(), 2);
    fence.resume();

    // 1. Stale background reply (gen 1) on an idle room session with existing
    //    `state.output` MUST be rejected BEFORE clearing `state.output` or
    //    signaling `settled` or staging any prompt intent.
    s.state.lock().unwrap().output = "kept output".into();
    let mut settled = s.settled.subscribe();
    let _ = settled.borrow_and_update();
    runtime
        .return_result_with_room_gen(
            "alice",
            "owl",
            "room-retry",
            "stale gen1 idle reply",
            None,
            Some(1),
        )
        .await;
    assert_eq!(s.state.lock().unwrap().output, "kept output");
    assert!(
        !settled.has_changed().unwrap(),
        "stale gen 1 reply must not spuriously signal settled"
    );
    let stale_intents: i64 = store::open(h)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM native_prompt_intents WHERE session_id='room-retry' AND text='stale gen1 idle reply'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(stale_intents, 0);

    // 2. Live background reply (gen 2) hitting `InputTagError::StopPending`
    //    inside `try_input_tagged` MUST retry once the pending Stop clears
    //    instead of silently dropping the reply.
    let (crit_locked_tx, crit_locked_rx) = std::sync::mpsc::channel::<()>();
    let (crit_release_tx, crit_release_rx) = std::sync::mpsc::channel::<()>();
    let h_crit = h.to_owned();
    let crit_holder = std::thread::spawn(move || {
        let _crit = crate::computers::dispatch_critical(&h_crit);
        let _ = crit_locked_tx.send(());
        let _ = crit_release_rx.recv();
    });
    crit_locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("crit holder did not lock dispatch_critical");
    let entered_tag = s.tagging_critical.notified();
    tokio::pin!(entered_tag);
    entered_tag.as_mut().enable();
    let mut events = hub.subscribe();
    let deliver = {
        let runtime = runtime.clone();
        tokio::spawn(async move {
            runtime
                .return_result_with_room_gen(
                    "alice",
                    "owl",
                    "room-retry",
                    "live gen2 retry reply",
                    None,
                    Some(2),
                )
                .await;
        })
    };
    tokio::time::timeout(Duration::from_secs(5), entered_tag)
        .await
        .expect("submit_admitted did not enter try_input_tagged");
    // Inject pending Stop before releasing `dispatch_critical`: `try_input_tagged`
    // returns `InputTagError::StopPending`, so `submit_admitted` rejects its
    // staged intent, keeps state unmutated, and waits on `run_ended`.
    s.stop_pending_atomic.fetch_add(1, Ordering::AcqRel);
    s.stop_intent_epoch_atomic.fetch_add(1, Ordering::AcqRel);
    let _ = crit_release_tx.send(());
    crit_holder.join().unwrap();
    {
        let _gate = s.event_gate.lock().unwrap();
        let state = s.state.lock().unwrap();
        assert!(
            !state.busy,
            "StopPending retry must leave idle session unmutated"
        );
        assert_eq!(state.output, "kept output");
    }
    // Clear the pending Stop and signal `run_ended`: the live gen-2 reply must
    // retry and project in Pi with `room_generation_atomic == 2`.
    s.stop_pending_atomic.fetch_sub(1, Ordering::AcqRel);
    s.run_ended.send_modify(|v| *v += 1);
    tokio::time::timeout(Duration::from_secs(5), deliver)
        .await
        .unwrap()
        .unwrap();
    stop_tests::stop_event(&mut events, |e| {
        e["payload"]["text"] == "projected live gen2 retry reply"
    })
    .await;
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 2);
    Runtime::command(&s, json!({"type": "finish_run"}))
        .await
        .unwrap();
    engine.shutdown().await;
    runtime.shutdown().await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn room_stop_discards_queued_background_reply_and_keeps_live_replay_retryable() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    stop_tests::install_queue_pi(h, false);
    let engine = Arc::new(crate::rooms::RoomEngine::new(
        h.to_owned(),
        runtime.clone(),
        hub.clone(),
    ));
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Desk", "members": ["owl"]}),
    )
    .unwrap()
    .unwrap()["room"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO room_sessions(room_id,bot,stored_session_id,live_session_id) VALUES(?,?,?,NULL)",
            rusqlite::params![room_id, "owl", "room-q"],
        )
        .unwrap();
    let _live_id = runtime
        .ensure_hidden("alice", "owl", "room-q")
        .await
        .unwrap();
    let s = runtime.sessions.lock().unwrap()["room-q"].clone();
    let fence = crate::rooms::fence_for(h, &room_id);
    let mut events = hub.subscribe();

    // 1. A background reply queued in Pi while a room turn (gen 1) is busy
    //    must be DISCARDED (never replayed as gen 2) after `RoomEngine::stop`.
    let run1 = {
        let runtime = runtime.clone();
        let fence = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-q",
                    "gen1 prompt",
                    crate::runtime::RoomTurnCheck {
                        generation: 1,
                        fence,
                    },
                )
                .await
        })
    };
    stop_tests::stop_event(&mut events, |e| {
        e["payload"]["text"] == "projected gen1 prompt"
    })
    .await;
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 1);

    runtime
        .return_result_with_room_gen("alice", "owl", "room-q", "stale gen1 reply", None, Some(1))
        .await;
    {
        let state = s.state.lock().unwrap();
        assert!(
            state.inputs.iter().any(|i| i.queued
                && i.room_generation == 1
                && i.command["message"] == "stale gen1 reply"),
            "gen 1 follow-up must be queued in Pi with room_generation == 1"
        );
    }

    let stop1 = {
        let engine = engine.clone();
        let room_id = room_id.clone();
        tokio::spawn(async move { engine.stop("alice", &room_id).await })
    };
    stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "abort waiting").await;
    assert!(fence.current_generation() >= 2);
    Runtime::command(&s, json!({"type": "release_abort"}))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), stop1)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), run1)
        .await
        .unwrap();
    let mut ended = s.run_ended.subscribe();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let _ = ended.borrow_and_update();
            let done = {
                let state = s.state.lock().unwrap();
                !state.recovering && !state.busy && state.stops == 0
            };
            if done {
                break;
            }
            let _ = ended.changed().await;
        }
    })
    .await
    .expect("recovery did not finish after RoomEngine::stop");
    {
        let state = s.state.lock().unwrap();
        assert!(
            !state.closed,
            "discarding stale room reply must keep Pi open"
        );
        assert!(!state.busy, "stale gen 1 reply must not start a new run");
        assert!(state.inputs.is_empty(), "stale gen 1 reply must be removed");
    }
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 0);
    let commands = fs::read_to_string(h.join("commands.jsonl")).unwrap_or_default();
    assert_eq!(
        commands.matches("stale gen1 reply").count(),
        1,
        "stale gen 1 reply must only appear at initial enqueue and never be replayed after Room Stop: {commands}"
    );
    let remaining_intents: i64 = store::open(h)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM native_prompt_intents WHERE session_id='room-q' AND text='stale gen1 reply'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(
        remaining_intents, 0,
        "dropped stale room reply must reject its staged prompt intent"
    );

    // 2. A second Room Stop that advances the room fence BEFORE replay starts
    //    (e.g. after a direct Stop reclaimed the queue) must also discard the
    //    now-stale gen 2 queued reply without closing Pi.
    fence.resume();
    let run2 = {
        let runtime = runtime.clone();
        let fence = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-q",
                    "gen2 prompt",
                    crate::runtime::RoomTurnCheck {
                        generation: 2,
                        fence,
                    },
                )
                .await
        })
    };
    stop_tests::stop_event(&mut events, |e| {
        e["payload"]["text"] == "projected gen2 prompt"
    })
    .await;
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 2);
    runtime
        .return_result_with_room_gen(
            "alice",
            "owl",
            "room-q",
            "gen2 reply stopped before replay",
            None,
            Some(2),
        )
        .await;
    let hold_recovery = s.recovery_gate.lock().await;
    let direct_stop = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.interrupt_stored("alice", "room-q").await })
    };
    stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "abort waiting").await;
    Runtime::command(&s, json!({"type": "release_abort"}))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), direct_stop)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), run2)
        .await
        .unwrap();
    // Before replay gets `recovery_gate`, a Room Stop advances the fence 2 -> 3.
    engine.stop("alice", &room_id).await.unwrap();
    assert_eq!(fence.current_generation(), 3);
    drop(hold_recovery);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let _ = ended.borrow_and_update();
            let done = {
                let state = s.state.lock().unwrap();
                !state.recovering && !state.busy && state.stops == 0
            };
            if done {
                break;
            }
            let _ = ended.changed().await;
        }
    })
    .await
    .expect("recovery did not settle after pre-replay Room Stop");
    assert!(!s.state.lock().unwrap().closed);
    assert!(s.state.lock().unwrap().inputs.is_empty());
    let commands2 = fs::read_to_string(h.join("commands.jsonl")).unwrap_or_default();
    assert_eq!(
        commands2
            .matches("gen2 reply stopped before replay")
            .count(),
        1,
        "Room Stop before replay must drop the stale gen 2 reply"
    );

    // 3. A pending Stop that lands while replay is waiting on `dispatch_critical`
    //    for a LIVE room follow-up (gen 3, direct session Stop did NOT advance
    //    the room fence) must NOT kill Pi or lose the queued input: once the
    //    pending Stop clears, replay retries and delivers the gen 3 reply!
    fence.resume();
    let run3 = {
        let runtime = runtime.clone();
        let fence = fence.clone();
        tokio::spawn(async move {
            runtime
                .run_hidden_for_room(
                    "alice",
                    "owl",
                    "room-q",
                    "gen3 prompt",
                    crate::runtime::RoomTurnCheck {
                        generation: 3,
                        fence,
                    },
                )
                .await
        })
    };
    stop_tests::stop_event(&mut events, |e| {
        e["payload"]["text"] == "projected gen3 prompt"
    })
    .await;
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 3);
    runtime
        .return_result_with_room_gen("alice", "owl", "room-q", "live gen3 replay", None, Some(3))
        .await;
    let hold_recovery3 = s.recovery_gate.lock().await;
    let direct_stop3 = {
        let runtime = runtime.clone();
        tokio::spawn(async move { runtime.interrupt_stored("alice", "room-q").await })
    };
    stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "abort waiting").await;
    Runtime::command(&s, json!({"type": "release_abort"}))
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), direct_stop3)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    let _ = tokio::time::timeout(Duration::from_secs(5), run3)
        .await
        .unwrap();
    stop_tests::stop_event(&mut events, |e| e["payload"]["text"] == "abort idle").await;
    // Hold `dispatch_critical` on a separate OS thread while releasing
    // `recovery_gate`: wait deterministically for replay to enter
    // `try_input_tagged` right before `dispatch_critical`, then publish
    // `stop_pending_atomic` BEFORE releasing `dispatch_critical` so
    // `try_input_tagged` returns `InputTagError::StopPending`.
    let (crit_locked_tx, crit_locked_rx) = std::sync::mpsc::channel::<()>();
    let (crit_release_tx, crit_release_rx) = std::sync::mpsc::channel::<()>();
    let h_crit = h.to_owned();
    let crit_holder = std::thread::spawn(move || {
        let _crit = crate::computers::dispatch_critical(&h_crit);
        let _ = crit_locked_tx.send(());
        let _ = crit_release_rx.recv();
    });
    crit_locked_rx
        .recv_timeout(Duration::from_secs(5))
        .expect("crit holder did not lock dispatch_critical");
    let entered_tag = s.tagging_critical.notified();
    tokio::pin!(entered_tag);
    entered_tag.as_mut().enable();
    let saw_stop_pending = s.replay_stop_pending.notified();
    tokio::pin!(saw_stop_pending);
    saw_stop_pending.as_mut().enable();
    drop(hold_recovery3);
    tokio::time::timeout(Duration::from_secs(5), entered_tag)
        .await
        .expect("replay did not enter try_input_tagged");
    // Publish pending Stop while `dispatch_critical` is held, then release
    // `dispatch_critical`: `try_input_tagged` MUST return `StopPending`, release
    // `event_gate`, keep Pi open, and keep the queued gen 3 input for retry.
    s.stop_pending_atomic.fetch_add(1, Ordering::AcqRel);
    s.stop_intent_epoch_atomic.fetch_add(1, Ordering::AcqRel);
    let _ = crit_release_tx.send(());
    crit_holder.join().unwrap();
    tokio::time::timeout(Duration::from_secs(5), saw_stop_pending)
        .await
        .expect("replay did not hit InputTagError::StopPending");
    {
        let _gate = s.event_gate.lock().unwrap();
        let state = s.state.lock().unwrap();
        assert!(!state.closed, "StopPending during replay must not close Pi");
        assert!(
            state
                .inputs
                .iter()
                .any(|i| !i.in_pi && i.command["message"] == "live gen3 replay"),
            "StopPending during replay must keep the live queued input"
        );
    }

    // Clear the pending Stop (same wakeup as `PendingStop::drop` /
    // `reconcile_with_critical_before`): replay must resume and submit the live
    // gen 3 input with `room_generation_atomic == 3`.
    s.stop_pending_atomic.fetch_sub(1, Ordering::AcqRel);
    s.run_ended.send_modify(|v| *v += 1);
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let _ = ended.borrow_and_update();
            let replayed = {
                let state = s.state.lock().unwrap();
                assert!(!state.closed);
                !state.recovering && state.busy
            };
            if replayed {
                break;
            }
            let _ = ended.changed().await;
        }
    })
    .await
    .expect("live gen 3 input did not replay once pending Stop cleared");
    assert_eq!(s.room_generation_atomic.load(Ordering::Acquire), 3);
    let _ = s
        .process
        .request(json!({"type": "finish_run"}), DEADLINE)
        .await
        .unwrap();
    engine.shutdown().await;
    runtime.shutdown().await;
}
