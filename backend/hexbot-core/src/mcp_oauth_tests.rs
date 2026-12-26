use super::*;
use crate::accounts::testing::{Asked, Log, serve};
use axum::{body::Bytes, http, response::IntoResponse};
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering::SeqCst},
};

/// An MCP server that is also its own sign-in service, as T3 Code is.
#[derive(Default)]
struct Rules {
    /// Codes and tokens are good until this is set.
    revoked: AtomicBool,
    /// Its tokens end at once and come with a refresh token.
    short: AtomicBool,
    /// Its tokens have ended and it can't renew them for now.
    down: AtomicBool,
    /// The resource document names this address instead of the server's own.
    resource: Mutex<Option<String>>,
    no_register: AtomicBool,
    no_pkce: AtomicBool,
}

async fn stand_in(rules: Arc<Rules>) -> (String, Log) {
    let log: Log = Default::default();
    let kept = log.clone();
    let app = axum::Router::new().fallback(
        move |method: http::Method, uri: http::Uri, headers: http::HeaderMap, body: Bytes| {
            let (log, rules) = (kept.clone(), rules.clone());
            async move {
                let header = |name: &str| {
                    headers
                        .get(name)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned()
                };
                let origin = format!("http://{}", header("host"));
                let form: HashMap<String, String> =
                    url::form_urlencoded::parse(&body).into_owned().collect();
                let sent: Value = serde_json::from_slice(&body).unwrap_or(Value::Null);
                log.lock().unwrap().push(Asked {
                    method: method.to_string(),
                    path: uri.path().to_owned(),
                    query: uri.query().unwrap_or("").to_owned(),
                    origin: origin.clone(),
                    headers: HashMap::from([("authorization".into(), header("authorization"))]),
                    body: body.to_vec(),
                });
                let json = |status: u16, value: Value| {
                    (http::StatusCode::from_u16(status).unwrap(), axum::Json(value))
                        .into_response()
                };
                match uri.path() {
                    "/mcp" => {
                        let known = ["Bearer first", "Bearer second"]
                            .contains(&header("authorization").as_str());
                        if !known || rules.revoked.load(SeqCst) || rules.down.load(SeqCst) {
                            return (
                                http::StatusCode::UNAUTHORIZED,
                                [(
                                    "www-authenticate",
                                    format!("Bearer resource_metadata=\"{origin}/.well-known/oauth-protected-resource/mcp\""),
                                )],
                            )
                                .into_response();
                        }
                        let result = match sent["method"].as_str().unwrap_or("") {
                            "initialize" => json!({"protocolVersion":"2025-03-26","capabilities":{},"serverInfo":{"name":"stand-in","version":"1"}}),
                            "tools/list" => json!({"tools":[{"name":"ping","inputSchema":{"type":"object"}}]}),
                            _ => json!({}),
                        };
                        json(200, json!({"jsonrpc":"2.0","id":sent["id"],"result":result}))
                    }
                    "/.well-known/oauth-protected-resource/mcp" => json(200, json!({
                        "resource": rules.resource.lock().unwrap().clone().unwrap_or(format!("{origin}/mcp")),
                        "authorization_servers":[origin],
                        "scopes_supported":["read","write"],
                    })),
                    "/.well-known/oauth-authorization-server" => {
                        let mut about = json!({
                            "issuer":origin,
                            "authorization_endpoint":format!("{origin}/authorize"),
                            "token_endpoint":format!("{origin}/token"),
                            "registration_endpoint":format!("{origin}/register"),
                            "revocation_endpoint":format!("{origin}/revoke"),
                            "code_challenge_methods_supported":["S256"],
                            "authorization_response_iss_parameter_supported":true,
                        });
                        if rules.no_register.load(SeqCst) {
                            about["registration_endpoint"] = Value::Null;
                        }
                        if rules.no_pkce.load(SeqCst) {
                            about["code_challenge_methods_supported"] = json!(["plain"]);
                        }
                        json(200, about)
                    }
                    "/register" => json(201, json!({"client_id":"hexbot-1","token_endpoint_auth_method":"none"})),
                    "/token" if rules.down.load(SeqCst) => json(503, json!({})),
                    "/token" if rules.revoked.load(SeqCst) => json(400, json!({"error":"invalid_grant"})),
                    "/token" => {
                        let first = form["grant_type"] == "authorization_code";
                        if first && form["code"] != "good" {
                            return json(400, json!({"error":"invalid_grant","error_description":"That code is no good"}));
                        }
                        let mut answer = json!({"token_type":"Bearer","access_token":if first {"first"} else {"second"},"expires_in":2_592_000});
                        if rules.short.load(SeqCst) {
                            answer["refresh_token"] = json!("again");
                            answer["expires_in"] = json!(if first { 1 } else { 3600 });
                        }
                        json(200, answer)
                    }
                    "/revoke" => json(200, json!({})),
                    _ => json(404, json!({})),
                }
            }
        },
    );
    (serve(app).await, log)
}

/// A daemon home with one bot, owl, and the server `tool` at `url` given to it.
async fn home_with(url: &str) -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    crate::db::migrate(home.path()).unwrap();
    std::fs::create_dir_all(home.path().join("profiles/owl")).unwrap();
    std::fs::write(home.path().join("profiles/owl/config.yaml"), "{}\n").unwrap();
    crate::db::open(home.path())
        .unwrap()
        .execute(
            "INSERT INTO bots(name,display_name,owner_id,created_at) VALUES('owl','Owl','local',1)",
            [],
        )
        .unwrap();
    rpc(
        home.path(),
        "hexbot.connectors.add_mcp",
        json!({"name":"tool","url":url,"bots":["owl"]}),
    )
    .await
    .unwrap();
    home
}

async fn rpc(home: &Path, method: &str, p: Value) -> Result<Value> {
    if let Some(result) = crate::accounts::call(home, "local", method, &p, 9119).await {
        return result;
    }
    crate::connectors::call(home, "local", method, &p)
        .await
        .expect("a known method")
}
fn row(home: &Path) -> Value {
    crate::connectors::get(home, None, "mcp:tool").unwrap()
}
fn bot_has_it(home: &Path) -> bool {
    crate::connectors::mcp_servers(home, "owl").unwrap()["tool"].is_object()
}
fn for_pi(home: &Path) -> Value {
    crate::connectors::pi_mcp_servers(home, "owl", &[json!("tool")])
        .unwrap()
        .pop()
        .unwrap_or(Value::Null)
}
async fn begin(home: &Path) -> Value {
    rpc(
        home,
        "hexbot.accounts.sign_in_start",
        json!({"service":"mcp:tool"}),
    )
    .await
    .unwrap()
}
fn asked(login: &Value, key: &str) -> String {
    url::Url::parse(login["url"].as_str().unwrap())
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == key)
        .map(|(_, v)| v.into_owned())
        .unwrap_or_default()
}
fn returned(login: &Value, origin: &str, rest: &str) -> String {
    format!(
        "{}?state={}&iss={}{rest}",
        login["redirect_uri"].as_str().unwrap(),
        url::form_urlencoded::byte_serialize(asked(login, "state").as_bytes()).collect::<String>(),
        url::form_urlencoded::byte_serialize(origin.as_bytes()).collect::<String>(),
    )
}
async fn finish_with(home: &Path, login: &Value, url: String) -> Result<Value> {
    rpc(
        home,
        "hexbot.accounts.sign_in_finish",
        json!({"login_id":login["login_id"],"url":url}),
    )
    .await
}
async fn sign_in(home: &Path, origin: &str) {
    let login = begin(home).await;
    let done = finish_with(home, &login, returned(&login, origin, "&code=good"))
        .await
        .unwrap();
    assert_eq!(done["status"], "done", "{done}");
}

#[tokio::test]
async fn a_server_that_wants_a_sign_in_reaches_no_bot_until_it_has_one() {
    let (origin, log) = stand_in(Default::default()).await;
    let home = home_with(&format!("{origin}/mcp")).await;
    let h = home.path();
    assert_eq!(row(h)["state_text"], "Needs a sign-in");
    assert_eq!(row(h)["ready"], false);
    assert!(!bot_has_it(h));

    let login = begin(h).await;
    assert_eq!(login["redirect_uri"], "http://127.0.0.1:9119/oauth/mcp");
    assert_eq!(asked(&login, "scope"), "read write");
    assert_eq!(asked(&login, "resource"), format!("{origin}/mcp"));
    assert_eq!(asked(&login, "code_challenge_method"), "S256");
    let url = returned(&login, &origin, "&code=good");
    let (ok, page) = callback(h, url.split_once('?').unwrap().1).await;
    assert!(ok, "{page}");
    let poll = json!({"login_id":login["login_id"]});
    assert_eq!(
        rpc(h, "hexbot.accounts.sign_in_poll", poll).await.unwrap()["status"],
        "done"
    );

    // The exchange proves the browser's sign-in is ours.
    let exchange = log
        .lock()
        .unwrap()
        .iter()
        .find(|a| a.path == "/token")
        .cloned()
        .unwrap();
    let form: HashMap<String, String> = url::form_urlencoded::parse(&exchange.body)
        .into_owned()
        .collect();
    assert_eq!(
        crate::accounts::challenge(&form["code_verifier"]),
        asked(&login, "code_challenge")
    );
    assert_eq!(form["resource"], format!("{origin}/mcp"));

    assert!(bot_has_it(h));
    assert_eq!(
        for_pi(h)["config"]["headers"]["Authorization"],
        "Bearer first"
    );
    let test = rpc(h, "hexbot.connectors.test", json!({"id":"mcp:tool"}))
        .await
        .unwrap();
    assert_eq!(
        (&test["ok"], &test["tool_count"]),
        (&json!(true), &json!(1))
    );
    // Nothing a client is sent holds the token.
    assert!(!row(h).to_string().contains("first"));
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = |p: &str| std::fs::metadata(h.join(p)).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode("accounts/mcp"), 0o700);
        assert_eq!(mode("accounts/mcp/tool.json"), 0o600);
    }
}

#[tokio::test]
async fn a_wrong_answer_never_signs_in() {
    let (origin, _) = stand_in(Default::default()).await;
    let home = home_with(&format!("{origin}/mcp")).await;
    let h = home.path();
    // Another service's answer, one without its name, a refusal, a bad code.
    for (issuer, rest, says) in [
        ("https://evil.example", "&code=good", "Another service"),
        ("", "&code=good", "Another service"),
        (origin.as_str(), "&error=access_denied", "declined"),
        (origin.as_str(), "&code=bad", "That code is no good"),
    ] {
        let login = begin(h).await;
        let url = returned(&login, issuer, rest);
        let end = finish_with(h, &login, url.clone()).await.unwrap();
        assert_eq!(end["status"], "error", "{end}");
        assert!(end["message"].as_str().unwrap().contains(says), "{end}");
        // Its state is spent, so the same address finishes nothing later.
        assert!(finish_with(h, &login, url).await.is_err());
    }
    // A state that isn't this sign-in's, and a sign-in another replaced.
    let old = begin(h).await;
    let login = begin(h).await;
    assert!(
        finish_with(h, &login, returned(&old, &origin, "&code=good"))
            .await
            .is_err()
    );
    let end = finish_with(h, &old, returned(&old, &origin, "&code=good"))
        .await
        .unwrap();
    assert_eq!(end["status"], "cancelled");
    assert!(!bot_has_it(h));
}

#[tokio::test]
async fn a_renewed_token_keeps_the_revision_and_a_refused_one_signs_out() {
    let rules = Arc::new(Rules::default());
    rules.short.store(true, SeqCst);
    let (origin, _) = stand_in(rules.clone()).await;
    let home = home_with(&format!("{origin}/mcp")).await;
    let h = home.path();
    sign_in(h, &origin).await;
    let before = for_pi(h);
    let servers = crate::connectors::mcp_servers(h, "owl").unwrap();

    // The service is down as the token ends: the sign-in waits for it.
    rules.down.store(true, SeqCst);
    let test = rpc(h, "hexbot.connectors.test", json!({"id":"mcp:tool"}))
        .await
        .unwrap();
    assert_eq!(test["ok"], false, "{test}");
    assert!(bot_has_it(h));
    rules.down.store(false, SeqCst);

    renew(h, &servers).await;
    let after = for_pi(h);
    assert_eq!(after["config"]["headers"]["Authorization"], "Bearer second");
    assert_eq!(before["revision"], after["revision"]);
    assert_ne!(before["credential"], after["credential"]);

    // A test uses a token that still works as it is; a bot may be using it too.
    renew_one(h, "tool", &servers["tool"], 0.0).await;
    assert_eq!(for_pi(h), after);

    // The user took the grant back at the service: the next turn notices, and
    // a test says so.
    rules.revoked.store(true, SeqCst);
    verify(h, &servers).await;
    assert_eq!(row(h)["state_text"], "Sign in again");
    let test = rpc(h, "hexbot.connectors.test", json!({"id":"mcp:tool"}))
        .await
        .unwrap();
    assert_eq!(test["sign_in"], true, "{test}");
    assert_eq!(row(h)["state_text"], "Sign in again");
    assert!(!bot_has_it(h));
}

#[tokio::test]
async fn a_grant_stays_with_the_address_it_was_given_for() {
    let (origin, log) = stand_in(Default::default()).await;
    let home = home_with(&format!("{origin}/mcp")).await;
    let h = home.path();
    sign_in(h, &origin).await;
    // Pointed elsewhere, the server is sent nothing.
    common::update_config(h, |c| {
        c["mcp_servers"]["tool"]["url"] = json!("https://elsewhere.example/mcp");
        Ok(())
    })
    .unwrap();
    assert!(for_pi(h)["config"]["headers"].is_null());
    // A check of the old address that ends only now marks nothing.
    let grant = std::fs::read(h.join("accounts/mcp/tool.json")).unwrap();
    std::fs::remove_file(h.join("accounts/mcp/tool.json")).unwrap();
    let old = json!({"url":format!("{origin}/mcp")});
    assert!(!check(h, "tool", &old).await);
    std::fs::write(h.join("accounts/mcp/tool.json"), grant).unwrap();
    common::update_config(h, |c| {
        c["mcp_servers"]["tool"]["url"] = json!(format!("{origin}/mcp"));
        Ok(())
    })
    .unwrap();
    // Signing out tells the service, and the server waits for a new sign-in.
    let out = json!({"service":"mcp:tool"});
    rpc(h, "hexbot.accounts.disconnect", out).await.unwrap();
    assert!(log.lock().unwrap().iter().any(|a| a.path == "/revoke"));
    assert_eq!(row(h)["state_text"], "Needs a sign-in");
    assert!(!bot_has_it(h));
    // Its own Authorization header takes the sign-in's place.
    let keyed = json!({"name":"tool","url":format!("{origin}/mcp"),"headers":{"Authorization":"Bearer mine"}});
    rpc(h, "hexbot.connectors.add_mcp", keyed).await.unwrap();
    assert!(bot_has_it(h));
    assert_eq!(
        for_pi(h)["config"]["headers"]["Authorization"],
        "Bearer mine"
    );
    rpc(h, "hexbot.connectors.remove_mcp", json!({"name":"tool"}))
        .await
        .unwrap();
    assert!(!h.join("accounts/mcp/tool.json").exists());
}

#[tokio::test]
async fn an_unsafe_sign_in_service_is_refused() {
    let rules = Arc::new(Rules::default());
    let (origin, log) = stand_in(rules.clone()).await;
    let home = home_with(&format!("{origin}/mcp")).await;
    let refusal = async || {
        rpc(
            home.path(),
            "hexbot.accounts.sign_in_start",
            json!({"service":"mcp:tool"}),
        )
        .await
        .unwrap_err()
        .message
    };
    *rules.resource.lock().unwrap() = Some("https://other.example/mcp".into());
    assert_eq!(refusal().await, MISMATCH);
    *rules.resource.lock().unwrap() = None;
    rules.no_pkce.store(true, SeqCst);
    assert!(refusal().await.contains("PKCE"));
    rules.no_pkce.store(false, SeqCst);
    rules.no_register.store(true, SeqCst);
    assert!(refusal().await.contains("Authorization header"));
    assert!(!log.lock().unwrap().iter().any(|a| a.path == "/register"));
    // A server on the internet can't send Hexbot to this computer or network.
    for inside in ["http://127.0.0.1:8080/token", "https://192.168.1.1/token"] {
        assert!(client_for("https://1.1.1.1/mcp", inside).await.is_err());
        assert!(client_for(&format!("{origin}/mcp"), inside).await.is_ok());
    }
    assert!(secure("http://192.168.1.4/mcp").is_err());
    assert!(secure("http://localhost:3773/mcp").is_ok());
}

#[test]
fn a_challenge_is_read_whatever_its_order() {
    let header = r#"Bearer error="invalid_token", scope="a b", resource_metadata="https://x/y""#;
    assert_eq!(
        challenge_value(header, "resource_metadata").unwrap(),
        "https://x/y"
    );
    assert_eq!(challenge_value(header, "scope").unwrap(), "a b");
    assert_eq!(challenge_value("Bearer max_scope=x", "scope"), None);
}
