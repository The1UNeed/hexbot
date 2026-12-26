//! Browser sign-in (OAuth) for MCP servers reached by URL.
//!
//! A server that wants a sign-in answers 401 and says where its sign-in
//! service is. Hexbot registers itself there, sends the user's browser with
//! PKCE, and keeps the grant in `accounts/mcp/<server>.json`, which no bot
//! shell can read (`credential-policy.json`). The token goes only to the
//! address it was granted for: a server whose URL changed must sign in again.
//!
//! The same file without a token marks a server known to need a sign-in, so
//! it reaches no bot until the user has signed in.
//!
//! The browser returns to `/oauth/mcp` on the daemon's own loopback port or
//! the desktop app's (`return_port`). A browser elsewhere can't load that
//! page, so its address is pasted back, as for Google without Hex Connect.
//! The client methods are `hexbot.accounts.*` with the service `mcp:<server>`.
use crate::{Error, Result, common};
use base64::Engine;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Mutex, OnceLock},
    time::Duration,
};

/// A sign-in service that is slow must not hold up a bot's turn for long.
const SECONDS: u64 = 10;
const MAX_BYTES: usize = 1_000_000;
/// Tokens with less than this left are renewed before a turn starts.
const RENEW_BEFORE: f64 = 15.0 * 60.0;

fn failed(message: impl Into<String>) -> Error {
    Error::new(4211, message)
}

// --- The grant ------------------------------------------------------------

fn path(home: &Path, server: &str) -> Option<PathBuf> {
    // A hand-written config can name a server anything; the name is a file here.
    let safe = !server.is_empty()
        && server.len() <= 64
        && server
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'-' || c == b'_');
    safe.then(|| home.join("accounts/mcp").join(format!("{server}.json")))
}

/// The address a server signs in for. None when it can't: a command, an
/// address with a `${VALUE}` in it, or one given its own Authorization header.
fn address(entry: &Value) -> Option<&str> {
    let url = entry["url"].as_str().filter(|url| !url.contains("${"))?;
    let own_key = entry["headers"]
        .as_object()
        .is_some_and(|h| h.keys().any(|k| k.eq_ignore_ascii_case("authorization")));
    (entry["transport"] != "sse" && !own_key).then_some(url)
}

fn read(home: &Path, server: &str, entry: &Value) -> Option<Value> {
    let url = address(entry)?;
    let grant: Value = serde_json::from_slice(&std::fs::read(path(home, server)?).ok()?).ok()?;
    (grant["url"] == url).then_some(grant)
}

fn write(home: &Path, server: &str, grant: &Value) -> Result<()> {
    let file = path(home, server).ok_or_else(|| Error::new(4202, "invalid MCP server name"))?;
    let dir = file.parent().expect("accounts/mcp");
    std::fs::create_dir_all(dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        for dir in [dir, dir.parent().expect("accounts")] {
            std::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700))?;
        }
    }
    common::atomic_write(
        &file,
        &serde_json::to_vec_pretty(grant).map_err(|e| Error::new(5200, e.to_string()))?,
    )
}

/// The token to send now, or None when the grant has none that still works.
fn token(grant: &Value) -> Option<&str> {
    let live = grant["expires_at"]
        .as_f64()
        .is_none_or(|at| at > common::now() || grant["refresh_token"].is_string());
    grant["access_token"]
        .as_str()
        .filter(|t| live && !t.is_empty())
}

/// What settings show of a server's sign-in, never its tokens: null for a
/// server that isn't known to need one.
pub(crate) fn summary(home: &Path, server: &str, entry: &Value) -> Value {
    read(home, server, entry).map_or(Value::Null, |grant| {
        json!({
            "service": format!("mcp:{server}"),
            "signed_in": token(&grant).is_some(),
            // It worked once, so the user signs in again.
            "expired": token(&grant).is_none() && grant["connected_at"].is_number(),
        })
    })
}

/// Known to need a sign-in it doesn't have.
pub(crate) fn needed(home: &Path, server: &str, entry: &Value) -> bool {
    read(home, server, entry).is_some_and(|grant| token(&grant).is_none())
}

/// `entry` with its token, and which grant that is. Without a sign-in it
/// comes back as it was.
pub(crate) fn signed(home: &Path, server: &str, entry: &Value) -> (Value, Value) {
    let mut entry = entry.clone();
    let Some(grant) = read(home, server, &entry) else {
        return (entry, Value::Null);
    };
    if let Some(token) = token(&grant) {
        if !entry["headers"].is_object() {
            entry["headers"] = json!({});
        }
        entry["headers"]["Authorization"] = json!(format!("Bearer {token}"));
    }
    (entry, grant["connected_at"].clone())
}

/// Drops a removed server's grant, and takes it back where the service can.
pub(crate) fn forget(home: &Path, server: &str) {
    cancel_pending(home, server, "The server was removed.");
    let Some(file) = path(home, server) else {
        return;
    };
    let grant = std::fs::read(&file)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok());
    let _ = std::fs::remove_file(file);
    if let (Some(grant), Ok(runtime)) = (grant, tokio::runtime::Handle::try_current()) {
        runtime.spawn(async move { revoke(&grant).await });
    }
}

// --- Discovery ------------------------------------------------------------

fn http() -> Result<reqwest::Client> {
    crate::http::client(SECONDS, 0).map_err(|e| Error::new(5240, e.to_string()))
}

/// A client for an address that a server, or its sign-in service, named. The
/// internet must not send Hexbot to this computer or into its network: only a
/// server that is there itself may.
async fn client_for(server: &str, target: &str) -> Result<reqwest::Client> {
    let (from, to) = (secure(server)?, secure(target)?);
    let private = loopback(&from)
        || common::url_addresses(&from, false).await.is_err()
            && common::url_addresses(&from, true).await.is_ok();
    let refused = || failed("The server's sign-in service has an address Hexbot doesn't trust.");
    if loopback(&to) && !loopback(&from) {
        return Err(refused());
    }
    let addresses = common::url_addresses(&to, private)
        .await
        .map_err(|_| refused())?;
    reqwest::Client::builder()
        .timeout(Duration::from_secs(SECONDS))
        .redirect(reqwest::redirect::Policy::none())
        // A proxy would look the name up again and skip the check.
        .no_proxy()
        .resolve_to_addrs(to.host_str().unwrap_or(""), &addresses)
        .build()
        .map_err(|e| Error::new(5240, e.to_string()))
}

fn loopback(url: &url::Url) -> bool {
    matches!(url.host_str(), Some("127.0.0.1" | "localhost" | "[::1]"))
}

/// Only HTTPS, or plain HTTP on this computer, may carry a code or a token.
fn secure(url: &str) -> Result<url::Url> {
    let parsed = url::Url::parse(url)
        .map_err(|_| failed("The server's sign-in service has an invalid address."))?;
    if parsed.scheme() == "https" || parsed.scheme() == "http" && loopback(&parsed) {
        Ok(parsed)
    } else {
        Err(failed(
            "Signing in needs an https:// address, or localhost on the daemon's computer.",
        ))
    }
}

async fn body(response: reqwest::Response) -> Result<(u16, Value)> {
    let status = response.status().as_u16();
    let bytes = crate::http::bytes(
        response,
        MAX_BYTES,
        |e| Error::new(5240, e.to_string()),
        Error::new(5240, "The sign-in service answered with too much."),
    )
    .await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

fn unreachable(_: reqwest::Error) -> Error {
    Error::new(5240, "The sign-in service could not be reached.")
}

async fn document(server: &str, url: &str) -> Option<Value> {
    let response = client_for(server, url)
        .await
        .ok()?
        .get(url)
        .header("accept", "application/json")
        .send()
        .await
        .ok()?;
    let (status, value) = body(response).await.ok()?;
    (status == 200 && value.is_object()).then_some(value)
}

/// `/.well-known/<name>` for `url`, with its path after it, then without.
fn well_known(url: &url::Url, name: &str) -> Vec<String> {
    let origin = url.origin().ascii_serialization();
    let path = url.path().trim_end_matches('/');
    let mut all = vec![format!("{origin}/.well-known/{name}{path}")];
    if !path.is_empty() {
        all.push(format!("{origin}/.well-known/{name}"));
    }
    all
}

/// One value of a `WWW-Authenticate: Bearer` challenge.
fn challenge_value(header: &str, key: &str) -> Option<String> {
    let mut rest = header;
    while let Some(at) = rest.find(key) {
        let starts = at == 0
            || !rest.as_bytes()[at - 1].is_ascii_alphanumeric() && rest.as_bytes()[at - 1] != b'_';
        let after = &rest[at + key.len()..];
        if let Some(value) = after.strip_prefix('=').filter(|_| starts) {
            return Some(match value.strip_prefix('"') {
                Some(quoted) => quoted.split('"').next().unwrap_or("").to_owned(),
                None => value.split([',', ' ']).next().unwrap_or("").to_owned(),
            });
        }
        rest = after;
    }
    None
}

/// Where and how a server signs its users in.
struct Service {
    issuer: String,
    authorize: String,
    token: String,
    register: Option<String>,
    revoke: Option<String>,
    /// It names itself in its answer, so an answer without a name is refused.
    names_itself: bool,
    /// How a client given a secret sends it.
    basic_only: bool,
    resource: String,
    scope: Option<String>,
}

/// The server's first answer, asked with `token` when there is one.
async fn hello(url: &str, token: Option<&str>) -> Result<reqwest::Response> {
    let mut request = http()?
        .post(url)
        .header("accept", "application/json, text/event-stream");
    if let Some(token) = token {
        request = request.header("authorization", token);
    }
    request
        .json(
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
                "protocolVersion":"2025-06-18","capabilities":{},
                "clientInfo":{"name":"hexbot","version":env!("CARGO_PKG_VERSION")}
            }}),
        )
        .send()
        .await
        .map_err(|_| Error::new(5240, "The server could not be reached."))
}

/// Asks `url` whether it needs a sign-in: None when it answers without one,
/// or refuses without saying where to sign in (it wants a key instead).
async fn discover(url: &str) -> Result<Option<Service>> {
    let server = secure(url)?;
    let response = hello(url, None).await?;
    if response.status().as_u16() != 401 {
        return Ok(None);
    }
    let challenge = response
        .headers()
        .get(reqwest::header::WWW_AUTHENTICATE)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("")
        .to_owned();
    let mut places: Vec<String> = challenge_value(&challenge, "resource_metadata")
        .filter(|url| secure(url).is_ok())
        .into_iter()
        .collect();
    places.extend(well_known(&server, "oauth-protected-resource"));
    let mut about = Value::Null;
    for place in places {
        if let Some(found) = document(url, &place).await {
            about = found;
            break;
        }
    }
    // A document about another server must not name this one's sign-in service.
    if let Some(resource) = about["resource"].as_str() {
        let theirs = url::Url::parse(resource).map_err(|_| failed(MISMATCH))?;
        let prefix = theirs.path().trim_end_matches('/');
        let within = server
            .path()
            .strip_prefix(prefix)
            .is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        if theirs.origin() != server.origin() || !within {
            return Err(failed(MISMATCH));
        }
    }
    // Servers from before resource metadata are their own sign-in service.
    let issuer = about["authorization_servers"][0]
        .as_str()
        .map(str::to_owned)
        .unwrap_or_else(|| server.origin().ascii_serialization());
    let place = secure(&issuer)?;
    let mut places = vec![];
    places.extend(
        well_known(&place, "oauth-authorization-server")
            .into_iter()
            .next(),
    );
    places.extend(
        well_known(&place, "openid-configuration")
            .into_iter()
            .next(),
    );
    if !place.path().trim_end_matches('/').is_empty() {
        places.push(format!(
            "{}/.well-known/openid-configuration",
            issuer.trim_end_matches('/')
        ));
    }
    let mut found = None;
    for place in places {
        found = document(url, &place).await;
        if found.is_some() {
            break;
        }
    }
    let Some(found) = found else {
        return Ok(None);
    };
    let text = |key: &str| found[key].as_str().map(str::to_owned);
    let same = |a: &str, b: &str| a.trim_end_matches('/') == b.trim_end_matches('/');
    if !text("issuer").is_some_and(|name| same(&name, &issuer)) {
        return Err(failed(
            "The server's sign-in service goes by another name than the server gives it.",
        ));
    }
    if !lists(&found["code_challenge_methods_supported"], "S256") {
        return Err(failed(
            "The server's sign-in service doesn't support secure sign-in (PKCE).",
        ));
    }
    let (Some(authorize), Some(token)) = (text("authorization_endpoint"), text("token_endpoint"))
    else {
        return Err(failed("The server's sign-in service is incomplete."));
    };
    secure(&authorize)?;
    secure(&token)?;
    let mut scope = challenge_value(&challenge, "scope").or_else(|| {
        let all = about["scopes_supported"].as_array()?;
        let all: Vec<_> = all.iter().filter_map(Value::as_str).collect();
        (!all.is_empty()).then(|| all.join(" "))
    });
    // Asks for a grant that renews itself where the service offers one.
    if let Some(scope) = &mut scope
        && lists(&found["scopes_supported"], "offline_access")
        && !scope.split(' ').any(|s| s == "offline_access")
    {
        scope.push_str(" offline_access");
    }
    let methods = &found["token_endpoint_auth_methods_supported"];
    Ok(Some(Service {
        register: text("registration_endpoint").filter(|url| secure(url).is_ok()),
        revoke: text("revocation_endpoint").filter(|url| secure(url).is_ok()),
        names_itself: found["authorization_response_iss_parameter_supported"] == true,
        basic_only: !lists(methods, "client_secret_post"),
        resource: about["resource"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| url.to_owned()),
        issuer: text("issuer").unwrap_or(issuer),
        authorize,
        token,
        scope,
    }))
}
const MISMATCH: &str = "The server's sign-in details are for another server.";

fn lists(list: &Value, item: &str) -> bool {
    list.as_array()
        .is_some_and(|all| all.iter().any(|v| v == item))
}

/// Finds out whether a server just added, or one whose test failed, wants a
/// sign-in, and remembers it. True when it does and has none.
pub(crate) async fn check(home: &Path, server: &str, entry: &Value) -> bool {
    let Some(url) = address(entry) else {
        return false;
    };
    if read(home, server, entry).is_some() {
        return needed(home, server, entry);
    }
    if !matches!(discover(url).await, Ok(Some(_))) {
        return false;
    }
    let _lock = common::credentials_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // The server may have moved, and even been signed in to, while it answered.
    let now = common::read_config(home).unwrap_or_default()["mcp_servers"][server].clone();
    if address(&now) == Some(url) && read(home, server, entry).is_none() {
        let _ = write(home, server, &json!({"url":url}));
    }
    needed(home, server, entry)
}

/// The server refused the token itself. One that can be renewed is, and only
/// the service's no to that ends the sign-in; without a refresh token the user
/// has to sign in again. `sent` holds the token's header as sent, so a newer
/// sign-in stays.
pub(crate) async fn refused(home: &Path, server: &str, entry: &Value, sent: &Value) {
    {
        let _lock = common::credentials_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let Some(mut grant) = read(home, server, entry).filter(|_| {
            signed(home, server, entry).0["headers"]["Authorization"]
                == sent["headers"]["Authorization"]
        }) else {
            return;
        };
        if grant["refresh_token"].is_string() {
            grant["expires_at"] = json!(0);
        } else {
            end(&mut grant);
        }
        let _ = write(home, server, &grant);
    }
    renew_one(home, server, entry, 0.0).await;
}

fn end(grant: &mut Value) {
    for key in ["access_token", "refresh_token", "expires_at"] {
        grant[key] = Value::Null;
    }
}

// --- Sign-in --------------------------------------------------------------

#[derive(Clone)]
struct Client {
    id: String,
    secret: Option<String>,
    basic: bool,
}
impl Client {
    /// Adds the client to a request to the token or revocation endpoint.
    fn sign(
        &self,
        request: reqwest::RequestBuilder,
        form: &mut Vec<(&'static str, String)>,
    ) -> reqwest::RequestBuilder {
        match &self.secret {
            Some(secret) if self.basic => {
                let encode = |v: &str| {
                    url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>()
                };
                let pair = format!("{}:{}", encode(&self.id), encode(secret));
                return request.header(
                    "authorization",
                    format!(
                        "Basic {}",
                        base64::engine::general_purpose::STANDARD.encode(pair)
                    ),
                );
            }
            Some(secret) => form.push(("client_secret", secret.clone())),
            None => {}
        }
        form.push(("client_id", self.id.clone()));
        request
    }
    fn saved(grant: &Value) -> Self {
        Self {
            id: grant["client_id"].as_str().unwrap_or("").to_owned(),
            secret: grant["client_secret"].as_str().map(str::to_owned),
            basic: grant["client_basic"] == true,
        }
    }
}

#[derive(Clone)]
struct Login {
    home: PathBuf,
    caller: String,
    server: String,
    url: String,
    client: Client,
    issuer: String,
    names_itself: bool,
    token: String,
    revoke: Option<String>,
    resource: String,
    public: Value,
    state: String,
    verifier: String,
    redirect_uri: String,
    deadline: f64,
}
fn logins() -> &'static Mutex<HashMap<String, Login>> {
    static LOGINS: OnceLock<Mutex<HashMap<String, Login>>> = OnceLock::new();
    LOGINS.get_or_init(Default::default)
}
fn cancel_pending(home: &Path, server: &str, why: &str) {
    for e in logins().lock().unwrap().values_mut() {
        if e.home == home && e.server == server && e.public["status"] == "pending" {
            e.public["status"] = json!("cancelled");
            e.public["message"] = json!(why);
        }
    }
}
/// Whether `id` is a sign-in to an MCP server, and not to Google or Microsoft.
pub(crate) fn owns(id: &str) -> bool {
    logins().lock().unwrap().contains_key(id)
}

fn entry(home: &Path, server: &str) -> Result<Value> {
    Some(common::read_config(home)?["mcp_servers"][server].clone())
        .filter(Value::is_object)
        .ok_or_else(|| Error::new(4213, format!("unknown MCP server: {server}")))
}

/// Registers Hexbot with the sign-in service, for this return address.
async fn register(server: &str, service: &Service, redirect_uri: &str) -> Result<Client> {
    let Some(url) = &service.register else {
        return Err(failed(
            "This server doesn't let apps sign in on their own. Create a token with the service and add it as an Authorization header.",
        ));
    };
    let mut ask = json!({
        "client_name": "Hexbot",
        "client_uri": "https://hexbot.app",
        "redirect_uris": [redirect_uri],
        "grant_types": ["authorization_code", "refresh_token"],
        "response_types": ["code"],
        "token_endpoint_auth_method": "none",
        "application_type": "native",
    });
    if let Some(scope) = &service.scope {
        ask["scope"] = json!(scope);
    }
    let response = client_for(server, url)
        .await?
        .post(url)
        .json(&ask)
        .send()
        .await
        .map_err(unreachable)?;
    let (status, data) = body(response).await?;
    let id = data["client_id"].as_str().unwrap_or("").to_owned();
    if status >= 400 || id.is_empty() {
        return Err(failed(format!(
            "The sign-in service would not accept Hexbot{}.",
            reason(&data)
        )));
    }
    // Asked for none; a service may still insist on a secret.
    let secret = data["client_secret"]
        .as_str()
        .filter(|_| data["token_endpoint_auth_method"] != "none")
        .map(str::to_owned);
    let basic = match data["token_endpoint_auth_method"].as_str() {
        Some(method) => method == "client_secret_basic",
        None => service.basic_only,
    };
    Ok(Client { id, secret, basic })
}

/// ": <what the service said>", short enough to show.
fn reason(data: &Value) -> String {
    data["error_description"]
        .as_str()
        .or(data["error"].as_str())
        .and_then(|d| d.lines().next())
        .map(|d| format!(": {}", d.chars().take(160).collect::<String>()))
        .unwrap_or_default()
}

pub(crate) async fn start(home: &Path, caller: &str, server: &str, port: u16) -> Result<Value> {
    let entry = entry(home, server)?;
    let url = address(&entry).ok_or_else(|| {
        failed("This server doesn't take a browser sign-in. It runs as a command, uses an old connection type, or has its own Authorization header.")
    })?;
    let service = discover(url).await?.ok_or_else(|| {
        failed(
            "This server doesn't ask for a browser sign-in. If it needs a key, add it as a header.",
        )
    })?;
    let redirect_uri = format!("http://127.0.0.1:{port}/oauth/mcp");
    let client = register(url, &service, &redirect_uri).await?;
    let (state, verifier) = (crate::accounts::random(32), crate::accounts::random(64));
    let mut to = secure(&service.authorize)?;
    {
        let mut query = to.query_pairs_mut();
        query
            .append_pair("response_type", "code")
            .append_pair("client_id", &client.id)
            .append_pair("redirect_uri", &redirect_uri)
            .append_pair("code_challenge", &crate::accounts::challenge(&verifier))
            .append_pair("code_challenge_method", "S256")
            .append_pair("state", &state)
            .append_pair("resource", &service.resource);
        if let Some(scope) = &service.scope {
            query.append_pair("scope", scope);
        }
    }
    let id = common::id();
    let public = json!({"login_id":id,"service":format!("mcp:{server}"),"mode":"browser","status":"pending","url":to.to_string(),"redirect_uri":redirect_uri,"message":""});
    cancel_pending(home, server, "Replaced by another sign-in.");
    let now = common::now();
    let mut all = logins().lock().unwrap();
    all.retain(|_, e| e.deadline + 900.0 > now);
    all.insert(
        id,
        Login {
            home: home.to_path_buf(),
            caller: caller.to_owned(),
            server: server.to_owned(),
            url: url.to_owned(),
            client,
            issuer: service.issuer,
            names_itself: service.names_itself,
            token: service.token,
            revoke: service.revoke,
            resource: service.resource,
            public: public.clone(),
            state,
            verifier,
            redirect_uri,
            deadline: now + 900.0,
        },
    );
    Ok(public)
}

pub(crate) fn poll(home: &Path, caller: &str, id: &str, cancel: bool) -> Result<Value> {
    let mut all = logins().lock().unwrap();
    let entry = all
        .get_mut(id)
        .filter(|e| e.home == home && e.caller == caller)
        .ok_or_else(|| Error::new(4210, "Unknown sign-in."))?;
    if entry.public["status"] == "pending" {
        if cancel {
            entry.public["status"] = json!("cancelled");
            entry.public["message"] = json!("Sign-in cancelled.");
        } else if common::now() >= entry.deadline {
            entry.public["status"] = json!("error");
            entry.public["message"] =
                json!("The sign-in timed out. Start again when you are ready.");
        }
    }
    Ok(entry.public.clone())
}

/// A token answer as the grant keeps it. The token goes into a header and a
/// config whose `${VALUES}` are filled in, so it may hold neither kind of break.
fn tokens(data: &Value) -> Option<(Value, Value)> {
    let good = |v: &&str| !v.is_empty() && v.bytes().all(|c| c.is_ascii_graphic() && c != b'$');
    let access = data["access_token"].as_str().filter(good)?;
    if !data["token_type"]
        .as_str()
        .is_none_or(|t| t.eq_ignore_ascii_case("bearer"))
    {
        return None;
    }
    Some((
        json!(access),
        // Without a lifetime it is good until the server refuses it.
        data["expires_in"]
            .as_f64()
            .map_or(Value::Null, |s| json!(common::now() + s)),
    ))
}

async fn exchange(login: &Login, code: &str) -> Result<Value> {
    let mut form = vec![
        ("grant_type", "authorization_code".to_owned()),
        ("code", code.to_owned()),
        ("redirect_uri", login.redirect_uri.clone()),
        ("code_verifier", login.verifier.clone()),
        ("resource", login.resource.clone()),
    ];
    let client = client_for(&login.url, &login.token).await?;
    let request = login.client.sign(client.post(&login.token), &mut form);
    let (status, data) = body(request.form(&form).send().await.map_err(unreachable)?).await?;
    let (access, expires) = tokens(&data)
        .filter(|_| status < 400)
        .ok_or_else(|| failed(format!("The sign-in was refused{}.", reason(&data))))?;
    Ok(json!({
        "url": login.url,
        "issuer": login.issuer,
        "token_endpoint": login.token,
        "revocation_endpoint": login.revoke,
        "resource": login.resource,
        "client_id": login.client.id,
        "client_secret": login.client.secret,
        "client_basic": login.client.basic,
        "access_token": access,
        "refresh_token": data["refresh_token"],
        "expires_at": expires,
        "connected_at": common::now(),
    }))
}

/// Finishes a sign-in from the browser's return to `/oauth/mcp` (by its
/// state) or from an address the user pasted (by login and state).
pub(crate) async fn finish(
    home: &Path,
    caller: Option<&str>,
    login_id: Option<&str>,
    url: &str,
) -> Result<Value> {
    let back = url::Url::parse(url.trim()).map_err(|_| {
        Error::new(
            4202,
            "Paste the whole address, starting with http://127.0.0.1.",
        )
    })?;
    let get = |key: &str| {
        back.query_pairs()
            .find(|(k, _)| k == key)
            .map(|(_, v)| v.into_owned())
            .filter(|v| !v.is_empty())
    };
    let state = get("state").ok_or_else(|| {
        Error::new(
            4202,
            "That address holds no sign-in code. Paste the address the browser ended on.",
        )
    })?;
    // Taken once: a code replayed, or returned twice, finds nothing to finish.
    let (id, login) = {
        let mut all = logins().lock().unwrap();
        let found = all.iter_mut().find(|(id, l)| {
            l.home == home
                && l.state == state
                && login_id.is_none_or(|want| want == id.as_str())
                && caller.is_none_or(|c| c == l.caller)
        });
        let Some((id, entry)) = found else {
            return Err(Error::new(
                4210,
                "This sign-in is no longer waiting. Start it again in Settings, Plugins.",
            ));
        };
        if entry.public["status"] != "pending" {
            return Ok(entry.public.clone());
        }
        if common::now() >= entry.deadline {
            entry.public["status"] = json!("error");
            entry.public["message"] =
                json!("The sign-in timed out. Start again when you are ready.");
            return Ok(entry.public.clone());
        }
        let login = entry.clone();
        entry.state = String::new();
        (id.clone(), login)
    };
    let from = get("iss");
    let outcome = if from
        .as_deref()
        .map_or(login.names_itself, |iss| iss != login.issuer)
    {
        Err(failed(
            "Another service answered this sign-in, so it was stopped.",
        ))
    } else if let Some(error) = get("error") {
        Err(failed(if error == "access_denied" {
            "The sign-in was declined.".to_owned()
        } else {
            format!(
                "The sign-in was refused{}.",
                reason(&json!({"error":error,"error_description":get("error_description")}))
            )
        }))
    } else if let Some(code) = get("code") {
        exchange(&login, &code).await
    } else {
        Err(failed("The sign-in service sent no code."))
    };
    let saved = match outcome {
        Ok(grant) => save(home, &id, &login, &grant),
        Err(e) => Err(e),
    };
    if saved.is_ok() {
        crate::connectors::drop_sessions(home, &login.server).await;
    }
    let mut all = logins().lock().unwrap();
    let Some(entry) = all.get_mut(&id) else {
        return Err(Error::new(4210, "Unknown sign-in."));
    };
    if entry.public["status"] == "pending" {
        let (status, message) = match saved {
            Ok(()) => ("done", format!("Signed in to {}.", login.server)),
            Err(e) => ("error", e.message),
        };
        entry.public["status"] = json!(status);
        entry.public["message"] = json!(message);
    }
    Ok(entry.public.clone())
}

/// The page the browser lands on after the sign-in service.
pub(crate) async fn callback(home: &Path, query: &str) -> (bool, String) {
    let url = format!("http://127.0.0.1/oauth/mcp?{query}");
    crate::accounts::landing(finish(home, None, None, &url).await)
}

/// Keeps the grant unless the sign-in was stopped, or the server removed or
/// moved, while the service answered.
fn save(home: &Path, id: &str, login: &Login, grant: &Value) -> Result<()> {
    let _lock = common::credentials_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let waiting = logins()
        .lock()
        .unwrap()
        .get(id)
        .is_some_and(|l| l.public["status"] == "pending");
    if !waiting {
        return Err(failed("Sign-in cancelled."));
    }
    if address(&entry(home, &login.server)?) != Some(login.url.as_str()) {
        return Err(failed(
            "The server's address changed while you signed in. Sign in again.",
        ));
    }
    write(home, &login.server, grant)?;
    let _ = crate::connectors::forget_test(home, &format!("mcp:{}", login.server));
    Ok(())
}

/// Signs out of a server. It stays installed and waits for a new sign-in.
pub(crate) async fn disconnect(home: &Path, server: &str) -> Result<()> {
    let entry = entry(home, server)?;
    cancel_pending(home, server, "Signed out while this sign-in waited.");
    let grant = {
        let _lock = common::credentials_lock()
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        let grant = read(home, server, &entry);
        if let Some(grant) = &grant {
            write(home, server, &json!({"url":grant["url"]}))?;
        }
        grant
    };
    let _ = crate::connectors::forget_test(home, &format!("mcp:{server}"));
    crate::connectors::drop_sessions(home, server).await;
    if let Some(grant) = grant {
        revoke(&grant).await;
    }
    Ok(())
}

/// Best effort: the grant is already gone here.
async fn revoke(grant: &Value) {
    let (Some(server), Some(url), Some(token)) = (
        grant["url"].as_str(),
        grant["revocation_endpoint"].as_str(),
        grant["refresh_token"]
            .as_str()
            .or(grant["access_token"].as_str()),
    ) else {
        return;
    };
    let Ok(client) = client_for(server, url).await else {
        return;
    };
    let mut form = vec![("token", token.to_owned())];
    let request = Client::saved(grant).sign(client.post(url), &mut form);
    let _ = request.form(&form).send().await;
}

// --- Renewal --------------------------------------------------------------

/// Notices a token its service took back, so the user is asked to sign in
/// again. Runs beside a turn, for each server at most every ten minutes.
pub(crate) async fn verify(home: &Path, servers: &Value) {
    fn asked() -> &'static Mutex<HashMap<PathBuf, f64>> {
        static ASKED: OnceLock<Mutex<HashMap<PathBuf, f64>>> = OnceLock::new();
        ASKED.get_or_init(Default::default)
    }
    for (name, entry) in servers.as_object().into_iter().flatten() {
        let (sent, grant) = signed(home, name, entry);
        let (Some(url), Some(token), Some(file)) = (
            address(entry).filter(|_| !grant.is_null()),
            sent["headers"]["Authorization"].as_str(),
            path(home, name),
        ) else {
            continue;
        };
        let now = common::now();
        let last = asked().lock().unwrap().get(&file).copied();
        if last.is_some_and(|at| now - at < 600.0) {
            continue;
        }
        asked().lock().unwrap().insert(file, now);
        if hello(url, Some(token))
            .await
            .is_ok_and(|answer| answer.status().as_u16() == 401)
        {
            refused(home, name, entry, &sent).await;
        }
    }
}

/// Renews the tokens of `servers` that end soon. Runs before a bot's turn, so
/// that turn keeps one token. Another bot's turn may still hold the old one.
pub(crate) async fn renew(home: &Path, servers: &Value) {
    let due = servers.as_object().into_iter().flatten();
    futures_util::future::join_all(
        due.map(|(name, entry)| renew_one(home, name, entry, RENEW_BEFORE)),
    )
    .await;
}

/// Renews one server's token when less than `left` seconds of it are left.
pub(crate) async fn renew_one(home: &Path, server: &str, entry: &Value, left: f64) {
    let ending = |grant: &Value| {
        grant["refresh_token"].is_string()
            && grant["expires_at"]
                .as_f64()
                .is_some_and(|at| at - common::now() < left)
    };
    if !read(home, server, entry).is_some_and(|g| ending(&g)) {
        return;
    }
    // One at a time: a service may take back a grant whose old token returns.
    static ONE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _one = ONE.lock().await;
    let Some(grant) = read(home, server, entry).filter(|g| ending(g)) else {
        return;
    };
    // A token shorter than the margin would otherwise renew at every message.
    if grant["renewed_at"]
        .as_f64()
        .is_some_and(|at| common::now() - at < 60.0)
        && grant["expires_at"].as_f64().unwrap_or(0.0) > common::now()
    {
        return;
    }
    let text = |key: &str| grant[key].as_str().unwrap_or("").to_owned();
    let Ok(client) = client_for(&text("url"), &text("token_endpoint")).await else {
        return;
    };
    let mut form = vec![
        ("grant_type", "refresh_token".to_owned()),
        ("refresh_token", text("refresh_token")),
        ("resource", text("resource")),
    ];
    let request = Client::saved(&grant).sign(client.post(text("token_endpoint")), &mut form);
    let Ok(response) = request.form(&form).send().await else {
        return;
    };
    let Ok((status, data)) = body(response).await else {
        return;
    };
    let mut next = grant.clone();
    match tokens(&data).filter(|_| status < 400) {
        Some((access, expires)) => {
            next["access_token"] = access;
            next["expires_at"] = expires;
            next["renewed_at"] = json!(common::now());
            if data["refresh_token"].is_string() {
                next["refresh_token"] = data["refresh_token"].clone();
            }
        }
        // Taken back or run out: the user signs in again. Anything else may pass.
        None if matches!(
            data["error"].as_str(),
            Some("invalid_grant" | "invalid_client" | "unauthorized_client")
        ) =>
        {
            end(&mut next)
        }
        None => return,
    }
    let _lock = common::credentials_lock()
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    // A sign-out or a new sign-in meanwhile wins.
    let same = |now: Value| {
        ["connected_at", "refresh_token"]
            .iter()
            .all(|key| now[key] == grant[key])
    };
    if read(home, server, entry).is_some_and(same) {
        let _ = write(home, server, &next);
    }
}

/// Waits this long for renewals before a turn goes ahead without them.
pub(crate) const RENEW_WAIT: Duration = Duration::from_secs(SECONDS + 2);

#[cfg(test)]
#[path = "mcp_oauth_tests.rs"]
mod tests;
