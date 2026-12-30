//! The primary bot: created once, never deleted, and the only bot whose own
//! sections can manage the others. Destructive changes always ask.
use crate::support;
use hexbot_core::{db, server::App};
use serde_json::{Value, json};
use std::{fs, sync::Arc, time::Duration};

/// A prompt that is a JSON `{tool, args}` calls that daemon tool; the reply is its result.
const FAKE_PI: &str = r#"#!/usr/bin/env node
const rl=require('node:readline').createInterface({input:process.stdin});const emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
const finish=text=>{emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text}],stopReason:'stop'}});emit({type:'agent_end'});emit({type:'agent_settled'});};
rl.on('line',l=>{const c=JSON.parse(l);
if(c.type==='extension_ui_response'){finish(String(c.value));return;}
emit({type:'response',id:c.id,command:c.type,success:true,data:{}});
if(c.type==='prompt'){emit({type:'agent_start'});emit({type:'message_end',message:{role:'user',content:c.message}});
let call;try{call=JSON.parse(c.message)}catch{}
if(call&&call.tool)emit({type:'extension_ui_request',id:'tool-1',method:'input',title:'__HEXBOT_TOOL__'+JSON.stringify({name:call.tool,args:call.args})});
else finish('ok');}
if(c.type==='abort')emit({type:'agent_settled'});});
"#;

fn setup() -> (support::TestHome, Arc<App>) {
    let h = support::TestHome::new();
    db::migrate(h.path()).unwrap();
    db::open(h.path())
        .unwrap()
        .execute(
            "INSERT INTO settings(key,value) VALUES('workspace_dir',?)",
            [json!(h.workspace()).to_string()],
        )
        .unwrap();
    let pi = h.path().join("fake-pi.cjs");
    fs::write(&pi, FAKE_PI).unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&pi, fs::Permissions::from_mode(0o755)).unwrap();
    }
    let app = App::new(h.path().into(), "127.0.0.1:0".parse().unwrap(), pi, None).unwrap();
    (h, app)
}

async fn open(app: &Arc<App>, section: &str) -> String {
    app.call("local", "hexbot.sections.open", &json!({"id":section}))
        .await
        .unwrap()["section"]["live_session_id"]
        .as_str()
        .unwrap()
        .to_owned()
}

/// Calls a tool from the section and returns the reply, answering an
/// approval with `choice` if one is asked. Returns whether one was asked.
async fn call_tool(
    app: &Arc<App>,
    live: &str,
    tool: &str,
    args: Value,
    choice: &str,
) -> (bool, String) {
    let mut events = app.events.subscribe();
    app.call(
        "local",
        "prompt.submit",
        &json!({"session_id":live,"text":json!({"tool":tool,"args":args}).to_string()}),
    )
    .await
    .unwrap();
    let mut asked = false;
    let text = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let event = events.recv().await.unwrap();
            let params = &event.frame["params"];
            if params["type"] == "approval.request" {
                asked = true;
                assert_eq!(
                    params["payload"]["reason"],
                    "The primary bot always asks before this."
                );
                app.call(
                    "local",
                    "approval.respond",
                    &json!({"session_id":live,"request_id":params["payload"]["request_id"],"choice":choice}),
                )
                .await
                .unwrap();
            }
            if params["type"] == "message.complete" {
                return params["payload"]["text"].as_str().unwrap_or("").to_owned();
            }
        }
    })
    .await
    .unwrap();
    (asked, text)
}

fn exists(h: &support::TestHome, bot: &str) -> bool {
    db::open(h.path())
        .unwrap()
        .query_row(
            "SELECT EXISTS(SELECT 1 FROM bots WHERE name=?)",
            [bot],
            |r| r.get(0),
        )
        .unwrap()
}

#[tokio::test]
async fn primary_bot_manages_other_bots_and_always_asks_before_deleting() {
    let (h, app) = setup();
    let created = app
        .call("local", "hexbot.bots.create_primary", &json!({}))
        .await
        .unwrap();
    assert_eq!(created["bot"]["name"], "hexbot");
    assert_eq!(created["bot"]["display_name"], "HexBot");
    assert_eq!(created["bot"]["primary"], true);
    assert_eq!(
        app.call("local", "hexbot.bots.create_primary", &json!({}))
            .await
            .unwrap_err()
            .code,
        4214
    );
    let fox = app
        .call("local", "hexbot.bots.create", &json!({"name":"fox"}))
        .await
        .unwrap();
    assert_eq!(fox["bot"]["primary"], false);
    // Bypass skips ordinary approvals but not the primary bot's destructive ones.
    app.call(
        "local",
        "hexbot.bots.update",
        &json!({"name":"hexbot","approval_mode":"off"}),
    )
    .await
    .unwrap();

    let section = created["section"]["id"].as_str().unwrap();
    let live = open(&app, section).await;
    let config: Value = serde_json::from_str(
        &fs::read_to_string(
            h.path()
                .join("runtime/sessions")
                .join(section)
                .join("config.json"),
        )
        .unwrap(),
    )
    .unwrap();
    for tool in [
        "hexbot_bots",
        "hexbot_rooms",
        "hexbot_jobs",
        "hexbot_settings",
    ] {
        assert!(
            config["tools"]
                .as_array()
                .unwrap()
                .iter()
                .any(|t| t["name"] == tool)
        );
    }
    assert!(config["prompt"].as_str().unwrap().contains("# Primary bot"));

    // A bot runs only on a provider the user has connected; the primary bot
    // never assumes one. Clearing a key pins a provider as not connected
    // whatever the shell's environment holds.
    app.call(
        "local",
        "hexbot.providers.clear_key",
        &json!({"provider":"openrouter"}),
    )
    .await
    .unwrap();
    app.call(
        "local",
        "hexbot.providers.set_key",
        &json!({"provider":"anthropic","key":"sk-test"}),
    )
    .await
    .unwrap();
    let create_owl =
        json!({"action":"create","name":"owl","display_name":"Owl","title":"Research"});
    // No model named and no default in Settings: the bot has to ask.
    let (asked, reply) = call_tool(&app, &live, "hexbot_bots", create_owl.clone(), "deny").await;
    assert!(!asked);
    assert!(
        reply.contains("Ask the user which provider and model")
            && reply.contains("Anthropic (anthropic)"),
        "{reply}"
    );
    assert!(!exists(&h, "owl"));
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"create","name":"owl","display_name":"Owl","provider":"openrouter","model":"anthropic/claude-sonnet-4"}),
        "deny",
    )
    .await;
    assert!(!asked);
    assert!(
        reply.contains("openrouter isn't connected") && reply.contains("Anthropic (anthropic)"),
        "{reply}"
    );
    assert!(!exists(&h, "owl"));
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_settings",
        json!({"action":"set","patch":{"default_model":"openrouter/anthropic/claude-sonnet-4"}}),
        "once",
    )
    .await;
    assert!(!asked);
    assert!(reply.contains("openrouter isn't connected"), "{reply}");
    assert!(
        app.call("local", "hexbot.settings.get", &json!({}))
            .await
            .unwrap()["default_model"]
            .is_null()
    );
    app.call(
        "local",
        "hexbot.settings.set",
        &json!({"patch":{"default_model":"anthropic/claude-fable-5-1"}}),
    )
    .await
    .unwrap();

    // The list shows what the bot may choose from; a new bot takes the default.
    let (asked, reply) =
        call_tool(&app, &live, "hexbot_bots", json!({"action":"list"}), "deny").await;
    assert!(!asked);
    assert!(
        reply.contains("\"id\":\"anthropic\"")
            && reply.contains("\"default_model\":\"anthropic/claude-fable-5-1\""),
        "{reply}"
    );
    let (asked, reply) = call_tool(&app, &live, "hexbot_bots", create_owl, "deny").await;
    assert!(!asked, "{reply}");
    assert!(exists(&h, "owl"), "{reply}");
    let owl = app
        .call("local", "hexbot.bots.get", &json!({"name":"owl"}))
        .await
        .unwrap();
    assert_eq!(owl["bot"]["provider"], "anthropic");
    assert_eq!(owl["bot"]["model"], "claude-fable-5-1");
    // A provider alone takes the default's model when the default is on it,
    // and on any other provider the model has to be named.
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"create","name":"wren","display_name":"Wren","provider":"claude"}),
        "deny",
    )
    .await;
    assert!(!asked, "{reply}");
    let wren = app
        .call("local", "hexbot.bots.get", &json!({"name":"wren"}))
        .await
        .unwrap();
    assert_eq!(wren["bot"]["provider"], "anthropic");
    assert_eq!(wren["bot"]["model"], "claude-fable-5-1");
    app.call("local", "hexbot.bots.delete", &json!({"name":"wren"}))
        .await
        .unwrap();
    app.call(
        "local",
        "hexbot.providers.set_key",
        &json!({"provider":"openai","key":"sk-test"}),
    )
    .await
    .unwrap();
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"create","name":"finch","display_name":"Finch","provider":"openai"}),
        "deny",
    )
    .await;
    assert!(!asked);
    assert!(reply.contains("No model chosen for openai-api"), "{reply}");
    assert!(!exists(&h, "finch"));
    // A connected provider by any of its names; it lands as its id.
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"update","name":"owl","provider":"claude","model":"claude-opus-4"}),
        "deny",
    )
    .await;
    assert!(!asked, "{reply}");
    let owl = app
        .call("local", "hexbot.bots.get", &json!({"name":"owl"}))
        .await
        .unwrap();
    assert_eq!(owl["bot"]["provider"], "anthropic");
    assert_eq!(owl["bot"]["model"], "claude-opus-4");
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_settings",
        json!({"action":"set","patch":{"fallback_model":"claude/claude-haiku-4"}}),
        "once",
    )
    .await;
    assert!(asked, "{reply}");
    assert_eq!(
        app.call("local", "hexbot.settings.get", &json!({}))
            .await
            .unwrap()["fallback_model"],
        "anthropic/claude-haiku-4"
    );

    let (asked, reply) =
        call_tool(&app, &live, "hexbot_bots", json!({"action":"list"}), "deny").await;
    assert!(!asked);
    assert!(
        reply.contains("\"owl\"") && !reply.contains("avatar") && !reply.contains("\"persona\""),
        "{reply}"
    );
    let (_, with_souls) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"list","include_persona":true}),
        "deny",
    )
    .await;
    let with_souls: Value = serde_json::from_str(&with_souls).unwrap();
    assert!(
        with_souls["result"]["bots"]
            .as_array()
            .unwrap()
            .iter()
            .all(|bot| bot["persona"].is_string())
    );

    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"delete","name":"fox"}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");
    assert!(exists(&h, "fox"));

    let (asked, _) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"delete","name":"fox"}),
        "once",
    )
    .await;
    assert!(asked);
    assert!(!exists(&h, "fox"));

    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_bots",
        json!({"action":"delete","name":"hexbot"}),
        "once",
    )
    .await;
    assert!(!asked);
    assert!(reply.contains("can't be deleted"), "{reply}");

    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_settings",
        json!({"action":"set","patch":{"lan_enabled":true}}),
        "once",
    )
    .await;
    assert!(!asked);
    assert!(reply.contains("only be changed by the user"), "{reply}");

    let (asked, _) = call_tool(
        &app,
        &live,
        "hexbot_settings",
        json!({"action":"set","patch":{"dream_time":"04:30"}}),
        "once",
    )
    .await;
    assert!(asked);
    assert_eq!(
        app.call("local", "hexbot.settings.get", &json!({}))
            .await
            .unwrap()["dream_time"],
        "04:30"
    );

    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_rooms",
        json!({"action":"create","name":"Lab","members":["owl"],"main_bot":"owl"}),
        "deny",
    )
    .await;
    assert!(!asked);
    let rooms = app
        .call("local", "hexbot.rooms.list", &json!({}))
        .await
        .unwrap();
    assert_eq!(rooms["rooms"][0]["name"], "Lab", "{reply}");
    let room = rooms["rooms"][0]["id"].as_str().unwrap().to_owned();

    // Change the whole roster and main bot in one call. An invalid
    // replacement must leave the room intact, even in Bypass.
    for (members, main) in [
        (json!(["hexbot"]), "hexbot"),
        (json!(["owl", "hexbot"]), "hexbot"),
        (json!(["owl"]), "owl"),
    ] {
        let (asked, reply) = call_tool(
            &app,
            &live,
            "hexbot_rooms",
            json!({"action":"update","id":room,"members":members,"main_bot":main}),
            "deny",
        )
        .await;
        assert!(!asked);
        let changed: Value = serde_json::from_str(&reply).unwrap();
        assert_eq!(changed["result"]["room"]["main_bot"], main, "{reply}");
        let active = changed["result"]["room"]["members"]
            .as_array()
            .unwrap()
            .iter()
            .filter(|m| m["member_kind"] == "bot" && m["left_at"].is_null())
            .map(|m| &m["member_id"])
            .collect::<Vec<_>>();
        let wanted = members.as_array().unwrap();
        assert_eq!(active.len(), wanted.len());
        assert!(active.iter().all(|bot| wanted.contains(bot)));
    }
    for members in [json!([]), json!(["missing"]), json!(["hexbot"])] {
        assert!(
            app.call(
                "local",
                "hexbot.rooms.update",
                &json!({"id":room,"members":members,"main_bot":"owl","name":"Bad"})
            )
            .await
            .is_err()
        );
    }

    // A room's approval mode asks like a bot's, even in Bypass.
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_rooms",
        json!({"action":"update","id":room,"approval_mode":"off"}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");
    let rooms = app
        .call("local", "hexbot.rooms.list", &json!({}))
        .await
        .unwrap();
    assert!(rooms["rooms"][0]["approval_mode"].is_null());

    let (asked, _) = call_tool(
        &app,
        &live,
        "hexbot_rooms",
        json!({"action":"update","id":room,"approval_mode":"inherit"}),
        "once",
    )
    .await;
    assert!(asked);

    // Removing the room's last bot deletes it, so that removal asks; the
    // daemon refuses it in the same statement when asked to keep the room.
    assert_eq!(
        app.call(
            "local",
            "hexbot.rooms.remove_member",
            &json!({"id":room,"bot":"owl","keep_room":true}),
        )
        .await
        .unwrap_err()
        .code,
        4216
    );
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_rooms",
        json!({"action":"remove_member","id":room,"bot":"owl"}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");
    assert_eq!(
        app.call("local", "hexbot.rooms.get", &json!({"id":room}))
            .await
            .unwrap()["room"]["name"],
        "Lab"
    );

    // A bot's working folder can be set and cleared again; both ask.
    let folder = h.workspace().join("owl");
    fs::create_dir_all(&folder).unwrap();
    for (workdir, expected) in [(json!(folder), json!(folder)), (json!(""), Value::Null)] {
        let (asked, reply) = call_tool(
            &app,
            &live,
            "hexbot_bots",
            json!({"action":"update","name":"owl","workdir":workdir}),
            "once",
        )
        .await;
        assert!(asked, "{reply}");
        let owl = app
            .call("local", "hexbot.bots.get", &json!({"name":"owl"}))
            .await
            .unwrap();
        assert_eq!(owl["bot"]["workdir"], expected, "{reply}");
    }

    // Jobs go through the jobs methods, so paired clients hear about them.
    let mut events = app.events.subscribe();
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_jobs",
        json!({"action":"create","bot":"owl","name":"Digest","prompt":"Summarise the news","schedule":"every 1h"}),
        "deny",
    )
    .await;
    assert!(!asked);
    assert!(reply.contains("Digest"), "{reply}");
    let changed = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["type"] == "hexbot.jobs.changed" {
                return event.frame["params"]["payload"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(changed["bot"], "owl");
    let owl_jobs = app
        .call("local", "hexbot.jobs.list", &json!({"bot":"owl"}))
        .await
        .unwrap();
    assert_eq!(owl_jobs["jobs"][0]["notify"], true, "{owl_jobs}");

    // A job's working folder asks like a bot's.
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_jobs",
        json!({"action":"create","bot":"owl","name":"Elsewhere","prompt":"Tidy up","schedule":"every 1h","workdir":folder}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");

    let (asked, reply) = call_tool(
        &app,
        &live,
        "cronjob_manage",
        json!({"action":"create","name":"Mine elsewhere","prompt":"Tidy up","schedule":"every 1h","workdir":folder}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");

    // Clearing a job's folder moves it too, so that asks as well.
    let jobs = app
        .call("local", "hexbot.jobs.list", &json!({"bot":"owl"}))
        .await
        .unwrap();
    let digest = jobs["jobs"][0]["id"].as_str().unwrap().to_owned();
    let (asked, reply) = call_tool(
        &app,
        &live,
        "hexbot_jobs",
        json!({"action":"update","bot":"owl","job_id":digest,"workdir":""}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");

    // An empty main bot leaves the room without one.
    call_tool(
        &app,
        &live,
        "hexbot_rooms",
        json!({"action":"update","id":room,"main_bot":""}),
        "deny",
    )
    .await;
    assert!(
        app.call("local", "hexbot.rooms.get", &json!({"id":room}))
            .await
            .unwrap()["room"]["main_bot"]
            .is_null()
    );

    // Its own jobs tool asks before removing too, so no path skips the card.
    let (_, reply) = call_tool(
        &app,
        &live,
        "hexbot_jobs",
        json!({"action":"create","bot":"hexbot","name":"Mine","prompt":"Check in","schedule":"every 1h"}),
        "deny",
    )
    .await;
    let reply: Value = serde_json::from_str(&reply).unwrap();
    let (_, listed) = call_tool(&app, &live, "hexbot_jobs", json!({"action":"list"}), "deny").await;
    let all: Value = serde_json::from_str(&listed).unwrap();
    let bots = all["result"]["jobs"]
        .as_array()
        .unwrap()
        .iter()
        .map(|j| j["bot"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(bots, ["hexbot", "owl"]);
    let (_, own) = call_tool(
        &app,
        &live,
        "cronjob_manage",
        json!({"action":"list"}),
        "deny",
    )
    .await;
    assert!(!own.contains("Digest"));
    assert!(own.contains("Mine"));
    let job = reply["result"]["job"]["id"].as_str().unwrap().to_owned();
    assert!(
        config["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == "cronjob_manage")
    );
    let (asked, reply) = call_tool(
        &app,
        &live,
        "cronjob_manage",
        json!({"action":"remove","job_id":job}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");
    let jobs = app
        .call("local", "hexbot.jobs.list", &json!({"bot":"hexbot"}))
        .await
        .unwrap();
    assert_eq!(jobs["jobs"].as_array().unwrap().len(), 1, "{jobs}");

    // An empty reasoning effort returns a bot to its model's default.
    for (effort, expected) in [(json!("high"), json!("high")), (json!(""), Value::Null)] {
        call_tool(
            &app,
            &live,
            "hexbot_bots",
            json!({"action":"update","name":"owl","reasoning_effort":effort}),
            "deny",
        )
        .await;
        let owl = app
            .call("local", "hexbot.bots.get", &json!({"name":"owl"}))
            .await
            .unwrap();
        assert_eq!(owl["bot"]["reasoning_effort"], expected);
    }
    app.shutdown().await;
}

#[tokio::test]
async fn other_bots_and_promoted_bots_get_the_tools_only_in_their_own_chat() {
    let (h, app) = setup();
    let owl = app
        .call("local", "hexbot.bots.create", &json!({"name":"owl"}))
        .await
        .unwrap();
    let before = owl["section"]["id"].as_str().unwrap().to_owned();
    let tools = |section: &str| -> Vec<String> {
        let config: Value = serde_json::from_str(
            &fs::read_to_string(
                h.path()
                    .join("runtime/sessions")
                    .join(section)
                    .join("config.json"),
            )
            .unwrap(),
        )
        .unwrap();
        config["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str().map(str::to_owned))
            .collect()
    };
    let live = open(&app, &before).await;
    assert!(!tools(&before).iter().any(|t| t == "hexbot_bots"));
    let (_, reply) = call_tool(&app, &live, "hexbot_bots", json!({"action":"list"}), "deny").await;
    assert!(reply.contains("disabled"), "{reply}");

    let promoted = app
        .call("local", "hexbot.bots.set_primary", &json!({"name":"owl"}))
        .await
        .unwrap();
    assert_eq!(promoted["bot"]["primary"], true);
    // Reopening keeps the tools the chat was frozen with until its next
    // message. Its jobs tool follows the bot's role: a removal asks there too.
    app.call("local", "hexbot.sections.close", &json!({"id":before}))
        .await
        .unwrap();
    let live = open(&app, &before).await;
    assert!(!tools(&before).iter().any(|t| t == "hexbot_bots"));
    assert!(tools(&before).iter().any(|t| t == "cronjob_manage"));
    let (asked, reply) = call_tool(
        &app,
        &live,
        "cronjob_manage",
        json!({"action":"remove","job_id":"any"}),
        "deny",
    )
    .await;
    assert!(asked);
    assert!(reply.contains("denied"), "{reply}");
    // That message took the primary bot's tools into the bot's one chat.
    assert!(tools(&before).iter().any(|t| t == "hexbot_bots"));
    let chat = app
        .call("local", "hexbot.sections.create", &json!({"bot":"owl"}))
        .await
        .unwrap();
    assert_eq!(chat["section"]["id"], before);
    assert_eq!(
        app.call("local", "hexbot.bots.delete", &json!({"name":"owl"}))
            .await
            .unwrap_err()
            .code,
        4214
    );
    assert!(exists(&h, "owl"));
    app.shutdown().await;
}
