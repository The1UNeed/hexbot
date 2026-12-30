//! A bot in WeChat end to end, against a fake WeChat and a fake Pi. Nothing
//! here sleeps; every wait is on something the fake saw or the hub announced.
use crate::support;
use aes::cipher::{BlockEncrypt, KeyInit, generic_array::GenericArray};
use axum::{
    Json, Router,
    extract::{Path, Query, State},
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
    routing::{get, post},
};
use hexbot_core::{
    db,
    events::{Event, EventHub},
    plugins,
    runtime::Runtime,
    wechat::WeChat,
};
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    fs,
    future::Future,
    path::PathBuf,
    sync::{Arc, Mutex},
    time::Duration,
};
use tokio::sync::{
    broadcast,
    mpsc::{self, UnboundedReceiver, UnboundedSender},
};

const KEY: &[u8; 16] = b"0123456789abcdef";
const PNG: &str = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/// What the test hands out, one answer to each poll that waits for it.
struct Queue(
    UnboundedSender<Value>,
    tokio::sync::Mutex<UnboundedReceiver<Value>>,
);
impl Default for Queue {
    fn default() -> Self {
        let (tx, rx) = mpsc::unbounded_channel();
        Self(tx, tokio::sync::Mutex::new(rx))
    }
}
impl Queue {
    async fn next(&self) -> Value {
        self.1.lock().await.recv().await.unwrap()
    }
}

struct Fake {
    codes: Mutex<u32>,
    /// The tokens each QR code request named.
    known: Mutex<Vec<Value>>,
    scans: Queue,
    /// The digits each status poll carried.
    digits: Mutex<Vec<String>>,
    updates: Queue,
    /// The cursor each read asked from.
    cursors: Mutex<Vec<String>>,
    sent: UnboundedSender<Value>,
    /// How the next messages are answered; then normally.
    refusals: Mutex<Vec<Value>>,
    tried: UnboundedSender<Value>,
    typing: UnboundedSender<Value>,
}

async fn qr_code(State(fake): State<Arc<Fake>>, Json(body): Json<Value>) -> Json<Value> {
    fake.known
        .lock()
        .unwrap()
        .push(body["local_token_list"].clone());
    let mut codes = fake.codes.lock().unwrap();
    *codes += 1;
    Json(json!({"ret":0,"qrcode":format!("qr-{codes}"),
        "qrcode_img_content":format!("https://liteapp.weixin.qq.com/q/{codes}")}))
}
async fn qr_status(
    State(fake): State<Arc<Fake>>,
    Query(query): Query<HashMap<String, String>>,
) -> Json<Value> {
    fake.digits
        .lock()
        .unwrap()
        .push(query.get("verify_code").cloned().unwrap_or_default());
    Json(fake.scans.next().await)
}
async fn bot_call(
    State(fake): State<Arc<Fake>>,
    Path(what): Path<String>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> impl IntoResponse {
    let token = headers["authorization"].to_str().unwrap();
    assert!(token.starts_with("Bearer T-"), "{token}");
    assert_eq!(headers["authorizationtype"], "ilink_bot_token");
    assert!(
        body["base_info"]["bot_agent"]
            .as_str()
            .unwrap()
            .starts_with("Hexbot/")
    );
    let answer = match what.as_str() {
        "getupdates" => {
            fake.cursors
                .lock()
                .unwrap()
                .push(body["get_updates_buf"].as_str().unwrap().into());
            fake.updates.next().await
        }
        "sendmessage" => {
            fake.tried.send(body["msg"].clone()).unwrap();
            let refusal = fake.refusals.lock().unwrap().pop();
            match refusal {
                Some(refusal) if refusal == "down" => {
                    return (StatusCode::BAD_GATEWAY, Json(json!({})));
                }
                Some(refusal) => refusal,
                None => {
                    fake.sent.send(body["msg"].clone()).unwrap();
                    json!({"ret":0})
                }
            }
        }
        "getconfig" => json!({"ret":0,"typing_ticket":"ticket"}),
        "sendtyping" => {
            assert_eq!(body["typing_ticket"], "ticket");
            let _ = fake.typing.send(body["status"].clone());
            json!({"ret":0})
        }
        other => panic!("unexpected call: {other}"),
    };
    (StatusCode::OK, Json(answer))
}
/// Every file is the picture `PNG`, encrypted with `KEY`.
async fn download(Query(query): Query<HashMap<String, String>>) -> impl IntoResponse {
    use base64::Engine;
    if query["encrypted_query_param"] != "a+b/c=" {
        return (StatusCode::NOT_FOUND, vec![]);
    }
    let mut data = base64::engine::general_purpose::STANDARD
        .decode(PNG)
        .unwrap();
    let pad = 16 - data.len() % 16;
    data.extend(std::iter::repeat_n(pad as u8, pad));
    let cipher = aes::Aes128::new(GenericArray::from_slice(KEY));
    for block in data.chunks_exact_mut(16) {
        cipher.encrypt_block(GenericArray::from_mut_slice(block));
    }
    (StatusCode::OK, data)
}

/// Answers `Reply: <text>`, except to the words it has something else for.
const PI: &str = r##"#!/usr/bin/env node
const fs=require('node:fs');
const rl=require('node:readline').createInterface({input:process.stdin});
const emit=v=>process.stdout.write(JSON.stringify(v)+'\n');
const usage={input:1,output:1,cacheRead:0,cacheWrite:0,cost:{total:0}};
const card=(kind,id,method,body,options)=>emit({type:'extension_ui_request',id,method,title:'__HEXBOT_'+kind+'__'+JSON.stringify(body),options});
function end(){emit({type:'agent_end'});emit({type:'agent_settled'});}
function said(text){emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text}],model:'m',provider:'test',usage,stopReason:'stop'}});}
function failed(){emit({type:'message_end',message:{role:'assistant',content:[],model:'m',provider:'test',stopReason:'error',errorMessage:'Provider down'}});}
function complete(text){said(text);end();}
rl.on('line',line=>{const c=JSON.parse(line);
if(c.type==='extension_ui_response'){if(c.id!=='q2')complete('Heard: '+c.value);return;}
if(c.type==='prompt'&&c.message.endsWith('queue')&&!fs.existsSync(__filename+'.once')){fs.writeFileSync(__filename+'.once','');emit({type:'response',id:c.id,command:c.type,success:true,data:{disposition:'queued'}});return;}
if(c.type==='prompt'&&c.message.endsWith('join')){emit({type:'response',id:c.id,command:c.type,success:true,data:{disposition:'queued'}});said('First answer');if(c.message.startsWith('fail'))failed();emit({type:'message_end',message:{role:'user',content:c.message}});return;}
if(c.type==='prompt'&&c.message.endsWith('behind')){emit({type:'response',id:c.id,command:c.type,success:true,data:{disposition:'queued'}});card('CLARIFY','q4','input',{question:'For Hexbot?'});return;}
if(c.type==='prompt'&&c.message.endsWith('late')){said('Late answer');failed();emit({type:'agent_end'});emit({type:'response',id:c.id,command:c.type,success:true,data:{disposition:'started'}});emit({type:'agent_start'});emit({type:'message_end',message:{role:'user',content:c.message}});emit({type:'agent_settled'});return;}
if(c.type==='prompt'&&c.message.endsWith('refuse')){emit({type:'response',id:c.id,command:c.type,success:false,error:'No API key found'});return;}
emit({type:'response',id:c.id,command:c.type,success:true,data:c.type==='get_available_models'?{models:[{id:'test-model',provider:'test'}]}:{}});
if(c.type==='abort'){emit({type:'agent_settled'});return;}
if(c.type!=='prompt')return;
emit({type:'agent_start'});emit({type:'message_end',message:{role:'user',content:c.message}});
if(c.message.endsWith('ask'))card('CLARIFY','q1','input',{questions:[{qid:'color',question:'Color?',choices:['red','blue']},{qid:'shape',question:'Shape?'}]});
else if(c.message.endsWith('both')){card('CLARIFY','q2','input',{question:'Size?'});card('APPROVAL','a2','select',{tool:'bash',command:'pwd',reason:'Run command'},['once','deny']);card('CLARIFY','q3','input',{question:'Name?'});}
else if(c.message.endsWith('approval'))card('APPROVAL','a1','select',{tool:'bash',command:'pwd',reason:'Run command'},['once','deny']);
else if(c.message.endsWith('fail')){said('Let me check.');failed();emit({type:'agent_end',willRetry:true});emit({type:'agent_start'});failed();end();}
else if(c.message.endsWith('wait')){}
else complete('Reply: '+c.message+(c.images?.length?' with '+c.images.length+' picture':''));
});
"##;

struct World {
    home: support::TestHome,
    pi: PathBuf,
    url: String,
    fake: Arc<Fake>,
    sent: UnboundedReceiver<Value>,
    tried: UnboundedReceiver<Value>,
    typing: UnboundedReceiver<Value>,
    hub: EventHub,
    events: broadcast::Receiver<Event>,
    runtime: Arc<Runtime>,
    wechat: Arc<WeChat>,
}

impl World {
    async fn new() -> Self {
        let home = support::TestHome::new();
        db::migrate(home.path()).unwrap();
        let conn = db::open(home.path()).unwrap();
        conn.execute_batch(
            "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0),('bob','Bob','member',0);
             INSERT INTO bots(name,display_name,owner_id) VALUES('owl','Owl','alice'),('fox','Fox','alice');
             INSERT INTO wechat_plugin(bot,owner_id,enabled_at) SELECT name,owner_id,0 FROM bots;",
        )
        .unwrap();
        conn.execute(
            "INSERT INTO settings(key,value) VALUES('workspace_dir',?)",
            [json!(home.workspace()).to_string()],
        )
        .unwrap();
        for bot in ["owl", "fox"] {
            let dir = home.path().join("profiles").join(bot);
            fs::create_dir_all(&dir).unwrap();
            fs::write(
                dir.join("config.yaml"),
                "model:\n  provider: openai\n  default: test-model\ntools:\n  enabled_toolsets: []\n",
            )
            .unwrap();
        }
        let pi = home.path().join("fake-pi.cjs");
        fs::write(&pi, PI).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&pi, fs::Permissions::from_mode(0o755)).unwrap();
        }
        let (sent_tx, sent) = mpsc::unbounded_channel();
        let (tried_tx, tried) = mpsc::unbounded_channel();
        let (typing_tx, typing) = mpsc::unbounded_channel();
        let fake = Arc::new(Fake {
            codes: Mutex::default(),
            known: Mutex::default(),
            scans: Queue::default(),
            digits: Mutex::default(),
            updates: Queue::default(),
            cursors: Mutex::default(),
            sent: sent_tx,
            refusals: Mutex::default(),
            tried: tried_tx,
            typing: typing_tx,
        });
        let app = Router::new()
            .route("/ilink/bot/get_bot_qrcode", post(qr_code))
            .route("/ilink/bot/get_qrcode_status", get(qr_status))
            .route(
                "/ilink/bot/msg/{what}",
                post(|| async { Json(json!({"ret":0})) }),
            )
            .route("/ilink/bot/{what}", post(bot_call))
            .route("/c2c/download", get(download))
            .with_state(fake.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        let hub = EventHub::new();
        let events = hub.subscribe();
        let (runtime, wechat) = daemon(&home, &pi, &hub, &url).await;
        Self {
            home,
            pi,
            url,
            fake,
            sent,
            tried,
            typing,
            hub,
            events,
            runtime,
            wechat,
        }
    }

    async fn restart(&mut self) {
        self.wechat.shutdown().await;
        self.runtime.shutdown().await;
        (self.runtime, self.wechat) = daemon(&self.home, &self.pi, &self.hub, &self.url).await;
    }

    async fn call(&self, method: &str, p: Value) -> hexbot_core::Result<Value> {
        self.wechat
            .call("alice", &format!("hexbot.wechat.{method}"), &p)
            .await
            .unwrap()
    }

    fn scan(&self, answer: Value) {
        self.fake.scans.0.send(answer).unwrap();
    }
    fn confirmed(&self, account: &str) {
        self.scan(json!({"status":"confirmed","bot_token":format!("T-{account}"),"ilink_bot_id":account,"ilink_user_id":"me","baseurl":self.url}));
    }

    /// The bot's status once `ready` says it is what the test waits for.
    async fn until(&mut self, bot: &str, ready: impl Fn(&Value) -> bool) -> Value {
        within("a change", async {
            loop {
                let status = self.call("get", json!({"bot":bot})).await.unwrap();
                if ready(&status) {
                    return Some(status);
                }
                while self.events.recv().await.unwrap().frame["params"]["type"]
                    != "hexbot.wechat.changed"
                {}
            }
        })
        .await
    }

    async fn connect(&mut self, bot: &str, account: &str) {
        self.call("connect", json!({"bot":bot})).await.unwrap();
        self.confirmed(account);
        self.until(bot, |s| s["wechat"]["status"] == "online").await;
    }

    fn deliver(&self, messages: Value, cursor: &str) {
        self.fake
            .updates
            .0
            .send(json!({"ret":0,"msgs":messages,"get_updates_buf":cursor}))
            .unwrap();
    }
    fn say(&self, id: u64, text: &str) {
        self.deliver(
            json!([message(
                id,
                "me",
                json!([{"type":1,"text_item":{"text":text}}])
            )]),
            &format!("c{id}"),
        );
    }
    /// A question arrives once WeChat's answer to it is in.
    async fn hears_question(&mut self) -> String {
        let question = self.hears().await;
        within("its delivery", async {
            loop {
                let conn = db::open(self.home.path()).unwrap();
                let sql = "SELECT COUNT(*) FROM wechat_outbox WHERE question IS NOT NULL";
                if conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap() == 0 {
                    return Some(());
                }
                tokio::task::yield_now().await;
            }
        })
        .await;
        question
    }
    async fn hears(&mut self) -> String {
        let sent = within("a message in WeChat", self.sent.recv()).await;
        assert_eq!(sent["to_user_id"], "me");
        sent["item_list"][0]["text_item"]["text"]
            .as_str()
            .unwrap()
            .to_owned()
    }
}

async fn daemon(
    home: &support::TestHome,
    pi: &std::path::Path,
    hub: &EventHub,
    url: &str,
) -> (Arc<Runtime>, Arc<WeChat>) {
    let runtime = Runtime::new(home.path().into(), hub.clone(), pi.into()).unwrap();
    let wechat = WeChat::with_endpoints(
        home.path().into(),
        hub.clone(),
        runtime.clone(),
        url,
        &format!("{url}/c2c"),
        Duration::from_millis(5),
    );
    wechat.start().await.unwrap();
    (runtime, wechat)
}

async fn within<T>(what: &str, future: impl Future<Output = Option<T>>) -> T {
    tokio::time::timeout(Duration::from_secs(20), future)
        .await
        .unwrap_or_else(|_| panic!("timed out waiting for {what}"))
        .unwrap_or_else(|| panic!("{what} ended"))
}

fn message(id: u64, from: &str, items: Value) -> Value {
    json!({"message_id":id,"from_user_id":from,"to_user_id":"bot","message_type":1,
        "context_token":format!("ctx-{id}"),"item_list":items})
}

fn photo(param: &str) -> Value {
    let hex: String = KEY.iter().map(|b| format!("{b:02x}")).collect();
    json!({"type":2,"image_item":{"aeskey":hex,"media":{"encrypt_query_param":param}}})
}

#[tokio::test]
async fn a_scanned_code_connects_a_bot_that_answers_its_owner_and_nobody_else() {
    let mut w = World::new().await;
    assert!(
        w.wechat
            .call("bob", "hexbot.wechat.get", &json!({"bot":"owl"}))
            .await
            .unwrap()
            .is_err()
    );
    let shown = w.call("connect", json!({"bot":"owl"})).await.unwrap();
    assert_eq!(shown["wechat"], Value::Null);
    assert_eq!(shown["login"]["state"], "scan");
    assert_eq!(shown["login"]["url"], "https://liteapp.weixin.qq.com/q/1");
    assert_eq!(shown["login"]["qr"]["size"], 29);

    // An old code is replaced, and WeChat may want the digits it shows.
    w.scan(json!({"status":"expired"}));
    w.until("owl", |s| {
        s["login"]["url"] == "https://liteapp.weixin.qq.com/q/2"
    })
    .await;
    assert!(
        w.call("verify", json!({"bot":"owl","code":"12"}))
            .await
            .is_err()
    );
    w.scan(json!({"status":"scaned"}));
    w.until("owl", |s| s["login"]["state"] == "scanned").await;
    w.scan(json!({"status":"need_verifycode"}));
    w.until("owl", |s| s["login"]["state"] == "code").await;
    assert!(
        w.call("verify", json!({"bot":"owl","code":"x"}))
            .await
            .is_err()
    );
    w.call("verify", json!({"bot":"owl","code":"11"}))
        .await
        .unwrap();
    w.scan(json!({"status":"need_verifycode"}));
    w.until("owl", |s| s["login"]["error"].is_string()).await;
    w.call("verify", json!({"bot":"owl","code":" 42 "}))
        .await
        .unwrap();
    w.confirmed("wx-owl");
    let online = w.until("owl", |s| s["wechat"]["status"] == "online").await;
    assert_eq!(online["login"], Value::Null);
    assert!(!online.to_string().contains("T-wx-owl"));
    assert_eq!(*w.fake.digits.lock().unwrap(), ["", "", "", "11", "42"]);
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let file = w.home.path().join("accounts/wechat/owl.json");
        assert_eq!(
            fs::metadata(file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    // Strangers, groups and the bot's own words are not for it; a message
    // delivered twice is one.
    let text = |t: &str| json!([{"type":1,"text_item":{"text":t}}]);
    let mut group = message(2, "me", text("group"));
    group["group_id"] = json!("g");
    let mut own = message(3, "me", text("own"));
    own["message_type"] = json!(2);
    let hello = message(4, "me", text("hello"));
    w.deliver(
        json!([
            message(1, "stranger", text("let me in")),
            group,
            own,
            hello,
            hello
        ]),
        "c4",
    );
    let sent = within("the reply", w.sent.recv()).await;
    assert_eq!(sent["item_list"][0]["text_item"]["text"], "Reply: hello");
    assert_eq!(sent["context_token"], "ctx-4");
    assert_eq!(sent["message_type"], 2);
    w.deliver(json!([hello]), "c5");
    // People write in bursts: each message is answered, in order.
    w.say(6, "one");
    w.say(7, "two");
    assert_eq!(w.hears().await, "Reply: one");
    assert_eq!(w.hears().await, "Reply: two");
    assert_eq!(w.fake.cursors.lock().unwrap()[..2], ["", "c4"]);

    // It is the bot's one chat, so an app shows what was said in WeChat.
    let chats: i64 = db::open(w.home.path())
        .unwrap()
        .query_row(
            "SELECT count(DISTINCT section_id) FROM wechat_messages",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(chats, 1);

    // A connected bot keeps WeChat on in Plugins until it is disconnected.
    let off = json!({"kind":"connector","id":"wechat","bots":[]});
    let set =
        |p: &Value| plugins::call(w.home.path(), "alice", "hexbot.plugins.set_bots", p).unwrap();
    assert_eq!(set(&off).unwrap_err().code, 4271);
    let gone = w.call("disconnect", json!({"bot":"owl"})).await.unwrap();
    assert_eq!(gone["wechat"], Value::Null);
    assert!(!w.home.path().join("accounts/wechat/owl.json").exists());
    set(&off).unwrap();
    assert_eq!(
        w.call("connect", json!({"bot":"owl"}))
            .await
            .unwrap_err()
            .code,
        4270
    );
}

#[tokio::test]
async fn a_wechat_belongs_to_the_bot_connected_last() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    // WeChat says this account already has a bot here: Owl's.
    w.call("connect", json!({"bot":"fox"})).await.unwrap();
    assert_eq!(w.fake.known.lock().unwrap()[1], json!(["T-wx-1"]));
    w.scan(json!({"status":"binded_redirect"}));
    let failed = w.until("fox", |s| s["login"]["state"] == "failed").await;
    assert!(
        failed["login"]["error"]
            .as_str()
            .unwrap()
            .contains("already connected to Owl")
    );
    // Scanned again for Owl itself, it goes on with what it has.
    w.call("connect", json!({"bot":"owl"})).await.unwrap();
    w.scan(json!({"status":"binded_redirect"}));
    w.until("owl", |s| {
        s["login"].is_null() && s["wechat"]["status"] == "online"
    })
    .await;
    // Given anew for Fox, it leaves Owl.
    w.connect("fox", "wx-1").await;
    let owl = w.call("get", json!({"bot":"owl"})).await.unwrap();
    assert_eq!(owl["wechat"], Value::Null);
    // An address that isn't WeChat's never gets the token.
    w.call("connect", json!({"bot":"owl"})).await.unwrap();
    w.scan(json!({"status":"confirmed","bot_token":"T-x","ilink_bot_id":"x","ilink_user_id":"me","baseurl":"https://qq.com.evil.test"}));
    let failed = w.until("owl", |s| s["login"]["state"] == "failed").await;
    assert_eq!(failed["wechat"], Value::Null);
    let cancelled = w.call("cancel", json!({"bot":"owl"})).await.unwrap();
    assert_eq!(cancelled["login"], Value::Null);
    // A deleted bot's goes before its name is free again.
    let saved = w.home.path().join("accounts/wechat/fox.json");
    assert!(saved.exists());
    let p = json!({"name":"fox"});
    hexbot_core::catalog::call(w.home.path(), "alice", "hexbot.bots.delete", &p)
        .unwrap()
        .unwrap();
    assert!(!saved.exists());
}

#[tokio::test]
async fn questions_are_answered_in_wechat_and_approvals_only_in_hexbot() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    w.say(1, "ask");
    assert_eq!(w.hears_question().await, "Color?\n1. red\n2. blue");
    assert_eq!(within("typing", w.typing.recv()).await, 1);
    w.say(2, "2");
    assert_eq!(w.hears_question().await, "Shape?");
    w.say(3, "round");
    let answers = w.hears().await;
    assert!(answers.starts_with("Heard: "), "{answers}");
    assert!(answers.contains("blue") && answers.contains("round"));
    // The next message is a message again.
    w.say(4, "fail");
    assert_eq!(
        w.hears().await,
        "Let me check.\n\nI couldn't finish: Provider down"
    );
    w.say(5, "approval");
    let note = w.hears().await;
    assert!(note.ends_with("Approve or deny it in Hexbot."), "{note}");
    // Words don't approve anything: they wait for the run to end.
    w.say(6, "yes, approve");
    let card = within("the card", async {
        loop {
            let frame = w.events.recv().await.unwrap().frame;
            if frame["params"]["type"] == "approval.request" {
                return Some(frame["params"].clone());
            }
        }
    })
    .await;
    w.runtime
        .call(
            "alice",
            "approval.respond",
            &json!({"session_id":card["session_id"],"request_id":"a1","choice":"deny"}),
        )
        .await
        .unwrap()
        .unwrap();
    assert_eq!(w.hears().await, "Heard: deny");
    assert_eq!(w.hears().await, "Reply: yes, approve");
    // Several cards at once: one question at a time.
    w.say(7, "both");
    assert_eq!(w.hears().await, "Size?");
    assert!(w.hears().await.ends_with("deny it in Hexbot."));
    // What follows an answer at once was written before the next question.
    let text = |t: &str| json!([{"type":1,"text_item":{"text":t}}]);
    w.deliver(
        json!([
            message(8, "me", text("large")),
            message(9, "me", text("a queue"))
        ]),
        "c9",
    );
    assert_eq!(w.hears_question().await, "Name?");
    w.say(10, "Bo");
    assert_eq!(w.hears().await, "Heard: Bo");
}

#[tokio::test]
async fn a_question_from_a_run_started_in_hexbot_stays_there() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    w.say(1, "hello");
    assert_eq!(w.hears().await, "Reply: hello");
    let chat = hexbot_core::catalog::chat_section(w.home.path(), "alice", "owl").unwrap();
    let opened = w
        .runtime
        .call("alice", "hexbot.sections.open", &json!({"id":chat["id"]}))
        .await
        .unwrap()
        .unwrap();
    w.runtime
        .call(
            "alice",
            "prompt.submit",
            &json!({"session_id":opened["section"]["live_session_id"],"text":"wait"}),
        )
        .await
        .unwrap()
        .unwrap();
    w.say(2, "behind");
    within("the card", async {
        while w.events.recv().await.unwrap().frame["params"]["type"] != "clarify.request" {}
        Some(())
    })
    .await;
    w.deliver(
        json!([message(3, "me", json!([{"type":9,"sticker":{}}]))]),
        "c3",
    );
    assert!(w.hears().await.starts_with("Hexbot can't read that"));
}

#[tokio::test]
async fn an_answer_does_not_wait_for_the_message_that_joined_its_run() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    w.say(1, "wait");
    // Pi goes on with this one in the same run, which doesn't end here.
    w.say(2, "join");
    assert_eq!(w.hears().await, "First answer");
    // Nor is it lost that it failed.
    w.say(3, "fail, then join");
    assert_eq!(
        w.hears().await,
        "First answer\n\nI couldn't finish: Provider down"
    );
    // The next run can start before the end of this one is known.
    w.say(4, "late");
    assert_eq!(
        w.hears().await,
        "Late answer\n\nI couldn't finish: Provider down"
    );
}

#[tokio::test]
async fn photos_and_voice_reach_the_bot_and_what_it_cant_read_is_said() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    w.deliver(
        json!([message(
            1,
            "me",
            json!([photo("a+b/c="), {"type":1,"text_item":{"text":"look"}}])
        )]),
        "c1",
    );
    assert_eq!(w.hears().await, "Reply: look with 1 picture");
    w.deliver(json!([message(2, "me", json!([photo("gone")]))]), "c2");
    assert!(w.hears().await.contains("Send it again"));
    w.deliver(
        json!([message(
            3,
            "me",
            json!([{"type":3,"voice_item":{"text":"by voice","media":{}}}])
        )]),
        "c3",
    );
    assert_eq!(w.hears().await, "Reply: by voice");
    w.deliver(
        json!([message(
            4,
            "me",
            json!([{"type":3,"voice_item":{"media":{}}}])
        )]),
        "c4",
    );
    assert!(w.hears().await.contains("Type it instead"));
}

#[tokio::test]
async fn replies_outlive_trouble_and_restarts() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    // WeChat is down once: the same message goes out again.
    w.fake.refusals.lock().unwrap().push(json!("down"));
    w.say(1, "hello");
    let first = within("a try", w.tried.recv()).await;
    assert_eq!(w.hears().await, "Reply: hello");
    let again = within("a try", w.tried.recv()).await;
    assert_eq!(first["client_id"], again["client_id"]);
    // Refused, it waits for the user's next message and its context.
    w.fake
        .refusals
        .lock()
        .unwrap()
        .push(json!({"ret":-2,"errmsg":"no context"}));
    w.say(2, "later");
    within("a try", w.tried.recv()).await;
    w.restart().await;
    w.say(3, "back");
    assert_eq!(w.hears().await, "Reply: later");
    assert_eq!(w.hears().await, "Reply: back");
    assert_eq!(
        w.fake
            .cursors
            .lock()
            .unwrap()
            .iter()
            .filter(|c| *c == "c2")
            .count(),
        2,
        "the restart reads on from where it was"
    );
    // A token WeChat no longer takes needs a new code. What was said and what
    // waits to go out stay, as the same person scans it.
    w.fake.refusals.lock().unwrap().push(json!({"ret":-14}));
    w.say(4, "kept");
    w.fake
        .updates
        .0
        .send(json!({"ret":-14,"errmsg":"session timeout"}))
        .unwrap();
    let out = w.until("owl", |s| s["wechat"]["status"] == "error").await;
    assert!(
        out["wechat"]["error"]
            .as_str()
            .unwrap()
            .contains("Scan a new code")
    );
    while within("a try", w.tried.recv()).await["item_list"][0]["text_item"]["text"]
        != "Reply: kept"
    {}
    w.connect("owl", "wx-2").await;
    assert_eq!(w.hears().await, "Reply: kept");
    w.say(4, "kept");
    w.say(9, "again");
    assert_eq!(w.hears().await, "Reply: again");
    // One that waits behind a reply when the daemon stops still gets its own.
    w.say(10, "wait");
    w.say(11, "queue");
    w.deliver(
        json!([message(12, "me", json!([{"type":3,"voice_item":{}}]))]),
        "c12",
    );
    assert!(w.hears().await.contains("Type it instead"));
    w.restart().await;
    // Stopped as it was sent, the last one may go again under its client_id.
    while w.hears().await != "Reply: queue" {}
}

#[tokio::test]
async fn a_message_the_bot_keeps_refusing_says_why_and_lets_the_next_through() {
    let mut w = World::new().await;
    w.connect("owl", "wx-1").await;
    w.deliver(
        json!([message(
            1,
            "me",
            json!([
                {"type":1,"text_item":{"text":"refuse"}},
                photo("a+b/c=")
            ])
        )]),
        "c1",
    );
    w.say(2, "hello");
    assert_eq!(
        w.hears().await,
        "Hexbot couldn't take that message: No API key found"
    );
    assert_eq!(w.hears().await, "Reply: hello");
}
