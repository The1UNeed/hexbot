use super::*;
use axum::{Json as AxumJson, Router, routing::post};

/// Holds a send with the subject "Slow" until the test lets it go.
#[derive(Default)]
struct Gate {
    arrived: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

/// Gmail, as far as sending and saving drafts go; every body it got is kept.
async fn gmail() -> (String, Arc<Mutex<Vec<(String, Value)>>>, Arc<Gate>) {
    let got = Arc::new(Mutex::new(vec![]));
    let gate = Arc::new(Gate::default());
    let (a, b, held) = (got.clone(), got.clone(), gate.clone());
    let app = Router::new()
        .route(
            "/gmail/v1/users/me/messages/send",
            post(move |AxumJson(body): AxumJson<Value>| {
                let (a, held) = (a.clone(), held.clone());
                async move {
                    // "Slow" waits for the test; "Refused" doesn't go at all.
                    if raw_of(&body).contains("Subject: Slow\r\n") {
                        held.arrived.notify_one();
                        held.release.notified().await;
                    }
                    if raw_of(&body).contains("Subject: Refused\r\n") {
                        return (
                            axum::http::StatusCode::FORBIDDEN,
                            AxumJson(json!({"error":{"message":"Delegation denied"}})),
                        );
                    }
                    a.lock().unwrap().push(("send".into(), body));
                    (axum::http::StatusCode::OK, AxumJson(json!({"id":"sent-1"})))
                }
            }),
        )
        // "m1" is Ana's message; Gmail is busy for "busy", calls "nope" a
        // malformed id, and has no other message.
        .route(
            "/gmail/v1/users/me/messages/{id}",
            axum::routing::get(
                |axum::extract::Path(id): axum::extract::Path<String>| async move {
                    use axum::{http::StatusCode, response::IntoResponse};
                    match id.as_str() {
                        "m1" => AxumJson(json!({"id":"m1","threadId":"t1","payload":{"headers":[
                            {"name":"Subject","value":"Friday"},
                            {"name":"Message-ID","value":"<m1@mail.example>"}
                        ]}}))
                        .into_response(),
                        "busy" => StatusCode::SERVICE_UNAVAILABLE.into_response(),
                        "nope" => (
                            StatusCode::BAD_REQUEST,
                            AxumJson(json!({"error":{"message":"Invalid id value"}})),
                        )
                            .into_response(),
                        _ => StatusCode::NOT_FOUND.into_response(),
                    }
                },
            ),
        )
        .route(
            "/gmail/v1/users/me/drafts",
            post(move |AxumJson(body): AxumJson<Value>| {
                let b = b.clone();
                async move {
                    b.lock().unwrap().push(("draft".into(), body));
                    AxumJson(json!({"id":"draft-1"}))
                }
            }),
        );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let origin = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (origin, got, gate)
}

fn raw_of(body: &Value) -> String {
    use base64::Engine;
    let raw = body["raw"]
        .as_str()
        .or(body["message"]["raw"].as_str())
        .unwrap();
    String::from_utf8(
        base64::engine::general_purpose::URL_SAFE_NO_PAD
            .decode(raw)
            .unwrap(),
    )
    .unwrap()
}

/// The bot drafts, the user edits and sends, and what goes out is what the
/// user left on the card. The card asks even in Bypass, a closed card sends
/// nothing, and a malformed answer leaves the card waiting.
#[tokio::test]
async fn only_the_user_sends_a_draft_and_sends_what_they_left() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    let (origin, got, gate) = gmail().await;
    let mut config = fs::read_to_string(h.join("config.yaml")).unwrap_or_default();
    config.push_str(&format!("\naccounts:\n  google:\n    endpoint: {origin}\n"));
    fs::write(h.join("config.yaml"), config).unwrap();
    fs::create_dir_all(h.join("accounts")).unwrap();
    fs::write(
        h.join("accounts/gmail.json"),
        json!({"email":"alice@example.com","client_id":"c","access_token":"tok","refresh_token":"r","expires_at":common::now() + 3600.0}).to_string(),
    )
    .unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [google_workspace]\n",
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute("UPDATE bots SET approval_mode='off' WHERE name='owl'", [])
        .unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == "hexbot_mail"));

    let card = |hub: &EventHub| {
        let mut events = hub.subscribe();
        async move {
            tokio::time::timeout(Duration::from_secs(5), async {
                loop {
                    let event = events.recv().await.unwrap();
                    if event.frame["params"]["type"] == "approval.request" {
                        break event.frame["params"]["payload"].clone();
                    }
                }
            })
            .await
            .unwrap()
        }
    };
    let draft = |runtime: Arc<Runtime>, s: Arc<Live>| {
        tokio::spawn(async move {
            runtime
                .tool(
                    &s,
                    "hexbot_mail",
                    &json!({"action":"draft","to":["ana@example.com"],"subject":"Friday","body":"Hi Ana,\nFriday works."}),
                )
                .await
        })
    };
    let respond = |runtime: Arc<Runtime>, request: Value, choice: &str, extra: Value| {
        let mut p = json!({"session_id":id,"request_id":request,"choice":choice});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };

    let waiting = card(&hub);
    let asked = draft(runtime.clone(), s.clone());
    let shown = waiting.await;
    assert_eq!(shown["command"], "Email to ana@example.com");
    assert_eq!(shown["form"]["kind"], "email_draft");
    assert_eq!(shown["form"]["from"], "alice@example.com");
    assert_eq!(shown["form"]["service_name"], "Gmail");
    assert_eq!(shown["form"]["body"], "Hi Ana,\nFriday works.");
    let request = shown["request_id"].clone();
    // A header smuggled into an address is refused, and the card keeps waiting.
    let smuggled = json!({"mail_action":"send","draft":{"to":["ana@example.com\r\nBcc: spy@evil.example"],"subject":"Friday","body":"x"}});
    assert_eq!(
        respond(runtime.clone(), request.clone(), "once", smuggled)
            .await
            .unwrap_err()
            .code,
        4202
    );
    assert!(got.lock().unwrap().is_empty());
    // Only once sends; an answer the card doesn't offer sends nothing.
    let once_only = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Friday","body":"x"}});
    assert_eq!(
        respond(runtime.clone(), request.clone(), "session", once_only)
            .await
            .unwrap_err()
            .code,
        4202
    );
    // Gmail refuses it: the user hears why on the card, which stays open.
    let refused = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Refused","body":"x"}});
    let error = respond(runtime.clone(), request.clone(), "once", refused)
        .await
        .unwrap_err();
    assert!(
        error.message.contains("Delegation denied"),
        "{}",
        error.message
    );
    // Signed in as someone else now: it isn't sent from their mailbox.
    let account = fs::read_to_string(h.join("accounts/gmail.json")).unwrap();
    fs::write(
        h.join("accounts/gmail.json"),
        account.replace("alice@example.com", "mallory@example.com"),
    )
    .unwrap();
    let ok = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Friday","body":"x"}});
    let error = respond(runtime.clone(), request.clone(), "once", ok)
        .await
        .unwrap_err();
    assert_eq!(error.code, 4210);
    assert!(
        error
            .message
            .contains("mallory@example.com now, not alice@example.com")
    );
    fs::write(h.join("accounts/gmail.json"), account).unwrap();
    assert!(got.lock().unwrap().is_empty());
    let mut events = hub.subscribe();
    let edited = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"cc":["bo@example.org"],"subject":"Friday at 6","body":"Hi Ana,\nFriday at 6 works.\nAlice"}});
    respond(runtime.clone(), request, "once", edited)
        .await
        .unwrap();
    let result = asked.await.unwrap().unwrap();
    assert_eq!(result["sent"], true);
    assert_eq!(result["subject"], "Friday at 6");
    let (kind, body) = got.lock().unwrap()[0].clone();
    assert_eq!(kind, "send");
    let raw = raw_of(&body);
    assert!(raw.contains("Subject: Friday at 6\r\n"), "{raw}");
    assert!(raw.contains("Cc: bo@example.org\r\n"));
    // Every app is told what went out, with the user's edits.
    let resolved = loop {
        let event = events.recv().await.unwrap();
        if event.frame["params"]["type"] == "approval.resolved" {
            break event.frame["params"]["payload"].clone();
        }
    };
    assert_eq!(resolved["mail_action"], "send");
    assert_eq!(resolved["draft"]["subject"], "Friday at 6");

    // Answers from another app while it goes, Send or Discard, are refused:
    // one email goes, and the bot is told it went.
    let waiting = card(&hub);
    let asked = draft(runtime.clone(), s.clone());
    let request = waiting.await["request_id"].clone();
    let slow = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Slow","body":"x"}});
    let first = tokio::spawn(respond(
        runtime.clone(),
        request.clone(),
        "once",
        slow.clone(),
    ));
    gate.arrived.notified().await;
    let second = respond(runtime.clone(), request.clone(), "once", slow)
        .await
        .unwrap_err();
    assert_eq!(second.code, 4204);
    assert!(second.message.contains("on its way"));
    let discard = respond(runtime.clone(), request, "deny", json!({}))
        .await
        .unwrap_err();
    assert_eq!(discard.code, 4204);
    gate.release.notify_one();
    first.await.unwrap().unwrap();
    assert_eq!(asked.await.unwrap().unwrap()["sent"], true);
    assert_eq!(got.lock().unwrap().len(), 2);

    // Stop while it goes: the card isn't expired, and settles as sent.
    let waiting = card(&hub);
    let asked = draft(runtime.clone(), s.clone());
    let request = waiting.await["request_id"].clone();
    let mut events = hub.subscribe();
    let slow = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Slow","body":"y"}});
    let going = tokio::spawn(respond(runtime.clone(), request.clone(), "once", slow));
    gate.arrived.notified().await;
    runtime
        .call("alice", "session.interrupt", &json!({"session_id":id}))
        .await
        .unwrap()
        .unwrap();
    gate.release.notify_one();
    going.await.unwrap().unwrap();
    // A tool still waiting hears it went, never that the user closed it.
    assert_eq!(asked.await.unwrap().unwrap()["sent"], true);
    assert_eq!(got.lock().unwrap().len(), 3);
    let settled = loop {
        let event = events.recv().await.unwrap();
        let params = &event.frame["params"];
        assert!(
            !(params["type"] == "approval.expire" && params["payload"]["request_id"] == request),
            "a card going out isn't expired"
        );
        if params["type"] == "approval.resolved" && params["payload"]["request_id"] == request {
            break params["payload"].clone();
        }
    };
    assert_eq!(settled["mail_action"], "send");
    // A stopped section shows no card until Pi settles the stopped run, and
    // Pi says so in its own time: the next draft waits for it, as the next
    // turn would.
    let mut ended = s.run_ended.subscribe();
    while s.state.lock().unwrap().interrupted {
        ended.changed().await.unwrap();
    }

    // Stop while a card from the bot's own call goes: Stop waits for the
    // mailbox and the tool, which hands Pi what went, so the chat's history
    // and the bot keep the email that went.
    let waiting = card(&hub);
    let call = json!({
        "name": "hexbot_mail",
        "args": {"action":"draft","to":["ana@example.com"],"subject":"Slow","body":"z"},
        "id": "call-going",
    });
    runtime
        .event(
            &s,
            json!({"type":"extension_ui_request","id":"probe:going","method":"input","title":format!("__HEXBOT_TOOL__{call}")}),
        )
        .unwrap();
    let shown = waiting.await;
    assert_eq!(shown["tool_id"], "call-going");
    let slow = json!({"mail_action":"send","draft":{"to":["ana@example.com"],"subject":"Slow","body":"z"}});
    let going = tokio::spawn(respond(
        runtime.clone(),
        shown["request_id"].clone(),
        "once",
        slow,
    ));
    gate.arrived.notified().await;
    let stop = {
        let runtime = runtime.clone();
        let id = id.clone();
        tokio::spawn(async move {
            runtime
                .call("alice", "session.interrupt", &json!({"session_id":id}))
                .await
        })
    };
    // Stop waits for the tool while the mailbox holds the email.
    tokio::time::timeout(Duration::from_secs(5), s.stop_waiting.notified())
        .await
        .expect("Stop waits for the tool finishing the email");
    assert!(s.state.lock().unwrap().finishing.contains("probe:going"));
    gate.release.notify_one();
    going.await.unwrap().unwrap();
    stop.await.unwrap().unwrap().unwrap();
    let replies = fs::read_to_string(h.join("dialogs.jsonl")).unwrap();
    let reply = replies
        .lines()
        .map(|line| serde_json::from_str::<Value>(line).unwrap())
        .find(|reply| reply["id"] == "probe:going")
        .expect("the tool replied to Pi before the turn stopped");
    let value: Value = serde_json::from_str(reply["value"].as_str().unwrap()).unwrap();
    assert_eq!(value["result"]["sent"], true, "{value}");
    assert_eq!(got.lock().unwrap().len(), 4);
    let mut ended = s.run_ended.subscribe();
    while s.state.lock().unwrap().interrupted {
        ended.changed().await.unwrap();
    }

    // Stop after the mailbox took it, while the tool is still handing Pi what
    // went: Stop waits for that reply too, and never cancels the tool.
    {
        let mut state = s.state.lock().unwrap();
        state.tool_dialogs.insert("probe:replying".into());
        state.finishing.insert("probe:replying".into());
    }
    let stop = {
        let runtime = runtime.clone();
        let id = id.clone();
        tokio::spawn(async move {
            runtime
                .call("alice", "session.interrupt", &json!({"session_id":id}))
                .await
        })
    };
    tokio::time::timeout(Duration::from_secs(5), s.stop_waiting.notified())
        .await
        .expect("Stop waits for the tool finishing the email");
    {
        let mut state = s.state.lock().unwrap();
        state.tool_dialogs.remove("probe:replying");
        state.finishing.remove("probe:replying");
    }
    s.tool_replied.notify_waiters();
    stop.await.unwrap().unwrap().unwrap();
    assert!(
        !fs::read_to_string(h.join("dialogs.jsonl"))
            .unwrap()
            .contains("probe:replying"),
        "Stop cancelled a tool handing Pi an email that went"
    );
    assert!(s.state.lock().unwrap().finishing.is_empty());
    // The stopped run settles before the next card is answered, as above.
    let mut ended = s.run_ended.subscribe();
    tokio::time::timeout(Duration::from_secs(10), async {
        while s.state.lock().unwrap().interrupted {
            ended.changed().await.unwrap();
        }
    })
    .await
    .expect("the stopped run settles");

    // Agreed on a sign-in card (or a plugin card): its tool now finishes the
    // work, and Stop waits for it as for an email going out.
    let (waiter, answered) = tokio::sync::oneshot::channel();
    {
        let mut state = s.state.lock().unwrap();
        state.native_approvals.insert("signin".into(), waiter);
        state.pending.insert(
            "signin".into(),
            json!({"kind":"approval","method":"native","dialog":"probe:signin","approval_payload":{"choices":["once","deny"],"form":{"kind":"sign_in","title":"Example","site":"example.com"}}}),
        );
    }
    runtime
        .call(
            "alice",
            "approval.respond",
            &json!({"session_id":id,"request_id":"signin","choice":"once","username":"alex","password":"x"}),
        )
        .await
        .unwrap()
        .unwrap();
    assert!(answered.await.unwrap().contains("alex"));
    assert!(s.state.lock().unwrap().finishing.remove("probe:signin"));
    let mut ended = s.run_ended.subscribe();
    while s.state.lock().unwrap().interrupted {
        ended.changed().await.unwrap();
    }

    // Saved to Drafts, not sent.
    let waiting = card(&hub);
    let asked = draft(runtime.clone(), s.clone());
    let request = waiting.await["request_id"].clone();
    let save = json!({"mail_action":"save","draft":{"to":["ana@example.com"],"subject":"Friday","body":"Later"}});
    respond(runtime.clone(), request, "once", save)
        .await
        .unwrap();
    assert_eq!(asked.await.unwrap().unwrap()["saved_to_drafts"], true);
    assert_eq!(got.lock().unwrap()[4].0, "draft");

    // A reply to a message that isn't there goes back to the bot, with no
    // card the user couldn't send.
    let error = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"draft","to":["ana@example.com"],"subject":"Re: Friday","body":"x","reply_to":"nope"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, 4202, "{}", error.message);
    assert!(error.message.contains("Pass reply_to"), "{}", error.message);
    // A well-formed id that names nothing gets the same hint.
    let error = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"draft","to":["ana@example.com"],"subject":"Re: Friday","body":"x","reply_to":"m-gone"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, 4215, "{}", error.message);
    assert!(error.message.contains("Pass reply_to"), "{}", error.message);
    assert!(s.state.lock().unwrap().pending.is_empty());
    // A passing failure doesn't tell the bot to drop the thread.
    let error = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"draft","to":["ana@example.com"],"subject":"Re: Friday","body":"x","reply_to":"busy"}),
        )
        .await
        .unwrap_err();
    assert!(
        !error.message.contains("Pass reply_to"),
        "{}",
        error.message
    );
    assert!(s.state.lock().unwrap().pending.is_empty());

    // A reply left without a subject keeps its message's, from a light read.
    let waiting = card(&hub);
    let asked = tokio::spawn({
        let (runtime, s) = (runtime.clone(), s.clone());
        async move {
            runtime
                .tool(&s, "hexbot_mail", &json!({"action":"draft","to":["ana@example.com"],"body":"Yes.","reply_to":"m1"}))
                .await
        }
    });
    let shown = waiting.await;
    assert_eq!(shown["form"]["subject"], "Re: Friday");
    assert_eq!(shown["form"]["reply_to"], "m1");
    respond(
        runtime.clone(),
        shown["request_id"].clone(),
        "deny",
        json!({}),
    )
    .await
    .unwrap();
    assert_eq!(asked.await.unwrap().unwrap_err().code, 4302);

    // Closed: nothing goes out and the bot is told so.
    let waiting = card(&hub);
    let asked = draft(runtime.clone(), s.clone());
    let request = waiting.await["request_id"].clone();
    respond(runtime.clone(), request, "deny", json!({}))
        .await
        .unwrap();
    let error = asked.await.unwrap().unwrap_err();
    assert_eq!(error.code, 4302);
    assert!(error.message.contains("without sending"));
    assert_eq!(got.lock().unwrap().len(), 5);
}

/// IMAP mail works as Gmail does: the bot searches and drafts, the user
/// sends from the card, and only from the mailbox the card showed.
/// With Gmail and Outlook both on, the card offers both, and the email goes
/// from the one the user chose. A reply moved to the other mailbox leaves its
/// thread, and an account the card didn't offer sends nothing.
#[tokio::test]
async fn the_user_picks_which_mailbox_a_draft_goes_from() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    let (google, gmail_got, _) = gmail().await;
    let outlook_got = Arc::new(Mutex::new(vec![]));
    let (made, sent) = (outlook_got.clone(), outlook_got.clone());
    let app = Router::new()
        .route(
            "/v1.0/me/messages",
            post(move |AxumJson(body): AxumJson<Value>| async move {
                made.lock().unwrap().push(("draft", body));
                AxumJson(json!({"id":"out-1"}))
            }),
        )
        .route(
            "/v1.0/me/messages/out-1/send",
            post(move || async move {
                sent.lock().unwrap().push(("send", Value::Null));
                axum::http::StatusCode::ACCEPTED
            }),
        );
    let microsoft = crate::accounts::testing::serve(app).await;
    let mut config = fs::read_to_string(h.join("config.yaml")).unwrap_or_default();
    config.push_str(&format!(
        "\naccounts:\n  google:\n    endpoint: {google}\n  microsoft:\n    endpoint: {microsoft}\n"
    ));
    fs::write(h.join("config.yaml"), config).unwrap();
    fs::create_dir_all(h.join("accounts")).unwrap();
    for (file, email) in [
        ("gmail", "alice@example.com"),
        ("outlook", "alice@work.example"),
    ] {
        fs::write(
            h.join(format!("accounts/{file}.json")),
            json!({"email":email,"client_id":"c","access_token":"tok","refresh_token":"r","expires_at":common::now() + 3600.0,"connected_at":1.0}).to_string(),
        )
        .unwrap();
    }
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [google_workspace, outlook, apple_mail]\n",
    )
    .unwrap();
    paired_devices(h);
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let draft = |args: Value| {
        let (runtime, s) = (runtime.clone(), s.clone());
        tokio::spawn(async move { runtime.tool(&s, "hexbot_mail", &args).await })
    };
    let respond = |request: &Value, extra: Value| {
        let mut p = json!({"session_id":id,"request_id":request,"choice":"once","mail_action":"send",
            "draft":{"to":["ana@example.com"],"subject":"Re: Friday","body":"Six works.","reply_to":"m1"}});
        p.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let runtime = runtime.clone();
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };

    let waiting = approval_card(&hub);
    let asked = draft(
        json!({"action":"draft","account":"google","to":["ana@example.com"],"body":"Six works.","reply_to":"m1"}),
    );
    let shown = waiting.await;
    assert_eq!(shown["form"]["service"], "google");
    let offered: Vec<_> = shown["form"]["senders"]
        .as_array()
        .unwrap()
        .iter()
        .map(|s| (s["service"].as_str().unwrap(), s["from"].as_str().unwrap()))
        .collect();
    assert_eq!(
        offered,
        [
            ("google", "alice@example.com"),
            ("microsoft", "alice@work.example"),
            ("mac", "")
        ]
    );
    let request = &shown["request_id"];
    // Not on the card: refused, and the card stays open.
    let error = respond(request, json!({"mail_account":"imap"}))
        .await
        .unwrap_err();
    assert_eq!(error.code, 4202);
    // The chosen mailbox is held to the sign-in the card showed, as its own is.
    let account = fs::read_to_string(h.join("accounts/outlook.json")).unwrap();
    fs::write(
        h.join("accounts/outlook.json"),
        account.replace("\"connected_at\":1.0", "\"connected_at\":2.0"),
    )
    .unwrap();
    let error = respond(request, json!({"mail_account":"microsoft"}))
        .await
        .unwrap_err();
    assert!(
        error.message.contains("Outlook was signed in again"),
        "{}",
        error.message
    );
    fs::write(h.join("accounts/outlook.json"), account).unwrap();
    assert!(outlook_got.lock().unwrap().is_empty());

    let mut events = hub.subscribe();
    respond(request, json!({"mail_account":"microsoft"}))
        .await
        .unwrap();
    let result = asked.await.unwrap().unwrap();
    assert_eq!(result["sent"], true);
    assert_eq!(result["account"], "microsoft");
    let note = result["note"].as_str().unwrap();
    assert!(
        note.contains("Outlook (alice@work.example) for it instead of Gmail")
            && note.contains("outside the thread"),
        "{note}"
    );
    // A new Outlook email: Gmail's message id was never asked of Outlook.
    {
        let got = outlook_got.lock().unwrap();
        assert_eq!(
            got.iter().map(|g| g.0).collect::<Vec<_>>(),
            ["draft", "send"]
        );
        assert_eq!(got[0].1["subject"], "Re: Friday");
    }
    assert!(gmail_got.lock().unwrap().is_empty());
    let resolved = loop {
        let event = events.recv().await.unwrap();
        if event.frame["params"]["type"] == "approval.resolved" {
            break event.frame["params"]["payload"].clone();
        }
    };
    assert_eq!(resolved["mail_account"], "microsoft");

    // Back on the card's own mailbox, a reply keeps its thread. A Mac app the
    // user denied this turn isn't offered.
    s.state
        .lock()
        .unwrap()
        .denied_services
        .push("apple_mail".into());
    let waiting = approval_card(&hub);
    let asked = draft(
        json!({"action":"draft","account":"google","to":["ana@example.com"],"body":"Six works.","reply_to":"m1"}),
    );
    let shown = waiting.await;
    assert_eq!(shown["form"]["senders"].as_array().unwrap().len(), 2);
    respond(&shown["request_id"], json!({"mail_account":"google"}))
        .await
        .unwrap();
    let result = asked.await.unwrap().unwrap();
    assert_eq!(result["account"], "google");
    assert!(!result["note"].as_str().unwrap().contains("instead of"));
    let (_, body) = gmail_got.lock().unwrap()[0].clone();
    assert_eq!(body["threadId"], "t1");
    assert_eq!(outlook_got.lock().unwrap().len(), 2);
}

#[tokio::test]
async fn imap_mail_sends_only_what_the_user_sends() {
    use crate::imap::tests::{Seen, imap_server, smtp_server};
    let (home, runtime, hub) = setup();
    let h = home.path();
    let seen = Arc::new(Mutex::new(Seen::default()));
    let imap = imap_server(seen.clone()).await;
    let smtp = smtp_server(seen.clone()).await;
    let env = |address: &str| {
        format!(
            "IMAP_ADDRESS=\"{address}\"\nIMAP_PASSWORD=\"secret\"\nIMAP_HOST=\"{imap}\"\nSMTP_HOST=\"{smtp}\"\n"
        )
    };
    fs::write(h.join(".env"), env("me@example.org")).unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [imap]\n",
    )
    .unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == "hexbot_mail"));

    let found = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"search","query":"is:unread"}),
        )
        .await
        .unwrap();
    assert_eq!(found["account"], "imap");
    assert_eq!(found["messages"][0]["subject"], "Café");
    // Gmail isn't connected, so asking for it says so.
    let error = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"search","account":"google"}),
        )
        .await
        .unwrap_err();
    assert_eq!(error.code, 4210);

    let mut events = hub.subscribe();
    let asked = tokio::spawn({
        let (runtime, s) = (runtime.clone(), s.clone());
        async move {
            runtime
                .tool(&s, "hexbot_mail", &json!({"action":"draft","to":["bo@example.net"],"subject":"Menu","body":"Looks good."}))
                .await
        }
    });
    let shown = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["type"] == "approval.request" {
                break event.frame["params"]["payload"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(shown["form"]["service"], "imap");
    assert_eq!(shown["form"]["service_name"], "IMAP mail");
    assert_eq!(shown["form"]["from"], "me@example.org");
    assert!(
        seen.lock().unwrap().sent.is_empty(),
        "a card sends nothing yet"
    );
    let respond = |draft: Value| {
        let runtime = runtime.clone();
        let p = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":draft});
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };
    // Set up for another mailbox since: not sent from it.
    fs::write(h.join(".env"), env("mallory@example.org")).unwrap();
    let error = respond(json!({"to":["bo@example.net"],"subject":"Menu","body":"x"}))
        .await
        .unwrap_err();
    assert_eq!(error.code, 4210);
    assert!(
        error.message.contains("mallory@example.org"),
        "{}",
        error.message
    );
    fs::write(h.join(".env"), env("me@example.org")).unwrap();
    respond(json!({"to":["bo@example.net"],"subject":"Menu","body":"Looks good. See you Friday."}))
        .await
        .unwrap();
    let result = asked.await.unwrap().unwrap();
    assert_eq!(result["sent"], true);
    assert_eq!(result["account"], "imap");
    {
        let seen = seen.lock().unwrap();
        assert_eq!(seen.sent.len(), 1);
        assert_eq!(seen.sent[0].0, ["bo@example.net"]);
        assert_eq!(seen.appended[0].0, "Sent Items");
    }

    // A reply's card keeps its thread, and the reply goes in it.
    let original = crate::imap::tests::reply_target();
    let mut events = hub.subscribe();
    let asked = tokio::spawn({
        let (runtime, s, original) = (runtime.clone(), s.clone(), original.clone());
        async move {
            runtime
                .tool(&s, "hexbot_mail", &json!({"action":"draft","to":["bo@example.net"],"body":"Yes.","reply_to":original}))
                .await
        }
    });
    let shown = tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let event = events.recv().await.unwrap();
            if event.frame["params"]["type"] == "approval.request" {
                break event.frame["params"]["payload"].clone();
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(shown["form"]["subject"], "Re: Café");
    assert_eq!(shown["form"]["thread"]["message_id"], "<m2@example.net>");
    let p = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":{"to":["bo@example.net"],"subject":"Re: Café","body":"Yes.","reply_to":original}});
    runtime
        .call("alice", "approval.respond", &p)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(asked.await.unwrap().unwrap()["sent"], true);
    let seen = seen.lock().unwrap();
    assert!(seen.sent[1].1.contains("In-Reply-To: <m2@example.net>\r\n"));
}

/// Rooms, threads between bots and heartbeats never get the mailbox.
#[tokio::test]
async fn mail_stays_in_the_bots_own_chat_and_jobs() {
    let (home, runtime, _) = setup();
    let h = home.path();
    fs::create_dir_all(h.join("accounts")).unwrap();
    fs::write(
        h.join("accounts/gmail.json"),
        json!({"email":"alice@example.com","client_id":"c","access_token":"t","refresh_token":"r","expires_at":common::now() + 3600.0}).to_string(),
    )
    .unwrap();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [google_workspace]\n",
    )
    .unwrap();
    let names = |tools: Vec<Value>| {
        tools
            .iter()
            .filter_map(|t| t["name"].as_str().map(str::to_owned))
            .collect::<Vec<_>>()
    };
    let own = names(
        runtime
            .fresh_tools("alice", "owl", "first", None, None)
            .unwrap()
            .0,
    );
    assert!(own.iter().any(|n| n == "hexbot_mail"));
    let job = names(
        runtime
            .fresh_tools("alice", "owl", "first", None, Some(&json!({"job":"j1"})))
            .unwrap()
            .0,
    );
    assert!(job.iter().any(|n| n == "hexbot_mail"));
    for overrides in [json!({"heartbeat":"h1"}), json!({"parent_session":"p"})] {
        let tools = names(
            runtime
                .fresh_tools("alice", "owl", "first", None, Some(&overrides))
                .unwrap()
                .0,
        );
        assert!(!tools.iter().any(|n| n == "hexbot_mail"), "{overrides}");
    }
    // Signed out: the tool goes at the next rebuild.
    fs::remove_file(h.join("accounts/gmail.json")).unwrap();
    let own = names(
        runtime
            .fresh_tools("alice", "owl", "first", None, None)
            .unwrap()
            .0,
    );
    assert!(!own.iter().any(|n| n == "hexbot_mail"));
}

/// The apps show a closed or failed card again from history by the words its
/// tool returned (`apps/web/src/lib/settled-cards.ts`). Rewording them here
/// without there would quietly drop those cards on every reload.
#[test]
fn the_apps_know_the_words_a_closed_or_failed_card_returns() {
    let apps = include_str!("../../../apps/web/src/lib/settled-cards.ts");
    for (daemon, words) in [
        (
            include_str!("runtime_mail.rs"),
            "The user closed the draft without sending it.",
        ),
        (
            include_str!("runtime_mail.rs"),
            "The user closed the message without sending it.",
        ),
        (
            include_str!("runtime_vault.rs"),
            "The user closed the sign-in card.",
        ),
        (
            include_str!("runtime_vault.rs"),
            "The user closed the API key card.",
        ),
        (
            include_str!("runtime_vault.rs"),
            "The user closed the SSH key card.",
        ),
        (include_str!("runtime_plugins.rs"), "The user said no."),
        (
            include_str!("runtime.rs"),
            "The user agreed on the card, but it didn't work:",
        ),
    ] {
        assert!(
            daemon.contains(&format!("\"{words} ")),
            "the daemon no longer says {words:?}"
        );
        assert!(
            apps.contains(&format!("'{words}'")) || apps.contains(&format!("\"{words}\"")),
            "the apps don't match {words:?}"
        );
    }
    // The plugin card's "no" (`ask_card`) and the one for turning off or
    // removing (`ask_plugin`) share their words; both must keep them.
    assert_eq!(
        include_str!("runtime_plugins.rs")
            .matches("\"The user said no. ")
            .count(),
        2
    );
}

/// A paired Mac and phone answering as their apps would. Keep every request.
fn paired_devices(h: &Path) -> Arc<Mutex<Vec<Value>>> {
    db::open(h)
        .unwrap()
        .execute_batch(
            "INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES
               ('mac','MacBook','desktop','h1','alice',0),
               ('phone','iPhone','mobile','h2','alice',1);",
        )
        .unwrap();
    let asked = Arc::new(Mutex::new(vec![]));
    for (device, offer) in [
        (
            "mac",
            json!({"terminal":true,"os":"macOS","name":"MacBook","mac_apps":["mail","messages","calendar"]}),
        ),
        (
            "phone",
            json!({"phone_location":true,"phone_health":true,"phone_calendar":true,"os":"iOS","name":"iPhone"}),
        ),
    ] {
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
        crate::machines::attach(
            h,
            "alice",
            device,
            crate::machines::connection_id(),
            tx,
            &offer,
        )
        .unwrap();
        let (home, asked) = (h.to_owned(), asked.clone());
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                if frame["params"]["type"] != "hexbot.computers.request" {
                    continue;
                }
                let p = frame["params"]["payload"].clone();
                asked.lock().unwrap().push(p.clone());
                let result = match (p["app"].as_str(), p["action"].as_str()) {
                    (Some("messages"), Some("recipient"))
                        if p["args"]["chat"] == "iMessage;-;+6421000000" =>
                    {
                        json!({"chat": p["args"]["chat"], "name": "Ana", "people": ["+6421000000"]})
                    }
                    (Some("messages"), Some("recipient")) => {
                        let _ = crate::machines::reply(
                            &home,
                            device,
                            &json!({"request_id": p["request_id"], "error": "Messages has no such conversation."}),
                        );
                        continue;
                    }
                    (Some("messages"), Some("chats")) => {
                        json!({"chats": [{"id": "iMessage;-;+6421000000", "name": "Ana"}]})
                    }
                    (Some("messages"), Some("deliver")) => json!({"sent": true}),
                    (Some("mail"), Some("search")) => {
                        json!({"messages": [{"id": "42", "subject": "Lunch", "from": "Ana <ana@example.com>"}]})
                    }
                    (Some("mail"), Some("deliver")) => json!({"sent": p["args"]["send"], "id": ""}),
                    (Some("calendar"), Some("list")) => json!({"events":[]}),
                    (Some("health"), Some("today")) => json!({"steps":1250}),
                    (Some("location"), Some("where")) => {
                        json!({"latitude": -36.85, "longitude": 174.76, "accuracy_m": 12, "place": {"city": "Auckland"}})
                    }
                    _ => json!(null),
                };
                crate::machines::reply(
                    &home,
                    device,
                    &json!({"request_id": p["request_id"], "result": result}),
                )
                .unwrap();
            }
        });
    }
    asked
}

fn approval_card(hub: &EventHub) -> impl std::future::Future<Output = Value> + use<> {
    let mut events = hub.subscribe();
    async move {
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let event = events.recv().await.unwrap();
                if event.frame["params"]["type"] == "approval.request" {
                    break event.frame["params"]["payload"].clone();
                }
            }
        })
        .await
        .unwrap()
    }
}

/// Messages on a Mac: the bot reads conversations and drafts on a card; only
/// the user's Send sends, to the conversation the card named, with the text
/// the user left. Mail on the Mac drafts the same way, and Location finds
/// the phone.
#[tokio::test]
async fn a_macs_messages_and_mail_send_only_from_the_card_and_location_reads_the_phone() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    fs::write(
        h.join("profiles/owl/config.yaml"),
        "model:\n  provider: openai\n  default: fixture\ntools:\n  enabled_toolsets: [apple_messages, apple_mail, location, apple_calendar, apple_reminders, apple_contacts, apple_notes]\n",
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute("UPDATE bots SET approval_mode='off' WHERE name='owl'", [])
        .unwrap();
    let asked = paired_devices(h);
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    // Each Mac app's connector alone brings its tool: none needs setting up.
    for tool in [
        "hexbot_messages",
        "hexbot_mail",
        "hexbot_location",
        "hexbot_calendar",
        "hexbot_tasks",
        "hexbot_contacts",
        "hexbot_apple_notes",
    ] {
        assert!(s.tools.iter().any(|t| t["name"] == tool), "{tool}");
    }

    let chats = runtime
        .tool(&s, "hexbot_messages", &json!({"action":"chats"}))
        .await
        .unwrap();
    assert_eq!(chats["chats"][0]["name"], "Ana");
    assert_eq!(chats["device"], "device:mac");
    assert_eq!(chats["device_name"], "MacBook");

    // A conversation the Mac doesn't have shows no card.
    let unknown = runtime
        .tool(
            &s,
            "hexbot_messages",
            &json!({"action":"draft","chat":"nobody","text":"Hi"}),
        )
        .await
        .unwrap_err();
    assert!(
        unknown.message.contains("no such conversation"),
        "{}",
        unknown.message
    );

    let waiting = approval_card(&hub);
    let drafting = tokio::spawn({
        let (runtime, s) = (runtime.clone(), s.clone());
        async move {
            runtime
                .tool(&s, "hexbot_messages", &json!({"action":"draft","chat":"iMessage;-;+6421000000","text":"Running late"}))
                .await
        }
    });
    let shown = waiting.await;
    assert_eq!(shown["form"]["kind"], "email_draft");
    assert_eq!(shown["form"]["service"], "messages");
    assert_eq!(shown["form"]["service_name"], "Messages on MacBook");
    assert_eq!(shown["form"]["to"], json!(["Ana"]));
    assert_eq!(shown["form"]["body"], "Running late");
    assert!(
        !asked
            .lock()
            .unwrap()
            .iter()
            .any(|p| p["action"] == "deliver"),
        "a card sends nothing yet"
    );
    let respond = |p: Value| {
        let runtime = runtime.clone();
        async move { runtime.call("alice", "approval.respond", &p).await.unwrap() }
    };
    // Saving isn't a thing for a message, and an empty one can't go.
    let save = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"save","draft":{"body":"x"}});
    assert!(respond(save).await.is_err());
    let empty = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":{"body":"  "}});
    assert!(respond(empty).await.is_err());
    // An older app that let the user change To or Cc is refused, never sent
    // somewhere else; who it goes to is the card's.
    let moved = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":{"to":["+15550000000"],"body":"Running 10 minutes late"}});
    assert!(respond(moved).await.is_err());
    let copied = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":{"to":["Ana"],"cc":["dad@example.com"],"body":"Running 10 minutes late"}});
    assert!(respond(copied).await.is_err());
    let send = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"send","draft":{"to":["Ana"],"cc":[],"subject":"","body":"Running 10 minutes late"}});
    respond(send).await.unwrap();
    let result = drafting.await.unwrap().unwrap();
    assert_eq!(result["sent"], true);
    assert_eq!(result["text"], "Running 10 minutes late");
    {
        let asked = asked.lock().unwrap();
        let delivered: Vec<_> = asked.iter().filter(|p| p["action"] == "deliver").collect();
        assert_eq!(delivered.len(), 1);
        assert_eq!(delivered[0]["app"], "messages");
        assert_eq!(
            delivered[0]["args"],
            json!({"chat":"iMessage;-;+6421000000","text":"Running 10 minutes late"})
        );
    }

    // Mail on the Mac: found, then drafted on a card the user saves.
    let found = runtime
        .tool(
            &s,
            "hexbot_mail",
            &json!({"action":"search","account":"mac","query":"from:ana"}),
        )
        .await
        .unwrap();
    assert_eq!(found["account"], "mac");
    assert_eq!(found["messages"][0]["subject"], "Lunch");
    let waiting = approval_card(&hub);
    let drafting = tokio::spawn({
        let (runtime, s) = (runtime.clone(), s.clone());
        async move {
            runtime
                .tool(&s, "hexbot_mail", &json!({"action":"draft","account":"mac","to":["ana@example.com"],"subject":"Lunch","body":"Friday?"}))
                .await
        }
    });
    let shown = waiting.await;
    assert_eq!(shown["form"]["service"], "mac");
    assert_eq!(shown["form"]["service_name"], "Mail on MacBook");
    let save = json!({"session_id":id,"request_id":shown["request_id"],"choice":"once","mail_action":"save","draft":{"to":["ana@example.com"],"subject":"Lunch","body":"Friday at noon?"}});
    respond(save).await.unwrap();
    drafting.await.unwrap().unwrap();
    {
        let asked = asked.lock().unwrap();
        let mail = asked
            .iter()
            .rfind(|p| p["app"] == "mail" && p["action"] == "deliver")
            .unwrap();
        assert_eq!(mail["args"]["send"], false);
        assert_eq!(mail["args"]["draft"]["body"], "Friday at noon?");
    }

    // Location reads the phone first, and names it.
    let here = runtime
        .tool(&s, "hexbot_location", &json!({"action":"where"}))
        .await
        .unwrap();
    assert_eq!(here["account"], "phone");
    assert_eq!(here["device"], "device:phone");
    assert_eq!(here["place"]["city"], "Auckland");
    // The Mac doesn't share its place, so asking it says so.
    let mac = runtime
        .tool(
            &s,
            "hexbot_location",
            &json!({"action":"where","account":"mac"}),
        )
        .await
        .unwrap_err();
    assert_eq!(mac.code, 4210);
    assert!(
        mac.message.contains("No Mac shares Location"),
        "{}",
        mac.message
    );
}

#[tokio::test]
async fn a_teammate_gets_one_approved_read_in_the_parent_chat() {
    let (home, runtime, hub) = setup();
    let h = home.path();
    db::open(h).unwrap().execute_batch("INSERT INTO bots(name,owner_id) VALUES ('fox','alice');UPDATE bots SET approval_mode='off';").unwrap();
    let requests = paired_devices(h);
    crate::connectors::set_enabled(h, "owl", "location", true).unwrap();
    let session = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let args = json!({"device":"device:phone","service":"location","operation":"where","reason":"Choose a restaurant."});
    for choice in ["once", "always", "deny"] {
        let waiting = approval_card(&hub);
        let read = tokio::spawn({
            let (runtime, s, args) = (runtime.clone(), s.clone(), args.clone());
            async move { runtime.share_device_read(&s, "fox", &args).await }
        });
        let card = waiting.await;
        assert_eq!(card["choices"], json!(["once", "always", "deny"]));
        let title = card["command"].as_str().unwrap();
        assert!(
            ["owl", "iPhone", "fox"]
                .iter()
                .all(|word| title.contains(word))
        );
        runtime
            .call(
                "alice",
                "approval.respond",
                &json!({"session_id":session,"request_id":card["request_id"],"choice":choice}),
            )
            .await
            .unwrap()
            .unwrap();
        let result = read.await.unwrap();
        if choice == "always" {
            result.unwrap();
            use crate::device_access as access;
            let id = access::transfer(h, "device:phone", "owl", "fox", "location")
                .unwrap()
                .unwrap();
            assert!(
                access::transfer(h, "device:phone", "fox", "owl", "location")
                    .unwrap()
                    .is_none()
            );
            assert!(
                access::transfer(h, "device:phone", "owl", "fox", "phone_calendar")
                    .unwrap()
                    .is_none()
            );
            runtime.share_device_read(&s, "fox", &args).await.unwrap();
            access::revoke_transfer(h, "alice", &json!({"computer":"device:phone","id":id}))
                .await
                .unwrap();
        } else if choice == "once" {
            assert_eq!(result.unwrap()["result"]["place"]["city"], "Auckland");
        } else {
            assert_eq!(result.unwrap_err().code, 4302);
            assert_eq!(
                runtime
                    .share_device_read(&s, "fox", &args)
                    .await
                    .unwrap_err()
                    .code,
                4302
            );
            assert_eq!(
                runtime
                    .location_tool(&s, &json!({"action":"where"}))
                    .await
                    .unwrap()["place"]["city"],
                "Auckland"
            );
        }
    }
    assert_eq!(requests.lock().unwrap().len(), 4);
    assert!(crate::device_access::check(h, "fox", "location", "device:phone").is_err());
}

#[tokio::test]
async fn a_chat_can_ask_for_its_first_paired_screen_without_granting_a_terminal() {
    tokio::time::timeout(Duration::from_secs(30), paired_screen_approvals())
        .await
        .expect("screen approval or device reply stalled");
}

async fn paired_screen_approvals() {
    use crate::machines::{self, COMPUTER_USE, DESKTOP, TERMINAL};
    let (home, runtime, hub) = setup();
    let h = home.path();
    db::open(h)
        .unwrap()
        .execute_batch(
            "UPDATE bots SET approval_mode='off';
             INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at)
             VALUES ('mac','Hexbot on darwin','desktop','h1','alice',0);",
        )
        .unwrap();
    machines::set_computer_use(h, "owl", true).unwrap();
    machines::set(h, "vm", TERMINAL, "owl", false).unwrap();
    let id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert!(s.tools.iter().any(|t| t["name"] == COMPUTER_USE));
    let frozen = runtime.frozen_computers(&s).unwrap();
    assert_eq!(frozen, json!([]));
    let mac = "device:mac";
    let shot = json!({"computer":mac,"action":"screenshot"});
    let windows = json!({"computer":mac,"action":"windows"});
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let connection = machines::connection_id();
    let share = |connection, desktop| {
        machines::attach(
            h,
            "alice",
            "mac",
            connection,
            tx.clone(),
            &json!({"os":"macOS","desktop":desktop,"screen_grants":true}),
        )
        .unwrap();
    };
    share(connection, true);
    assert!(!runtime.tools_stale("alice", "owl", "first").unwrap());
    let list = runtime
        .device_tool(&s, &json!({"action":"list"}))
        .await
        .unwrap();
    assert_eq!(list["devices"][1]["id"], mac);
    assert_eq!(
        list["devices"][1]["screen"],
        json!({"allowed":false,"computer_use":true})
    );
    let respond = |choice: &str, card: Value| {
        assert_eq!(card["args"]["computer"], mac);
        assert!(
            card["reason"]
                .as_str()
                .unwrap()
                .contains("Hexbot on macOS (mac)")
        );
        assert_eq!(card["choices"], json!(["once", "always", "deny"]));
        let p = json!({"session_id":id,"request_id":card["request_id"],"choice":choice});
        let rt = runtime.clone();
        async move {
            rt.call("alice", "approval.respond", &p)
                .await
                .unwrap()
                .unwrap()
        }
    };
    let reply = |frame: Value, tool: &str| {
        let p = &frame["params"]["payload"];
        assert_eq!(p["kind"], "desktop");
        assert_eq!(p["tool"], tool);
        let result = json!({"content":[{"type":"text","text":"{}"}]});
        machines::reply(
            h,
            "mac",
            &json!({"request_id":p["request_id"],"result":result}),
        )
        .unwrap();
    };
    let step = |args| Box::pin(runtime.tool(&s, COMPUTER_USE, args));
    // Even in Bypass, no action or data before an owner decision.
    let click = json!({"computer":mac,"action":"click","coordinate":[10,20]});
    assert!(step(&click).await.is_err());
    machines::set_computer_use(h, "owl", false).unwrap();
    assert!(step(&shot).await.is_err());
    machines::set_computer_use(h, "owl", true).unwrap();
    for mode in ["blocked", "custom"] {
        crate::device_access::set_mode(
            h,
            "alice",
            &json!({"computer":mac,"bot":"owl","mode":mode}),
        )
        .await
        .unwrap();
        if mode == "blocked" {
            assert!(step(&shot).await.is_err());
        }
    }
    let card = approval_card(&hub);
    let (result, ()) = tokio::join!(step(&shot), async {
        let card = card.await;
        assert!(rx.try_recv().is_err());
        respond("once", card).await;
        reply(rx.recv().await.unwrap(), "computer_screenshot");
    });
    result.unwrap();
    assert!(!machines::has(h, "owl", mac, DESKTOP).unwrap());
    assert!(s.state.lock().unwrap().read_device_data);
    assert!(step(&click).await.is_err());
    let card = approval_card(&hub);
    let (result, _) = tokio::join!(step(&windows), async { respond("deny", card.await).await });
    assert_eq!(result.unwrap_err().code, 4302);
    assert_eq!(step(&shot).await.unwrap_err().code, 4302);
    assert!(rx.try_recv().is_err());
    // Auto reviews the rest of the turn after a tool's own card is refused.
    let denied = || runtime.session_settings(&s).unwrap()["stepDenied"].clone();
    assert!(denied().as_str().is_some_and(|step| !step.is_empty()));
    s.state.lock().unwrap().end_turn();
    assert!(denied().is_null());

    // A newer connection withdraws sharing while the first is still online.
    let card = approval_card(&hub);
    let (result, _) = tokio::join!(step(&shot), async {
        let card = card.await;
        share(machines::connection_id(), false);
        respond("always", card).await
    });
    assert!(result.is_err());
    assert!(!machines::has(h, "owl", mac, DESKTOP).unwrap());
    assert!(rx.try_recv().is_err());
    share(connection, true);
    // The same turn continues on the named screen. The next message
    // refreshes its prompt once, just like a change in Settings.
    let card = approval_card(&hub);
    let (result, ()) = tokio::join!(step(&shot), async {
        respond("always", card.await).await;
        for tool in [
            "computer_get_screen_size",
            "computer_screenshot",
            "computer_get_screen_size",
        ] {
            reply(rx.recv().await.unwrap(), tool);
        }
    });
    result.unwrap();
    assert!(machines::has(h, "owl", mac, DESKTOP).unwrap());
    assert!(!machines::has(h, "owl", mac, TERMINAL).unwrap());
    assert_eq!(runtime.frozen_computers(&s).unwrap(), frozen);
    assert!(runtime.tools_stale("alice", "owl", "first").unwrap());
    // Withdrawing sharing also stops a saved grant until the screen returns.
    share(machines::connection_id(), false);
    assert!(!machines::offers_screen(h, "mac"));
    assert!(step(&windows).await.is_err());
    assert!(rx.try_recv().is_err());
    share(connection, true);
    let (result, ()) = tokio::join!(step(&windows), async {
        reply(rx.recv().await.unwrap(), "computer_get_screen_size");
        reply(rx.recv().await.unwrap(), "computer_window_list");
    });
    result.unwrap();
    // Screen sharing does not authorize app input in Manual.
    db::open(h)
        .unwrap()
        .execute("UPDATE bots SET approval_mode='manual'", [])
        .unwrap();
    let launch = json!({"computer":mac,"action":"launch","app":"Notes"});
    let card = approval_card(&hub);
    let (result, ()) = tokio::join!(step(&launch), async {
        let prompt = card.await;
        assert_eq!(prompt["args"]["app"], "Notes");
        assert_eq!(prompt["choices"], json!(["session", "always", "deny"]));
        runtime
            .call(
                "alice",
                "approval.respond",
                &json!({
                    "session_id":id,"request_id":prompt["request_id"],"choice":"deny"
                }),
            )
            .await
            .unwrap()
            .unwrap();
    });
    assert!(result.is_err());
    machines::set(h, mac, "screen", "owl", false).unwrap();
    assert!(step(&shot).await.is_err());
    assert!(rx.try_recv().is_err());
    runtime.shutdown().await;
}

#[tokio::test]
async fn device_denials_cover_dedicated_tools_until_the_turn_ends() {
    let (home, runtime, _) = setup();
    let h = home.path();
    let requests = paired_devices(h);
    for id in [
        "apple_calendar",
        "phone_calendar",
        "apple_mail",
        "apple_messages",
        "phone_health",
        "location",
    ] {
        crate::connectors::set_enabled(h, "owl", id, true).unwrap();
    }
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let reads = [
        ("hexbot_calendar", json!({"action":"list","account":"mac"})),
        (
            "hexbot_calendar",
            json!({"action":"list","account":"phone"}),
        ),
        ("hexbot_mail", json!({"action":"search","account":"mac"})),
        ("hexbot_messages", json!({"action":"chats"})),
        ("hexbot_health", json!({"action":"today"})),
    ];
    s.state
        .lock()
        .unwrap()
        .denied_services
        .extend(["calendar", "apple_mail", "apple_messages", "health_steps"].map(String::from));
    for (tool, args) in &reads {
        assert_eq!(
            runtime.tool(&s, tool, args).await.unwrap_err().code,
            4302,
            "{tool} {args}"
        );
    }
    assert!(requests.lock().unwrap().is_empty());
    runtime
        .tool(&s, "hexbot_location", &json!({"action":"where"}))
        .await
        .unwrap();
    s.state.lock().unwrap().end_turn();
    for (tool, args) in &reads {
        runtime.tool(&s, tool, args).await.unwrap();
    }
    assert_eq!(requests.lock().unwrap().len(), reads.len() + 1);
}

#[tokio::test]
async fn todays_health_summary_stays_in_the_bots_own_chat() {
    for (surface, overrides) in [
        ("job", Some(json!({"job":"job-one"}))),
        ("heartbeat", Some(json!({"heartbeat":"check"}))),
        ("dream", None),
        ("chat", None),
    ] {
        let (home, runtime, _hub) = setup();
        let h = home.path();
        crate::connectors::set_enabled(h, "owl", "phone_health", true).unwrap();
        let requests = paired_devices(h);
        let tools = ["hexbot_devices"];
        let s = runtime
            .open_session_with_tools(
                "alice",
                "owl",
                "first",
                (surface == "dream").then_some(tools.as_slice()),
                overrides.as_ref(),
                false,
            )
            .await
            .unwrap();
        let list = runtime
            .tool(&s, "hexbot_devices", &json!({"action":"list"}))
            .await
            .unwrap();
        let phone = list["devices"]
            .as_array()
            .unwrap()
            .iter()
            .find(|device| device["id"] == "device:phone")
            .unwrap();
        let services = phone["services"].as_array().unwrap();
        let read = runtime
            .tool(
                &s,
                "hexbot_devices",
                &json!({"action":"read","device":"device:phone","service":"phone_health","operation":"today"}),
            )
            .await;
        if surface == "chat" {
            assert_eq!(read.unwrap()["result"]["steps"], 1250);
        } else {
            assert!(
                requests.lock().unwrap().is_empty(),
                "{surface} reached the phone"
            );
            assert!(read.is_err(), "{surface}");
        }
        assert_eq!(
            services
                .iter()
                .any(|service| service["id"] == "phone_health"),
            surface == "chat",
            "{surface}"
        );
        assert!(services.iter().any(|service| service["id"] == "location"));
    }
}

#[tokio::test]
async fn health_requires_a_live_grant_even_in_an_open_chat() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    crate::connectors::set_enabled(h, "owl", "phone_health", true).unwrap();
    let requests = paired_devices(h);
    let _id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    let args = json!({"action":"today"});
    assert!(
        runtime
            .tool(&s, "hexbot_health", &json!({"action":"write"}))
            .await
            .is_err()
    );
    let result = runtime.tool(&s, "hexbot_health", &args).await.unwrap();
    assert_eq!(result["summary"]["steps"], 1250);
    crate::connectors::set_enabled(h, "owl", "phone_health", false).unwrap();
    assert!(runtime.tool(&s, "hexbot_health", &args).await.is_err());
    assert_eq!(requests.lock().unwrap().len(), 1);
}

#[tokio::test]
async fn revoking_location_before_the_phone_replies_withholds_the_position() {
    let (home, runtime, _hub) = setup();
    let h = home.path();
    crate::connectors::set_enabled(h, "owl", "location", true).unwrap();
    let _id = open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    paired_devices(h);
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    crate::machines::attach(
        h,
        "alice",
        "phone",
        crate::machines::connection_id(),
        tx,
        &json!({"phone_location": true, "os": "iOS"}),
    )
    .unwrap();
    let args = json!({"action":"where"});
    let (answer, ()) = tokio::join!(runtime.tool(&s, "hexbot_location", &args), async {
        let frame = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let request = &frame["params"]["payload"];
        assert_eq!(request["app"], "location");
        crate::connectors::set_enabled(h, "owl", "location", false).unwrap();
        let late = crate::machines::reply(
            h,
            "phone",
            &json!({
                "request_id": request["request_id"], "result":{"latitude":1}
            }),
        )
        .unwrap_err();
        assert_eq!(late.code, 4204);
    });
    assert_eq!(answer.unwrap_err().code, 4302);
}

#[cfg(unix)]
#[tokio::test]
async fn a_paired_folder_needs_no_terminal_and_revocation_stops_a_pending_read() {
    use crate::machines;
    let (home, runtime, _) = setup();
    let h = home.path();
    db::open(h).unwrap().execute_batch("INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES ('mac','Laptop','desktop','h1','alice',0)").unwrap();
    let root = "4a18281c-b481-4b0c-b766-f8df4103d58a";
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let connection = machines::connection_id();
    let offer = json!({"name":"Laptop","os":"macOS","folders":[{"id":root,"name":"Notes"}]});
    machines::attach(h, "alice", "mac", connection, tx.clone(), &offer).unwrap();
    let grant = json!({"action":"share","computer":"device:mac","root":root,"path":"Notes","full":[],"bot":"owl"});
    let result = folders::manage(h, "alice", &grant).await.unwrap();
    let id = &result["folder"];
    open(&runtime).await;
    let s = runtime.sessions.lock().unwrap()["first"].clone();
    assert_eq!(
        folders::visible(h, "owl").unwrap()[0]["device"],
        "device:mac"
    );
    let read = json!({"folder":id,"path":"nested/status.txt","action":"read_file"});
    let (answer, ()) = tokio::join!(runtime.device_tool(&s, &read), async {
        let request = rx.recv().await.unwrap()["params"]["payload"].clone();
        assert_eq!(request["kind"], "folder");
        assert_eq!(request["args"]["root"], root);
        assert_eq!(request["args"]["path"], "nested/status.txt");
        machines::reply(
            h,
            "mac",
            &json!({"request_id":request["request_id"],"result":{"content":"ok"}}),
        )
        .unwrap();
    });
    assert_eq!(answer.unwrap()["content"], "ok");
    machines::detach(h, "mac", connection);
    assert!(folders::manage(h, "alice", &grant).await.is_err());
    assert!(runtime.device_tool(&s, &read).await.is_err());
    machines::attach(h, "alice", "mac", connection, tx, &offer).unwrap();
    let (answer, ()) = tokio::join!(runtime.device_tool(&s, &read), async {
        let request = rx.recv().await.unwrap()["params"]["payload"].clone();
        folders::manage(
            h,
            "alice",
            &json!({"action":"revoke","computer":"device:mac","bot":"owl","folder":id}),
        )
        .await
        .unwrap();
        assert_eq!(
            rx.recv().await.unwrap()["params"]["payload"]["kind"],
            "cancel"
        );
        assert!(
            machines::reply(
                h,
                "mac",
                &json!({"request_id":request["request_id"],"result":{"content":"late"}})
            )
            .is_err()
        );
    });
    assert!(answer.is_err());
    assert_eq!(folders::visible(h, "owl").unwrap(), json!([]));
}
