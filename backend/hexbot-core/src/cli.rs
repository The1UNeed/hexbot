//! Native command line operations. A running daemon remains the sole runtime owner.
use crate::{
    Error, Result, auth, catalog, common, db, events::EventHub, runtime::Runtime, services,
    settings,
};
use futures_util::{SinkExt, StreamExt};
use serde_json::{Value, json};
use std::{
    io::{IsTerminal, Write},
    net::{IpAddr, SocketAddr},
    path::Path,
    time::Duration,
};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{Message, client::IntoClientRequest},
};
type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

pub const USAGE: &str = concat!(
    "hexbot serve [--host IP] [--port N] [--lan | --no-lan]\n",
    "hexbot setup [--activate] [--no-code-tools] [--json]\n",
    "hexbot service install | uninstall | start | stop | restart | status [--json] | logs [-f]\n",
    "hexbot status [--json]\n",
    "hexbot diagnostics\n",
    "hexbot pair\n",
    "hexbot bots list | create NAME [--title TEXT] [--description TEXT] [--persona TEXT] [--provider NAME] [--model NAME] [--reasoning-effort LEVEL] | delete NAME\n",
    "hexbot bots duplicate BOT NAME [--plugins]\n",
    "hexbot bots primary [NAME]\n",
    "hexbot heartbeat on | off | status BOT | now BOT | set BOT TEXT\n",
    "hexbot computer [on | off | restart | reset | pause | resume | size small|medium|large]\n",
    "hexbot computers [list] | give|take COMPUTER [screen] BOT | vm on|off | host desktop on|off | forget COMPUTER\n",
    "hexbot rooms list\n",
    "hexbot plugins [list [--bot NAME]] | assign connector|skill|package ID [BOT ...]\n",
    "hexbot plugins sign-in SERVER | sign-out SERVER\n",
    "hexbot devices list | revoke ID\n",
    "hexbot devices permissions (Headless Mac)\n",
    "hexbot devices give|take COMPUTER SERVICE BOT\n",
    "hexbot devices prefer|unprefer COMPUTER SERVICE\n",
    "hexbot devices access COMPUTER BOT custom|full|blocked\n",
    "hexbot devices folders [PATH] | unshare FOLDER BOT\n",
    "hexbot connect [--name TEXT | status | disconnect]\n",
    "hexbot lan on | off\n",
    "hexbot usage-data on | off\n",
    "hexbot send BOT TEXT"
);

fn invalid() -> Error {
    Error::new(4200, format!("usage:\n{USAGE}"))
}
fn command(args: &[String]) -> Result<(&'static str, Value)> {
    let a: Vec<&str> = args.iter().map(String::as_str).collect();
    match a.as_slice() {
        ["connect"] => Ok(("register", json!({}))),
        ["diagnostics"] => Ok(("hexbot.diagnostics.get", json!({}))),
        ["connect", "--name", name] => Ok(("register", json!({"name":name}))),
        ["connect", "status"] => Ok(("hexbot.connect.status", json!({}))),
        ["connect", "disconnect"] => Ok(("hexbot.connect.disconnect", json!({}))),
        ["lan", "on"] => Ok(("hexbot.network.set", json!({"lan_enabled":true}))),
        ["lan", "off"] => Ok(("hexbot.network.set", json!({"lan_enabled":false}))),
        ["usage-data", toggle @ ("on" | "off")] => Ok((
            "hexbot.settings.set",
            json!({"patch":{"usage_data":*toggle == "on"}}),
        )),
        [
            "devices",
            "access",
            computer,
            bot,
            mode @ ("custom" | "full" | "blocked"),
        ] => Ok((
            "hexbot.computers.access",
            json!({"computer":computer,"bot":bot,"mode":mode}),
        )),
        ["devices", verb @ ("prefer" | "unprefer"), computer, service] => Ok((
            "hexbot.computers.prefer",
            json!({"computer":computer,"service":service,"on":*verb=="prefer"}),
        )),
        ["devices", verb @ ("give" | "take"), computer, service, bot] => Ok((
            "hexbot.computers.grant_service",
            json!({"computer":computer,"service":service,"bot":bot,"on":*verb == "give"}),
        )),
        ["devices", "folders"] => Ok((
            "hexbot.computers.folder",
            json!({"computer":"host","action":"browse"}),
        )),
        ["devices", "folders", path] => Ok((
            "hexbot.computers.folder",
            json!({"computer":"host","action":"browse","path":path}),
        )),
        ["devices", "unshare", folder, bot] => Ok((
            "hexbot.computers.folder",
            json!({"computer":"host","action":"revoke","folder":folder,"bot":bot}),
        )),
        ["devices", action @ ("pause" | "resume"), computer] => Ok((
            "hexbot.computers.sharing",
            json!({"computer":computer,"on":*action=="resume"}),
        )),
        ["devices", "list"] => Ok(("hexbot.devices.list", json!({}))),
        ["devices", "revoke", id] => Ok(("hexbot.devices.revoke", json!({"id":id}))),
        ["bots", "delete", name] => Ok(("hexbot.bots.delete", json!({"name":name}))),
        ["bots", "duplicate", bot, name] if !name.starts_with("--") => {
            Ok(("hexbot.bots.duplicate", json!({"bot":bot,"name":name})))
        }
        ["bots", "duplicate", bot, name, "--plugins"] if !name.starts_with("--") => Ok((
            "hexbot.bots.duplicate",
            json!({"bot":bot,"name":name,"plugins":true}),
        )),
        ["bots", "primary"] => Ok(("hexbot.bots.create_primary", json!({}))),
        ["bots", "primary", name] => Ok(("hexbot.bots.set_primary", json!({"name":name}))),
        ["heartbeat", toggle @ ("on" | "off")] => Ok((
            "hexbot.settings.set",
            json!({"patch":{"heartbeat_enabled":*toggle == "on"}}),
        )),
        ["heartbeat", "status", bot] => Ok(("hexbot.heartbeat.status", json!({"bot":bot}))),
        ["heartbeat", "now", bot] => Ok(("hexbot.heartbeat.run_now", json!({"bot":bot}))),
        ["heartbeat", "set", bot, text] => {
            Ok(("hexbot.heartbeat.set", json!({"bot":bot,"text":text})))
        }
        ["computer"] => Ok(("hexbot.computer.status", json!({}))),
        ["computer", "on"] => Ok(("hexbot.computer.start", json!({}))),
        ["computer", "off"] => Ok(("hexbot.computer.stop", json!({}))),
        ["computer", "restart"] => Ok(("hexbot.computer.restart", json!({}))),
        ["computer", "reset"] => Ok(("hexbot.computer.reset", json!({}))),
        ["computer", "pause"] => Ok(("hexbot.computer.control", json!({"holder":"user"}))),
        // `give-back` is what resuming was called before the user could share the screen.
        ["computer", "resume" | "give-back"] => {
            Ok(("hexbot.computer.control", json!({"holder":"bot"})))
        }
        ["computer", "size", size] => Ok(("hexbot.computer.configure", json!({"size":size}))),
        ["computers"] | ["computers", "list"] => Ok(("hexbot.computers.list", json!({}))),
        // A computer is one of the bot's environments; its screen comes with
        // the Computer Use plugin (hexbot plugins assign connector computer_use).
        ["computers", verb @ ("give" | "take"), computer, bot] => Ok((
            "hexbot.computers.grant",
            json!({"computer":computer,"capability":"terminal","bot":bot,"on":*verb == "give"}),
        )),
        [
            "computers",
            verb @ ("give" | "take"),
            computer,
            "screen",
            bot,
        ] => Ok((
            "hexbot.computers.grant",
            json!({"computer":computer,"capability":"screen","bot":bot,"on":*verb == "give"}),
        )),
        ["computers", "vm", toggle @ ("on" | "off")] => Ok((
            "hexbot.computers.set",
            json!({"computer":"vm","on":*toggle == "on"}),
        )),
        ["computers", "host", "desktop", toggle @ ("on" | "off")] => Ok((
            "hexbot.computers.set",
            json!({"computer":"host","desktop":*toggle == "on"}),
        )),
        ["computers", "forget", computer] => {
            Ok(("hexbot.computers.forget", json!({"computer":computer})))
        }
        ["plugins"] | ["plugins", "list"] => Ok(("hexbot.plugins.list", json!({}))),
        ["plugins", "list", "--bot", bot] => Ok(("hexbot.plugins.list", json!({"bot":bot}))),
        [
            "plugins",
            "assign",
            kind @ ("connector" | "skill" | "package"),
            id,
            bots @ ..,
        ] => Ok((
            "hexbot.plugins.set_bots",
            json!({"kind":kind,"id":id,"bots":bots}),
        )),
        ["plugins", "sign-in", server] => Ok((
            "hexbot.accounts.sign_in_start",
            json!({"service":format!("mcp:{server}")}),
        )),
        ["plugins", "sign-out", server] => Ok((
            "hexbot.accounts.disconnect",
            json!({"service":format!("mcp:{server}")}),
        )),
        ["send", bot, text] => Ok((
            "hexbot.cli.send",
            json!({"bot":bot,"text":text,"request_id":common::id()}),
        )),
        ["bots", "create", name, rest @ ..] => {
            let mut p = json!({"name":name});
            let mut flags = rest.iter();
            while let Some(flag) = flags.next() {
                let (key, value) = if let Some((key, value)) = flag.split_once('=') {
                    (key, value)
                } else {
                    (*flag, *flags.next().ok_or_else(invalid)?)
                };
                let key = key.strip_prefix("--").ok_or_else(invalid)?;
                if ![
                    "title",
                    "description",
                    "persona",
                    "provider",
                    "model",
                    "reasoning-effort",
                ]
                .contains(&key)
                {
                    return Err(invalid());
                }
                p[key.replace('-', "_")] = json!(value);
            }
            Ok(("hexbot.bots.create", p))
        }
        ["hermes", ..] => Err(Error::new(
            4200,
            "This command was removed. Use hexbot send BOT TEXT for one-shot chat.",
        )),
        _ => Err(invalid()),
    }
}

fn offline_lock(home: &Path) -> Result<std::fs::File> {
    std::fs::create_dir_all(home)?;
    let mut options = std::fs::OpenOptions::new();
    options.create(true).read(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let file = options.open(home.join("native-daemon.lock"))?;
    // A daemon holds the lock a moment before it answers, and so does a child process
    // forked while the lock was open. Give either a second to settle.
    for attempt in 0..20 {
        if file.try_lock().is_ok() {
            return Ok(file);
        }
        if attempt < 19 {
            std::thread::sleep(Duration::from_millis(50));
        }
    }
    Err(Error::new(
        4208,
        "A daemon owns this home but its API is unreachable. Retry after it finishes starting or restarting.",
    ))
}
async fn socket(home: &Path) -> Result<Option<Socket>> {
    let state = match std::fs::read(home.join("serve-state.json")) {
        Ok(v) => {
            serde_json::from_slice::<Value>(&v).map_err(|e| Error::new(5200, e.to_string()))?
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(e.into()),
    };
    let mut host: IpAddr = state["host"]
        .as_str()
        .ok_or_else(|| Error::new(5200, "Invalid daemon address"))?
        .parse()
        .map_err(|_| Error::new(5200, "Invalid daemon address"))?;
    if host.is_unspecified() {
        host = if host.is_ipv6() {
            "::1".parse().unwrap()
        } else {
            "127.0.0.1".parse().unwrap()
        };
    }
    let port = u16::try_from(state["port"].as_u64().unwrap_or(0))
        .map_err(|_| Error::new(5200, "Invalid daemon port"))?;
    if port == 0 {
        return Err(Error::new(5200, "Invalid daemon port"));
    }
    let token = auth::local_token(home)?;
    let mut request = format!("ws://{}/api/ws", SocketAddr::new(host, port))
        .into_client_request()
        .map_err(|e| Error::new(5200, format!("Invalid daemon request: {e}")))?;
    request.headers_mut().insert(
        "authorization",
        format!("Bearer {token}")
            .parse()
            .map_err(|_| Error::new(5200, "Invalid daemon token"))?,
    );
    match tokio::time::timeout(Duration::from_secs(3), connect_async(request)).await {
        Ok(Ok((socket, _))) => Ok(Some(socket)),
        Ok(Err(tokio_tungstenite::tungstenite::Error::Io(_))) | Err(_) => Ok(None),
        Ok(Err(e)) => Err(Error::new(
            5200,
            format!("Cannot authenticate with daemon: {e}"),
        )),
    }
}
pub(crate) async fn daemon_info(home: &Path) -> Result<Option<Value>> {
    let Some(mut socket) = socket(home).await? else {
        return Ok(None);
    };
    let result = tokio::time::timeout(
        Duration::from_secs(3),
        remote(&mut socket, "hexbot.info", json!({})),
    )
    .await
    .map_err(|_| Error::new(5200, "Daemon status request timed out"))??;
    let _ = socket.close(None).await;
    Ok(Some(result))
}

async fn answers(event: &Value) -> Result<Vec<(&'static str, Value)>> {
    let kind = event["type"].as_str().unwrap_or("");
    if kind != "approval.request" && kind != "clarify.request" {
        return Ok(vec![]);
    }
    let payload = &event["payload"];
    let base = json!({"session_id":event["session_id"],"request_id":payload["request_id"]});
    if kind == "approval.request" {
        let choices: Vec<&str> = payload["choices"]
            .as_array()
            .map(|c| c.iter().filter_map(Value::as_str).collect())
            .unwrap_or_else(|| vec!["once", "deny"]);
        let prompt = format!(
            "Allow {}: {}? [{}] ",
            payload["tool"].as_str().unwrap_or("tool"),
            payload["command"].as_str().unwrap_or(""),
            choices.join("/")
        );
        let choice = input(prompt).await?;
        let mut params = base;
        params["choice"] = json!(if choices.contains(&choice.as_str()) {
            choice
        } else {
            "deny".into()
        });
        return Ok(vec![("approval.respond", params)]);
    }
    let questions = payload["questions"]
        .as_array()
        .cloned()
        .unwrap_or_else(|| vec![payload.clone()]);
    let mut out = Vec::new();
    for question in questions {
        let mut params = base.clone();
        if let Some(qid) = question.get("qid") {
            params["question_id"] = qid.clone();
        }
        params["answer"] = json!(
            input(format!(
                "{} {} ",
                question["question"]
                    .as_str()
                    .or(question["prompt"].as_str())
                    .unwrap_or("Answer"),
                question["choices"]
            ))
            .await?
        );
        out.push(("clarify.respond", params));
    }
    Ok(out)
}
async fn input(prompt: String) -> Result<String> {
    if !std::io::stdin().is_terminal() {
        eprintln!("{prompt}(no terminal; declining)");
        return Ok(String::new());
    }
    #[cfg(unix)]
    let mut interrupt = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::interrupt())?;
    eprint!("{prompt}");
    std::io::stderr().flush()?;
    #[cfg(unix)]
    {
        use std::{
            io::Read,
            os::unix::{ffi::OsStrExt, fs::OpenOptionsExt},
        };
        // A separate terminal descriptor lets cancellation drop the read immediately.
        let mut name = [0 as libc::c_char; 1024];
        let status = unsafe { libc::ttyname_r(0, name.as_mut_ptr(), name.len()) };
        if status != 0 {
            return Err(std::io::Error::from_raw_os_error(status).into());
        }
        let name = unsafe { std::ffi::CStr::from_ptr(name.as_ptr()) };
        let terminal = std::fs::OpenOptions::new()
            .read(true)
            .custom_flags(libc::O_NONBLOCK)
            .open(std::ffi::OsStr::from_bytes(name.to_bytes()))?;
        let terminal = tokio::io::unix::AsyncFd::new(terminal)?;
        let read = async {
            let mut bytes = Vec::new();
            loop {
                let mut ready = terminal.readable().await?;
                let mut byte = [0];
                match ready.try_io(|fd| {
                    let mut file = fd.get_ref();
                    file.read(&mut byte)
                }) {
                    Ok(Ok(0)) => break,
                    Ok(Ok(_)) if byte[0] == b'\n' => break,
                    Ok(Ok(_)) => {
                        bytes.push(byte[0]);
                        if bytes.len() > 65536 {
                            return Err(Error::new(4200, "Terminal answer exceeds 64 KiB"));
                        }
                    }
                    Ok(Err(error)) => return Err(error.into()),
                    Err(_) => {}
                }
            }
            Ok(String::from_utf8_lossy(&bytes).trim().to_owned())
        };
        tokio::select! {result=read=>result,_=interrupt.recv()=>Err(Error::new(5200,"Command interrupted"))}
    }
}
async fn remote(socket: &mut Socket, method: &str, p: Value) -> Result<Value> {
    let id = common::id();
    socket
        .send(Message::Text(
            json!({"jsonrpc":"2.0","id":id,"method":method,"params":p})
                .to_string()
                .into(),
        ))
        .await
        .map_err(|e| Error::new(5200, e.to_string()))?;
    let mut live = None::<String>;
    let operation = async {
        while let Some(frame) = socket.next().await {
            match frame.map_err(|e| Error::new(5200, e.to_string()))? {
                Message::Text(text) => {
                    for line in text.lines() {
                        let frame: Value = serde_json::from_str(line)
                            .map_err(|e| Error::new(5200, e.to_string()))?;
                        if frame["id"] == id {
                            if frame["error"].is_object() {
                                return Err(Error {
                                    code: frame["error"]["code"].as_i64().unwrap_or(5200),
                                    message: frame["error"]["message"]
                                        .as_str()
                                        .unwrap_or("Daemon request failed")
                                        .into(),
                                    data: frame["error"].get("data").cloned(),
                                });
                            }
                            return Ok(frame["result"].clone());
                        }
                        let event = &frame["params"];
                        if method == "hexbot.cli.send"
                            && event["type"] == "hexbot.cli.session"
                            && event["payload"]["request_id"] == p["request_id"]
                        {
                            live = event["session_id"].as_str().map(str::to_owned);
                        }
                        if live.as_deref().is_some_and(|v| event["session_id"] == v) {
                            for (method, params) in answers(event).await? {
                                socket
                                    .send(Message::Text(
                                        json!({
                                            "jsonrpc": "2.0",
                                            "id": common::id(),
                                            "method": method,
                                            "params": params
                                        })
                                        .to_string()
                                        .into(),
                                    ))
                                    .await
                                    .map_err(|e| Error::new(5200, e.to_string()))?;
                            }
                        }
                    }
                }
                Message::Ping(bytes) => socket
                    .send(Message::Pong(bytes))
                    .await
                    .map_err(|e| Error::new(5200, e.to_string()))?,
                Message::Close(_) => break,
                _ => {}
            }
        }
        Err(Error::new(5200, "Daemon disconnected before replying"))
    };
    let timeout = Duration::from_secs(if method == "hexbot.cli.send" {
        1800
    } else {
        60
    });
    let result = tokio::select! {
        result = tokio::time::timeout(timeout, operation) => {
            result.unwrap_or_else(|_| Err(Error::new(5200, "Daemon command timed out")))
        }
        _ = tokio::signal::ctrl_c() => Err(Error::new(5200, "Command interrupted")),
    };
    if result.is_err()
        && let Some(live) = live
    {
        let close_id = common::id();
        let close = async {
            socket
                .send(Message::Text(json!({"jsonrpc":"2.0","id":close_id,"method":"session.close","params":{"session_id":live}}).to_string().into()))
                .await
                .ok()?;
            while let Some(Ok(frame)) = socket.next().await {
                if let Message::Text(text) = frame {
                    for line in text.lines() {
                        if serde_json::from_str::<Value>(line)
                            .ok()
                            .is_some_and(|v| v["id"] == close_id)
                        {
                            return Some(());
                        }
                    }
                }
            }
            None
        };
        let _ = tokio::time::timeout(Duration::from_secs(5), close).await;
    }
    result
}
async fn offline_send(home: &Path, p: &Value) -> Result<Value> {
    let events = EventHub::new();
    let mut receiver = events.subscribe();
    let runtime = Runtime::new(home.to_owned(), events, common::pi_executable()?)?;
    let bot = common::required(p, "bot")?;
    let text = common::required(p, "text")?;
    let stored = format!("cli-{}", common::id());
    let result = async {
        let live = runtime.ensure_hidden("local", bot, &stored).await?;
        let operation = runtime.run_hidden_job("local", bot, &stored, text, &Value::Null);
        tokio::pin!(operation);
        loop {
            tokio::select! {
                result = &mut operation => break result.map(|text| json!({"text":text})),
                event = receiver.recv() => {
                    let event = event.map_err(|e| Error::new(5200, e.to_string()))?;
                    if event.frame["params"]["session_id"] == live {
                        for (method, p) in answers(&event.frame["params"]).await? {
                            runtime
                                .call("local", method, &p)
                                .await
                                .ok_or_else(|| Error::new(5200, "Missing response handler"))??;
                        }
                    }
                }
                _ = tokio::signal::ctrl_c() => break Err(Error::new(5200, "Command interrupted")),
            }
        }
    }
    .await;
    runtime.shutdown().await;
    result
}
async fn invoke(home: &Path, socket: &mut Option<Socket>, method: &str, p: Value) -> Result<Value> {
    if let Some(socket) = socket {
        return remote(socket, method, p).await;
    }
    if method == "hexbot.cli.send" {
        return offline_send(home, &p).await;
    }
    if method.starts_with("hexbot.heartbeat.") {
        return Err(Error::new(
            4208,
            "The heartbeat runs in the daemon. Start it with `hexbot serve` or `hexbot service start`.",
        ));
    }
    if method.starts_with("hexbot.diagnostics.") {
        return Err(Error::new(
            4208,
            "Diagnostics come from a running daemon. Start it with `hexbot serve` or `hexbot service start`.",
        ));
    }
    if method.starts_with("hexbot.accounts.") {
        return Err(Error::new(
            4208,
            "Signing in needs a running daemon. Start it with `hexbot serve` or `hexbot service start`.",
        ));
    }
    if method == "hexbot.connect.register_poll" {
        return services::register_poll(home, common::required(&p, "device_code")?, false).await;
    }
    if matches!(
        method,
        "hexbot.computers.folder"
            | "hexbot.computers.list"
            | "hexbot.computers.grant_service"
            | "hexbot.computers.access"
            | "hexbot.computers.prefer"
            | "hexbot.computers.sharing"
    ) && let Some(result) = crate::machines::call(home, "local", method, &p).await
    {
        return result;
    }
    if let Some(result) = auth::call(home, "local", method, &p)
        .or_else(|| catalog::call(home, "local", method, &p))
        .or_else(|| settings::call(home, "local", method, &p))
        .or_else(|| crate::plugins::call(home, "local", method, &p))
    {
        return result;
    }
    services::call(home, "local", method, &p)
        .await
        .ok_or_else(|| Error::new(-32601, "Unknown command"))?
}
/// Signs in to an MCP server. The browser comes back by itself on the
/// daemon's computer; from another one, its last address is pasted here.
async fn sign_in(home: &Path, socket: &mut Option<Socket>, p: Value) -> Result<Value> {
    let login = invoke(home, socket, "hexbot.accounts.sign_in_start", p).await?;
    let id = common::required(&login, "login_id")?;
    println!(
        "Open: {}\nIf the browser ends on a page that doesn't load, paste that page's address here.",
        common::required(&login, "url")?
    );
    // Reading blocks, so it gets a thread, which ends with this command.
    let (typed, mut lines) = tokio::sync::mpsc::unbounded_channel();
    std::thread::spawn(move || {
        for line in std::io::stdin().lines().map_while(std::io::Result::ok) {
            if !line.trim().is_empty() && typed.send(line).is_err() {
                break;
            }
        }
    });
    loop {
        let line = tokio::select! {
            Some(line) = lines.recv() => Some(line),
            () = tokio::time::sleep(std::time::Duration::from_secs(2)) => None,
        };
        let (method, ask) = match line {
            Some(url) => (
                "hexbot.accounts.sign_in_finish",
                json!({"login_id":id,"url":url}),
            ),
            None => ("hexbot.accounts.sign_in_poll", json!({"login_id":id})),
        };
        let now = match invoke(home, socket, method, ask).await {
            // A mistyped address leaves the sign-in waiting.
            Err(e) if e.code == 4202 || e.code == 4210 && method.ends_with("finish") => {
                println!("{}", e.message);
                continue;
            }
            other => other?,
        };
        match now["status"].as_str() {
            Some("pending") => {}
            Some("done") => return Ok(json!({"text":now["message"]})),
            _ => {
                return Err(Error::new(
                    4211,
                    now["message"].as_str().unwrap_or("Sign-in failed."),
                ));
            }
        }
    }
}
/// Execute without printing the resulting JSON, useful to embedding clients and tests.
pub async fn execute(home: &Path, args: &[String]) -> Result<Value> {
    #[cfg(target_os = "macos")]
    if args == ["devices", "permissions"] {
        if daemon_info(home)
            .await?
            .is_none_or(|info| info["update_capability"] != "service")
        {
            return Err(Error::new(
                4208,
                "Start the Hexbot service with `hexbot service start` first.",
            ));
        }
        let daemon =
            services::recorded_native_runtime(&home.canonicalize()?.join("runtime/native"))?
                .filter(|path| path.file_name().is_some_and(|name| name == "hexbot-core"))
                .ok_or_else(|| {
                    Error::new(4208, "Could not identify the running Hexbot service.")
                })?;
        let target = daemon.with_file_name("Hexbot Computer Use.app");
        let program = daemon.with_file_name(crate::machines::MAC_HELPER);
        if !program.is_file() {
            return Err(Error::new(
                4208,
                "Could not find Hexbot Computer Use beside the running service.",
            ));
        }
        let status = crate::machines::mac_permission_note(&program).await;
        let message = match status {
            None => "Computer Use permissions: Allowed".to_owned(),
            Some(note) => format!(
                "{note}\nOpen System Settings → Privacy & Security. In each missing list, click +, press Command-Shift-G and paste this path. Turn on Hexbot Computer Use and run `hexbot service restart`."
            ),
        };
        return Ok(json!({"text":format!("{message}\n{}", target.display())}));
    }
    let (method, p) = command(args)?;
    let mut socket = socket(home).await?;
    let _guard = if socket.is_none() {
        Some(offline_lock(home)?)
    } else {
        None
    };
    db::migrate(home)?;
    common::user(home, "local")?;
    if method == "hexbot.accounts.sign_in_start" {
        return sign_in(home, &mut socket, p).await;
    }
    if method == "register" {
        if services::ConnectConfig::load(home)?.is_some_and(|c| !c.daemon_id.is_empty()) {
            return Err(Error::new(
                4240,
                "Already connected to Hex Connect. Disconnect first to register again.",
            ));
        }
        let name = p["name"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(auth::daemon_name);
        let started = invoke(
            home,
            &mut socket,
            "hexbot.connect.register_start",
            json!({"daemon_name":name}),
        )
        .await?;
        println!(
            "Open: {}\nCode: {}",
            common::required(&started, "verify_url")?,
            common::required(&started, "user_code")?
        );
        let code = common::required(&started, "device_code")?;
        let interval = Duration::from_secs_f64(
            started["interval"]
                .as_f64()
                .filter(|v| v.is_finite())
                .unwrap_or(5.0)
                .clamp(0.01, 60.0),
        );
        let poll = async {
            loop {
                let result = invoke(
                    home,
                    &mut socket,
                    "hexbot.connect.register_poll",
                    json!({"device_code":code}),
                )
                .await?;
                match result["status"].as_str().unwrap_or("pending") {
                    "approved" => {
                        return Ok(
                            json!({"connected":format!("https://{}",services::ConnectConfig::load(home)?.ok_or_else(||Error::new(5241,"Hex Connect registration was not saved"))?.tunnel_hostname)}),
                        );
                    }
                    "expired" => return Err(Error::new(4241, "Hex Connect registration expired")),
                    "denied" => return Err(Error::new(4242, "Hex Connect registration denied")),
                    "pending" => tokio::time::sleep(interval).await,
                    _ => {
                        return Err(Error::new(
                            5241,
                            "Hex Connect returned an unknown registration status",
                        ));
                    }
                }
            }
        };
        return tokio::select! {
            result = tokio::time::timeout(Duration::from_secs(600), poll) => result.map_err(|_| Error::new(4241, "Hex Connect registration expired"))?,
            _ = tokio::signal::ctrl_c() => Err(Error::new(5200, "Registration interrupted")),
        };
    }
    let mut result = invoke(home, &mut socket, method, p).await?;
    if method == "hexbot.devices.list"
        && let Some(devices) = result["devices"].as_array_mut()
    {
        for device in devices {
            // Keep the CLI's five fields stable as the apps gain more metadata.
            if let Some(d) = device.as_object_mut() {
                d.retain(|key, _| {
                    matches!(
                        key.as_str(),
                        "id" | "name" | "platform" | "created_at" | "last_seen_at"
                    )
                });
            }
        }
    }
    Ok(result)
}
/// Return None for commands implemented by the daemon entry point.
pub async fn dispatch(home: &Path, args: &[String]) -> Option<Result<()>> {
    let recognized = matches!(
        args.first().map(String::as_str),
        Some(
            "connect"
                | "devices"
                | "lan"
                | "usage-data"
                | "send"
                | "heartbeat"
                | "computer"
                | "computers"
                | "plugins"
                | "diagnostics"
                | "hermes"
        )
    ) || (args.first().map(String::as_str) == Some("bots")
        && args.get(1).map(String::as_str) != Some("list"));
    if !recognized {
        return None;
    }
    Some(execute(home, args).await.map(|v| {
        if args.first().map(String::as_str) == Some("usage-data") {
            if v["usage_data"] == true {
                println!("Usage data is on. Anonymous counts go to the Hexbot team: https://hexbot.app/docs/usage-data/");
            } else {
                println!("Usage data is off, and this daemon's install ID is deleted.");
            }
        } else if args.first().map(String::as_str) == Some("lan") {
            println!(
                "LAN access is {}.",
                if v["lan_enabled"] == true {
                    "on"
                } else {
                    "off"
                }
            );
            if v["lan_enabled"] == true {
                println!("Direct LAN HTTP does not encrypt sign-ins or chat. Use Tailscale or HTTPS on untrusted networks.");
            }
        // A heartbeat's status holds its checklist as `text`; show all of it.
        } else if let Some(text) = v["text"]
            .as_str()
            .filter(|_| args.first().map(String::as_str) != Some("heartbeat"))
        {
            println!("{text}");
        } else if let Some(url) = v["connected"].as_str() {
            println!("Connected: {url}");
        } else {
            println!("{}", serde_json::to_string_pretty(&v).unwrap());
        }
    }))
}

#[cfg(test)]
mod usage_data_tests {
    use super::*;

    fn args(words: &[&str]) -> Vec<String> {
        words.iter().map(|word| word.to_string()).collect()
    }

    #[test]
    fn usage_data_on_and_off_set_the_owner_setting() {
        assert_eq!(
            command(&args(&["usage-data", "on"])).unwrap(),
            ("hexbot.settings.set", json!({"patch":{"usage_data":true}}))
        );
        assert_eq!(
            command(&args(&["usage-data", "off"])).unwrap(),
            ("hexbot.settings.set", json!({"patch":{"usage_data":false}}))
        );
        assert!(command(&args(&["usage-data", "maybe"])).is_err());
        assert!(USAGE.contains("hexbot usage-data on | off"));
    }

    #[test]
    fn the_computer_pauses_and_resumes_the_bots() {
        let pause = ("hexbot.computer.control", json!({"holder":"user"}));
        let resume = ("hexbot.computer.control", json!({"holder":"bot"}));
        assert_eq!(command(&args(&["computer", "pause"])).unwrap(), pause);
        for (verb, on) in [("give", true), ("take", false)] {
            assert_eq!(
                command(&args(&[
                    "devices",
                    verb,
                    "device:mac",
                    "apple_notes",
                    "owl"
                ]))
                .unwrap(),
                (
                    "hexbot.computers.grant_service",
                    json!({"computer":"device:mac","service":"apple_notes","bot":"owl","on":on})
                )
            );
        }
        assert_eq!(
            command(&args(&["computers"])).unwrap(),
            ("hexbot.computers.list", json!({}))
        );
        assert_eq!(
            command(&args(&["computers", "give", "vm", "owl"])).unwrap(),
            (
                "hexbot.computers.grant",
                json!({"computer":"vm","capability":"terminal","bot":"owl","on":true})
            )
        );
        assert_eq!(
            command(&args(&["computers", "take", "device:mac", "owl"])).unwrap(),
            (
                "hexbot.computers.grant",
                json!({"computer":"device:mac","capability":"terminal","bot":"owl","on":false})
            )
        );
        assert_eq!(
            command(&args(&["computers", "give", "device:mac", "screen", "owl"])).unwrap(),
            (
                "hexbot.computers.grant",
                json!({"computer":"device:mac","capability":"screen","bot":"owl","on":true})
            )
        );
        assert_eq!(
            command(&args(&["computers", "host", "desktop", "on"])).unwrap(),
            (
                "hexbot.computers.set",
                json!({"computer":"host","desktop":true})
            )
        );
        assert_eq!(
            command(&args(&["computers", "vm", "off"])).unwrap(),
            ("hexbot.computers.set", json!({"computer":"vm","on":false}))
        );
        // The old form named a capability; a desktop is the Computer Use plugin's.
        assert!(command(&args(&["computers", "give", "vm", "desktop", "owl"])).is_err());
        assert_eq!(command(&args(&["computer", "resume"])).unwrap(), resume);
        // The name from before sharing still resumes them.
        assert_eq!(command(&args(&["computer", "give-back"])).unwrap(), resume);
        assert!(USAGE.contains("pause | resume"));
    }
}
