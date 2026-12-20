//! VM web apps. The chat stores a launch ID, never a credential. On a click,
//! the signed-in client exchanges it for a temporary link to that one app.
//! Desktop forwards TCP over WebSocket. Browsers and phones get sandboxed HTTP.
use crate::{Error, Result, auth, common, computers, install_ownership::shell_quote, machines};
use axum::{
    body::Body,
    extract::{Request, WebSocketUpgrade, ws::Message},
    http::{HeaderMap, HeaderValue, Method, StatusCode, Uri, header},
    response::{IntoResponse, Response},
};
use futures_util::{SinkExt, StreamExt};
use hyper_util::rt::TokioIo;
use serde_json::{Value, json};
use std::{
    collections::HashMap,
    path::Path,
    process::Stdio,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

const GUEST: &str = include_str!("vm_app.py");
const TTL: Duration = Duration::from_secs(3600);
static STREAMS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(32);
static STARTS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(4);

pub(crate) struct Launch {
    pub command: String,
    pub href: String,
}

pub(crate) fn offered(computers: &Value) -> bool {
    computers.as_array().is_some_and(|list| {
        list.iter()
            .any(|c| c["id"] == machines::VM && c[machines::TERMINAL] == true)
    })
}

fn port(value: &Value) -> Result<u16> {
    value
        .as_u64()
        .and_then(|n| u16::try_from(n).ok())
        .filter(|n| *n >= 1024)
        .ok_or_else(|| Error::new(4202, "Choose an app port between 1024 and 65535."))
}

pub(crate) fn launch(computer: &str, bot: &str, command: &str, value: &Value) -> Result<Launch> {
    if computer != machines::VM {
        return Err(Error::new(4302, "Apps can only run on the bots' computer."));
    }
    if command.trim().is_empty() {
        return Err(Error::new(4202, "command is empty"));
    }
    let port = port(value)?;
    let id = common::id();
    Ok(Launch {
        command: format!(
            "python3 -c {} start {port} {} {}",
            shell_quote(GUEST),
            shell_quote(&format!("{bot}/{port}/{id}")),
            shell_quote(command)
        ),
        href: format!("hexbot:app/{port}/{id}"),
    })
}

#[derive(Clone)]
struct Grant {
    bot: String,
    marker: String,
    port: u16,
    token: String,
    raw: bool,
    expires: Instant,
    stop: tokio::sync::watch::Receiver<bool>,
}

impl Grant {
    fn allowed(&self, home: &Path) -> bool {
        !*self.stop.borrow()
            && self.expires > Instant::now()
            && machines::has(home, &self.bot, machines::VM, machines::TERMINAL).unwrap_or(false)
            && matches!(auth::verify_token(home, &self.token), Ok(Some(_)))
    }

    // Cua passes argv directly with -i. There is no listening socket on the
    // daemon computer and no caller-supplied address or shell command.
    fn command(&self, home: &Path, action: &str) -> Result<tokio::process::Command> {
        let (cfg, env) = computers::setup(home)?;
        computers::cua_command(
            &cfg,
            &env,
            &[
                "sb",
                "exec",
                "-i",
                &computers::sandbox(home),
                "--",
                "python3",
                "-c",
                GUEST,
                action,
                &self.port.to_string(),
                &self.marker,
            ],
        )
    }

    async fn connect(self, home: &Path) -> std::result::Result<DuplexStream, StatusCode> {
        // HTTP/2 can request every asset at once. Starting that many Cua
        // processes together can time out even on a healthy VM.
        let (permit, startup) = tokio::time::timeout(Duration::from_secs(30), async {
            (
                STREAMS.acquire().await.unwrap(),
                STARTS.acquire().await.unwrap(),
            )
        })
        .await
        .map_err(|_| StatusCode::TOO_MANY_REQUESTS)?;
        if !self.allowed(home) {
            return Err(StatusCode::GONE);
        }
        let mut child = self
            .command(home, "connect")
            .map_err(|_| StatusCode::BAD_GATEWAY)?
            .stdin(Stdio::piped())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|_| StatusCode::BAD_GATEWAY)?;
        let mut output = child.stdout.take().unwrap();
        let mut input = child.stdin.take().unwrap();
        if !matches!(
            tokio::time::timeout(Duration::from_secs(10), output.read_u8()).await,
            Ok(Ok(b'1'))
        ) {
            return Err(StatusCode::GONE);
        }
        drop(startup);
        if !self.allowed(home) {
            return Err(StatusCode::GONE);
        }
        let (client, mut relay) = tokio::io::duplex(65536);
        let home = home.to_owned();
        let mut stop = self.stop.clone();
        tokio::spawn(async move {
            let (_permit, _child) = (permit, child);
            let (mut read, mut write) = tokio::io::split(&mut relay);
            tokio::select! {
                _ = stop.wait_for(|&stopped| stopped) => {}
                _ = tokio::io::copy(&mut read, &mut input) => {}
                _ = tokio::io::copy(&mut output, &mut write) => {}
                _ = async {
                    loop {
                        tokio::time::sleep(Duration::from_secs(5)).await;
                        if !self.allowed(&home) {
                            break;
                        }
                    }
                } => {}
            }
        });
        Ok(client)
    }
}

#[derive(Default)]
pub(crate) struct Tunnels(Mutex<HashMap<String, Grant>>);

impl Tunnels {
    pub async fn open(
        &self,
        home: &Path,
        owner: &str,
        token: &str,
        p: &Value,
        stop: tokio::sync::watch::Receiver<bool>,
    ) -> Result<Value> {
        let bot = common::required(p, "bot")?;
        let id = common::required(p, "id")?;
        let port = port(&p["port"])?;
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(Error::new(4202, "Invalid app link."));
        }
        common::bot_owner(home, owner, bot)?;
        let raw = p["raw"] == true;
        let grant = Grant {
            port,
            bot: bot.into(),
            marker: format!("{bot}/{port}/{id}"),
            raw,
            token: token.into(),
            expires: Instant::now() + TTL,
            stop,
        };
        if !grant.allowed(home) {
            return Err(Error::new(
                4302,
                "This bot needs terminal access to the bots' computer.",
            ));
        }
        let _permit = STREAMS
            .try_acquire()
            .map_err(|_| Error::new(4209, "Too many app connections. Try again in a moment."))?;
        let mut cmd = grant.command(home, "check")?;
        cmd.stdout(Stdio::null()).stderr(Stdio::null());
        if !matches!(tokio::time::timeout(Duration::from_secs(10), cmd.status()).await,
            Ok(Ok(status)) if status.success())
        {
            return Err(Error::new(
                4209,
                "This app isn't running. Ask the bot to start it again.",
            ));
        }
        let mut links = self.0.lock().unwrap();
        links.retain(|_, g| g.expires > Instant::now());
        if links.len() >= 256 {
            return Err(Error::new(
                4209,
                "Too many open app links. Try again later.",
            ));
        }
        let key = common::id();
        links.insert(key.clone(), grant);
        let path = if raw {
            format!("/api/app-tunnel/{key}")
        } else {
            format!("/hexbot/apps/{key}/")
        };
        Ok(json!({"path":path}))
    }

    fn get(&self, key: &str, raw: bool) -> Option<Grant> {
        self.0
            .lock()
            .unwrap()
            .get(key)
            .filter(|g| g.raw == raw && g.expires > Instant::now())
            .cloned()
    }

    pub async fn socket(&self, home: &Path, key: &str, ws: WebSocketUpgrade) -> Response {
        let Some(grant) = self.get(key, true) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        let stream = match grant.connect(home).await {
            Ok(stream) => stream,
            Err(code) => return code.into_response(),
        };
        ws.max_message_size(1024 * 1024)
            .on_upgrade(async move |socket| {
                let (mut sink, mut source) = socket.split();
                let (mut read, mut write) = tokio::io::split(stream);
                let upload = async {
                    while let Some(Ok(frame)) = source.next().await {
                        match frame {
                            Message::Binary(bytes) => {
                                if write.write_all(&bytes).await.is_err() {
                                    break;
                                }
                            }
                            Message::Ping(_) | Message::Pong(_) => continue,
                            _ => break,
                        }
                    }
                };
                let download = async {
                    let mut buffer = [0u8; 65536];
                    while let Ok(n) = read.read(&mut buffer).await {
                        if n == 0
                            || sink
                                .send(Message::Binary(buffer[..n].to_vec().into()))
                                .await
                                .is_err()
                        {
                            break;
                        }
                    }
                };
                tokio::select! { _ = upload => {}, _ = download => {} }
                let _ = sink.close().await;
            })
    }

    pub async fn page(&self, home: &Path, key: &str, request: Request) -> Response {
        let Some(grant) = self.get(key, false) else {
            return StatusCode::NOT_FOUND.into_response();
        };
        if request.headers().contains_key("service-worker") {
            return StatusCode::FORBIDDEN.into_response();
        }
        let port = grant.port;
        let stream = match grant.connect(home).await {
            Ok(stream) => stream,
            Err(code) => {
                return (code, "This app is unavailable. Reopen it from your chat.")
                    .into_response();
            }
        };
        match tokio::time::timeout(Duration::from_secs(60), proxy(stream, key, port, request)).await
        {
            Ok(Ok(response)) => response,
            Ok(Err(status)) => status.into_response(),
            Err(_) => StatusCode::GATEWAY_TIMEOUT.into_response(),
        }
    }
}

// Only this route accepts requests from an opaque (sandboxed) document.
// Never forward cookies, Authorization, DPoP, Origin or proxy headers.
pub(crate) async fn opaque_request(request: Request, next: axum::middleware::Next) -> Response {
    let mut response = if request.method() == Method::OPTIONS {
        StatusCode::NO_CONTENT.into_response()
    } else {
        next.run(request).await
    };
    let headers = response.headers_mut();
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_ORIGIN,
        HeaderValue::from_static("null"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_METHODS,
        HeaderValue::from_static("GET, HEAD, POST, PUT, PATCH, DELETE, OPTIONS"),
    );
    headers.insert(
        header::ACCESS_CONTROL_ALLOW_HEADERS,
        HeaderValue::from_static("Content-Type, Range"),
    );
    response
}

fn copy_headers(from: &HeaderMap, to: &mut HeaderMap, names: &[&'static str]) {
    for &name in names {
        if let Some(value) = from.get(name) {
            to.insert(name, value.clone());
        }
    }
}

// Hex Connect can strip a trailing slash before the request reaches us.
// Remember it across a directory redirect so the app won't redirect forever.
const DIRECTORY: &str = "__hexbot_dir=1";

fn guest_path(uri: &Uri, prefix: &str) -> std::result::Result<String, StatusCode> {
    let mut path = uri
        .path()
        .strip_prefix(prefix)
        .ok_or(StatusCode::BAD_REQUEST)?
        .to_owned();
    let mut query = uri.query();
    if let Some(q) = query
        && q.split('&').next() == Some(DIRECTORY)
    {
        if !path.ends_with('/') {
            path.push('/');
        }
        query = q.split_once('&').map(|(_, rest)| rest);
    }
    if path.is_empty() {
        path.push('/');
    }
    if let Some(q) = query {
        path.push('?');
        path.push_str(q);
    }
    Ok(path)
}

async fn proxy(
    stream: DuplexStream,
    key: &str,
    port: u16,
    mut request: Request,
) -> std::result::Result<Response, StatusCode> {
    let prefix = format!("/hexbot/apps/{key}");
    let path = guest_path(request.uri(), &prefix)?;
    let uri: Uri = path.parse().map_err(|_| StatusCode::BAD_REQUEST)?;
    let upgrade = request
        .headers()
        .get(header::UPGRADE)
        .is_some_and(|v| v.as_bytes().eq_ignore_ascii_case(b"websocket"));
    let client = upgrade.then(|| hyper::upgrade::on(&mut request));
    let (parts, body) = request.into_parts();
    let mut upstream = Request::new(body);
    *upstream.method_mut() = parts.method;
    *upstream.uri_mut() = uri;
    let headers = upstream.headers_mut();
    headers.insert(header::HOST, format!("127.0.0.1:{port}").parse().unwrap());
    copy_headers(
        &parts.headers,
        headers,
        &["accept", "content-type", "content-length", "range"],
    );
    if upgrade {
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        copy_headers(
            &parts.headers,
            headers,
            &[
                "upgrade",
                "sec-websocket-key",
                "sec-websocket-version",
                "sec-websocket-protocol",
            ],
        );
    }
    let (mut sender, connection) = hyper::client::conn::http1::handshake(TokioIo::new(stream))
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    tokio::spawn(connection.with_upgrades());
    let mut reply = sender
        .send_request(upstream)
        .await
        .map_err(|_| StatusCode::BAD_GATEWAY)?;
    let mut response = Response::builder()
        .status(reply.status())
        .header(header::CACHE_CONTROL, "private, no-store")
        .header(header::REFERRER_POLICY, "no-referrer")
        .header(header::X_CONTENT_TYPE_OPTIONS, "nosniff");
    let headers = response.headers_mut().unwrap();
    if reply.status() == StatusCode::SWITCHING_PROTOCOLS {
        let client = client.ok_or(StatusCode::BAD_GATEWAY)?;
        let guest = hyper::upgrade::on(&mut reply);
        tokio::spawn(async move {
            if let Ok((a, b)) = tokio::try_join!(client, guest) {
                let _ =
                    tokio::io::copy_bidirectional(&mut TokioIo::new(a), &mut TokioIo::new(b)).await;
            }
        });
        headers.insert(header::CONNECTION, HeaderValue::from_static("upgrade"));
        headers.insert(header::UPGRADE, HeaderValue::from_static("websocket"));
        copy_headers(
            reply.headers(),
            headers,
            &["sec-websocket-accept", "sec-websocket-protocol"],
        );
    } else {
        copy_headers(
            reply.headers(),
            headers,
            &[
                "content-type",
                "content-range",
                "accept-ranges",
                "content-encoding",
            ],
        );
        if reply.status().is_redirection()
            && let Some(location) = reply
                .headers()
                .get(header::LOCATION)
                .and_then(|v| v.to_str().ok())
            && let Ok(base) = url::Url::parse(&format!("http://127.0.0.1:{port}{}", path))
            && let Ok(mut url) = base.join(location)
        {
            if url.origin() != base.origin() {
                return Ok((
                    StatusCode::FORBIDDEN,
                    "This web app tried to redirect outside its tunnel.",
                )
                    .into_response());
            }
            if url.path() != "/" && url.path().ends_with('/') {
                let query = url
                    .query()
                    .map_or_else(|| DIRECTORY.to_owned(), |q| format!("{DIRECTORY}&{q}"));
                url.set_query(Some(&query));
            }
            headers.insert(
                header::LOCATION,
                format!("{prefix}{}", &url[url::Position::BeforePath..])
                    .parse()
                    .map_err(|_| StatusCode::BAD_GATEWAY)?,
            );
        }
    }
    Ok(response.body(Body::new(reply.into_body())).unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn launches_are_vm_only_and_links_identify_the_listener() {
        for bad in [
            json!(0),
            json!(1023),
            json!(65536),
            json!(3000.1),
            json!("3000"),
        ] {
            assert!(launch("vm", "owl", "server", &bad).is_err());
        }
        for computer in ["host", "device:mac"] {
            assert!(launch(computer, "owl", "server", &json!(3000)).is_err());
        }
        let app = launch("vm", "owl", "serve --name 'a b'", &json!(3000)).unwrap();
        assert!(app.href.starts_with("hexbot:app/3000/"));
        assert!(app.command.contains(&format!(
            "owl/3000/{}",
            app.href.rsplit('/').next().unwrap()
        )));
    }

    #[test]
    fn browser_links_cannot_be_used_for_raw_sockets_or_after_expiry() {
        let tunnels = Tunnels::default();
        let grant = Grant {
            bot: "owl".into(),
            marker: "owl/3000/test".into(),
            port: 3000,
            token: "test".into(),
            raw: false,
            expires: Instant::now() + TTL,
            stop: tokio::sync::watch::channel(false).1,
        };
        tunnels
            .0
            .lock()
            .unwrap()
            .insert("app".into(), grant.clone());
        assert!(tunnels.get("app", false).is_some());
        assert!(tunnels.get("app", true).is_none());
        assert!(tunnels.get("other", false).is_none());
        tunnels.0.lock().unwrap().insert(
            "app".into(),
            Grant {
                expires: Instant::now(),
                ..grant
            },
        );
        assert!(tunnels.get("app", false).is_none());
    }

    #[tokio::test]
    async fn browser_proxy_streams_the_requested_path_without_daemon_or_guest_credentials() {
        let (client, mut guest) = tokio::io::duplex(1024);
        let peer = tokio::spawn(async move {
            let mut input = Vec::new();
            while !input.ends_with(b"\r\n\r\nhello") {
                input.push(guest.read_u8().await.unwrap());
            }
            guest.write_all(b"HTTP/1.1 307 Temporary Redirect\r\nLocation: dashboard/?x=a%20b\r\nSet-Cookie: forged=yes\r\nContent-Length: 4\r\n\r\nnext").await.unwrap();
            String::from_utf8(input).unwrap()
        });
        let request = Request::builder()
            .method("POST")
            .uri("/hexbot/apps/key/api/hello?x=a%20b")
            .header("cookie", "session=private")
            .header("authorization", "Bearer private")
            .header("dpop", "private")
            .header("host", "daemon")
            .header("content-length", "5")
            .body(Body::from("hello"))
            .unwrap();
        let response = proxy(client, "key", 3000, request).await.unwrap();
        let input = peer.await.unwrap();
        assert!(input.starts_with("POST /api/hello?x=a%20b HTTP/1.1"));
        assert!(input.contains("127.0.0.1:3000"));
        assert!(!input.contains("private") && !input.contains("daemon"));
        let location = response.headers()["location"].to_str().unwrap();
        assert!(location.starts_with("/hexbot/apps/key/api/dashboard/?"));
        for url in [location.to_owned(), location.replace("/?", "?")] {
            assert_eq!(
                guest_path(&url.parse().unwrap(), "/hexbot/apps/key").unwrap(),
                "/api/dashboard/?x=a%20b"
            );
        }
        assert!(!response.headers().contains_key("set-cookie"));
        assert_eq!(response.headers()["referrer-policy"], "no-referrer");
        assert_eq!(
            axum::body::to_bytes(response.into_body(), 4).await.unwrap(),
            "next"
        );
    }
}
