use super::*;
use std::fs;

/// A Cua for the bots' computer, whatever the machine running the test has
/// (CI has none), so it counts as able to run.
fn fake_cua(h: &Path) {
    let cua = h.join("cua");
    std::fs::write(&cua, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&cua, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua.to_string_lossy());
        Ok(())
    })
    .unwrap();
}
/// A desktop on a computer is the computer as an environment plus Computer
/// Use; taking it back here turns Computer Use off.
fn desk(h: &Path, computer: &str, bot: &str, on: bool) -> Result<()> {
    if on {
        set(h, computer, TERMINAL, bot, true)?;
    }
    set_computer_use(h, bot, on)
}

fn setup() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path())
        .unwrap()
        .execute_batch(
            "INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','admin',0);
         INSERT INTO bots(name,owner_id) VALUES ('owl','alice'),('fox','alice');
         INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES
           ('mac','MacBook','desktop','h1','alice',0),
           ('here','This computer','local','h2','alice',0);",
        )
        .unwrap();
    for bot in ["owl", "fox"] {
        fs::create_dir_all(home.path().join("profiles").join(bot)).unwrap();
    }
    // The fox has no terminal toolset; the owl has the defaults.
    fs::write(
        home.path().join("profiles/fox/config.yaml"),
        "tools:\n  enabled_toolsets: [file, web]\n",
    )
    .unwrap();
    home
}

#[test]
fn a_daemon_from_before_computers_keeps_what_its_bots_had() {
    let home = setup();
    let h = home.path();
    fake_cua(h);
    // Every bot had the bots' computer's desktop; the terminal toolset gave
    // this computer's terminal.
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
    assert!(has(h, "owl", HOST, TERMINAL).unwrap());
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
    assert!(has(h, "fox", VM, DESKTOP).unwrap());
    assert!(!has(h, "fox", HOST, TERMINAL).unwrap());
    let owl = crate::connectors::toolsets(h, "owl").unwrap();
    assert!(owl.contains(&"terminal".to_owned()) && owl.contains(&"computer_use".to_owned()));
    let fox = crate::connectors::toolsets(h, "fox").unwrap();
    assert!(!fox.contains(&"terminal".to_owned()) && fox.contains(&"computer_use".to_owned()));
    // Writing it down keeps every bot's Computer use on the bots' computer,
    // which now makes it one of the bot's environments: bash comes with it.
    migrate(h).unwrap();
    assert_eq!(
        common::read_config(h).unwrap()["computers"],
        // New bots keep what the daemon gave them: its default toolsets
        // include the terminal.
        json!({"vm":{"terminal":["fox","owl"]},"host":{"terminal":["owl"]},"computer_use":["fox","owl"],"defaults":{"host_terminal":true}})
    );
    assert!(has(h, "owl", VM, DESKTOP).unwrap() && has(h, "fox", VM, DESKTOP).unwrap());
    assert!(has(h, "owl", HOST, TERMINAL).unwrap() && !has(h, "fox", HOST, TERMINAL).unwrap());
    assert!(
        crate::connectors::toolsets(h, "fox")
            .unwrap()
            .contains(&"terminal".to_owned())
    );
    assert_eq!(crate::connectors::toolsets(h, "owl").unwrap(), owl);
    // Running it again keeps later changes.
    set(h, VM, TERMINAL, "fox", true).unwrap();
    migrate(h).unwrap();
    assert!(has(h, "fox", VM, TERMINAL).unwrap());
}

#[test]
fn grants_decide_the_terminal_and_computer_use_tools_both_ways() {
    let home = setup();
    let h = home.path();
    fake_cua(h);
    migrate(h).unwrap();
    desk(h, VM, "fox", false).unwrap();
    assert!(
        !crate::connectors::toolsets(h, "fox")
            .unwrap()
            .contains(&"computer_use".to_owned())
    );
    set(h, VM, TERMINAL, "fox", true).unwrap();
    assert!(
        crate::connectors::toolsets(h, "fox")
            .unwrap()
            .contains(&"terminal".to_owned())
    );
    set(h, VM, TERMINAL, "fox", false).unwrap();
    assert!(
        !crate::connectors::toolsets(h, "fox")
            .unwrap()
            .contains(&"terminal".to_owned())
    );
    // Turning the bots' computer off takes it from every bot until it is back.
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(true);
        Ok(())
    })
    .unwrap();
    assert!(!has(h, "owl", VM, DESKTOP).unwrap());
    assert!(!any(h, "owl", DESKTOP).unwrap());
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(false);
        Ok(())
    })
    .unwrap();
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
    assert!(set(h, "elsewhere", TERMINAL, "owl", true).is_err());
    assert!(set(h, VM, "printer", "owl", true).is_err());
}

#[test]
fn computer_use_puts_the_screens_of_a_bots_environments_in_reach() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let screens = |bot: &str| {
        [VM, HOST, "device:mac"]
            .into_iter()
            .filter(|c| has(h, bot, c, DESKTOP).unwrap())
            .collect::<Vec<_>>()
    };
    // fox works on every computer, with Computer Use off: no screen at all.
    for computer in [VM, HOST, "device:mac"] {
        set(h, computer, TERMINAL, "fox", true).unwrap();
    }
    crate::connectors::set_enabled(h, "fox", COMPUTER_USE, false).unwrap();
    assert!(screens("fox").is_empty());
    assert!(!crate::connectors::enabled(h, "fox", COMPUTER_USE).unwrap());
    // On: the bots' computer's and a user's computer's screens on Unix (paired
    // computers only on Windows, where local checked stdio MCP is unavailable);
    // this computer's only once its desktop is shared.
    crate::connectors::set_enabled(h, "fox", COMPUTER_USE, true).unwrap();
    assert!(crate::connectors::enabled(h, "fox", COMPUTER_USE).unwrap());
    if cfg!(unix) {
        assert_eq!(screens("fox"), [VM, "device:mac"]);
    } else {
        assert_eq!(screens("fox"), ["device:mac"]);
    }
    common::update_config(h, |c| {
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    if cfg!(unix) {
        assert_eq!(screens("fox"), [VM, HOST, "device:mac"]);
    } else {
        assert_eq!(screens("fox"), ["device:mac"]);
    }
    // A computer that isn't one of its environments has no screen for it.
    set(h, "device:mac", TERMINAL, "fox", false).unwrap();
    if cfg!(unix) {
        assert_eq!(screens("fox"), [VM, HOST]);
    } else {
        assert!(screens("fox").is_empty());
    }
    // A desktop is never granted on its own.
    let err = set(h, VM, DESKTOP, "fox", true).err().unwrap();
    assert!(err.message.contains("Computer Use"), "{}", err.message);
    // The connector lists it, ready, with fox on.
    let list = crate::connectors::list(h, None).unwrap();
    let row = list["connectors"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == COMPUTER_USE)
        .unwrap()
        .clone();
    assert_eq!(row["name"], "Computer Use");
    assert_eq!(row["ready"], true);
    assert!(
        row["enabled_bots"]
            .as_array()
            .unwrap()
            .contains(&json!("fox"))
    );
}

#[test]
fn an_upgrade_without_cua_gives_no_bash_for_the_bots_computer() {
    let home = setup();
    let h = home.path();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    migrate(h).unwrap();
    // fox had no terminal: the bots' computer it now works on can't run
    // here, so it gets no bash, and its Terminal switch stays off.
    assert!(has(h, "fox", VM, TERMINAL).unwrap());
    assert!(!any(h, "fox", TERMINAL).unwrap());
    let fox = crate::connectors::toolsets(h, "fox").unwrap();
    assert!(!fox.contains(&"terminal".to_owned()), "{fox:?}");
    // Turning it on gives this computer instead.
    sync_tools(h, "fox", true, true).unwrap();
    assert!(has(h, "fox", HOST, TERMINAL).unwrap());
    sync_tools(h, "fox", false, true).unwrap();
    // With Cua here, the bots' computer counts again.
    set(h, VM, TERMINAL, "fox", true).unwrap();
    let cua = h.join("cua");
    std::fs::write(&cua, "#!/bin/sh\n").unwrap();
    #[cfg(unix)]
    std::fs::set_permissions(&cua, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua.to_string_lossy());
        Ok(())
    })
    .unwrap();
    assert!(any(h, "fox", TERMINAL).unwrap());
    assert!(
        crate::connectors::toolsets(h, "fox")
            .unwrap()
            .contains(&"terminal".to_owned())
    );
}

#[test]
fn setup_decides_a_new_bots_computer_use() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computers"]["defaults"] = json!({"host_terminal": true, "computer_use": false});
        Ok(())
    })
    .unwrap();
    // fox stands for a bot made now: the upgrade gave the existing ones
    // Computer Use.
    set_computer_use(h, "fox", false).unwrap();
    new_bot(h, "fox").unwrap();
    assert!(has(h, "fox", HOST, TERMINAL).unwrap());
    assert!(!computer_use_on(h, "fox").unwrap());
    common::update_config(h, |c| {
        c["computers"]["defaults"]["computer_use"] = json!(true);
        Ok(())
    })
    .unwrap();
    new_bot(h, "fox").unwrap();
    assert!(computer_use_on(h, "fox").unwrap());
    // A deleted bot leaves the connector too.
    forget_bot(h, "fox").unwrap();
    assert!(!computer_use_on(h, "fox").unwrap());
}

#[test]
fn the_tool_switches_give_and_take_computers() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    fake_cua(h);
    sync_tools(h, "owl", false, true).unwrap();
    assert!(granted(h, "owl").unwrap().is_empty());
    // On again: the default computer for each, the bots' computer first.
    sync_tools(h, "owl", true, true).unwrap();
    assert!(has(h, "owl", VM, TERMINAL).unwrap());
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
    // Already on: nothing moves.
    set(h, HOST, TERMINAL, "owl", true).unwrap();
    set(h, VM, TERMINAL, "owl", false).unwrap();
    sync_tools(h, "owl", true, true).unwrap();
    assert!(has(h, "owl", HOST, TERMINAL).unwrap());
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
}

#[test]
fn a_deleted_bot_leaves_every_computer_and_its_apps() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Safari", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Notes", false).unwrap();
    forget_bot(h, "owl").unwrap();
    assert!(granted(h, "owl").unwrap().is_empty());
    assert!(always_apps(h, "device:mac", "owl").unwrap().is_empty());
    assert!(!app_allowed(h, "device:mac", "owl", "s1", "Notes").unwrap());
}

#[test]
fn sections_freeze_their_computers_and_the_prompt_names_them() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, VM, TERMINAL, "owl", true).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    // A revoked or unknown device is left out.
    desk(h, "device:gone", "owl", true).unwrap();
    let list = session_list(h, "alice", "owl").unwrap();
    let ids = list
        .as_array()
        .unwrap()
        .iter()
        .map(|c| c["id"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert_eq!(ids, ["vm", "host", "device:mac"]);
    assert_eq!(list[2]["name"], "MacBook");
    assert_eq!(default_for(&list, TERMINAL).as_deref(), Some("vm"));
    assert_eq!(default_for(&list, DESKTOP).as_deref(), Some("vm"));
    let prompt = prompt_block(&list);
    assert!(prompt.contains("# Computers"));
    assert!(prompt.contains("Without it, bash runs on vm and computer_use acts on vm."));
    assert!(prompt.contains("- device:mac: MacBook"));
    assert!(prompt.contains("desktop"));
    // Nothing to say without computers.
    assert_eq!(prompt_block(&json!([])), "");
}

#[test]
fn a_click_reaches_every_app_with_a_window_under_it() {
    let windows = vec![
        json!({"app":"Notes","focused":false,"position":[0.0,0.0],"size":[500.0,500.0],"state":"normal"}),
        json!({"app":"Safari","focused":true,"position":[400.0,0.0],"size":[500.0,500.0],"state":"normal"}),
        json!({"app":"Mail","focused":false,"position":[0.0,600.0],"size":[300.0,300.0],"state":"minimized"}),
    ];
    // Cua doesn't say which window is in front, so an overlap reaches both.
    assert_eq!(apps_at(&windows, Some((450., 100.))), ["Notes", "Safari"]);
    assert_eq!(apps_at(&windows, Some((100., 100.))), ["Notes"]);
    // A minimized window takes no click, and nothing else is there: unknown.
    assert!(apps_at(&windows, Some((100., 700.))).is_empty());
    // Without a point, keys go to the focused window.
    assert_eq!(apps_at(&windows, None), ["Safari"]);
    assert!(apps_at(&[], None).is_empty());
}

#[test]
fn editors_and_ides_never_take_input() {
    for app in [
        "Code",
        "Visual Studio Code",
        "Cursor",
        "Zed",
        "Xcode",
        "IntelliJ IDEA",
        "PyCharm CE",
        "Android Studio",
    ] {
        assert!(blocked_app(app).is_some(), "{app}");
    }
    for app in ["Notes", "Safari", "Figma", "Mail"] {
        assert!(blocked_app(app).is_none(), "{app}");
    }
}

#[test]
fn terminals_and_hexbot_never_take_input_and_browsers_warn() {
    for app in [
        "Terminal",
        "iTerm2",
        "Ghostty",
        "Windows Terminal",
        "Hexbot",
        "Hexbot Nightly",
        "powershell",
    ] {
        assert!(blocked_app(app).is_some(), "{app}");
    }
    for app in ["Safari", "Notes", "Figma"] {
        assert!(blocked_app(app).is_none(), "{app}");
    }
    assert!(app_warning("Google Chrome").is_some());
    assert!(app_warning("Finder").is_some());
    assert!(app_warning("Notes").is_none());
}

#[test]
fn allowed_apps_last_for_the_conversation_or_always() {
    let home = setup();
    let h = home.path();
    allow_app(h, HOST, "owl", "s1", "Notes", false).unwrap();
    assert!(app_allowed(h, HOST, "owl", "s1", "notes").unwrap());
    assert!(!app_allowed(h, HOST, "owl", "s2", "Notes").unwrap());
    assert!(!app_allowed(h, HOST, "fox", "s1", "Notes").unwrap());
    allow_app(h, HOST, "owl", "s1", "Safari", true).unwrap();
    allow_app(h, HOST, "owl", "s1", "safari", true).unwrap();
    assert_eq!(always_apps(h, HOST, "owl").unwrap(), ["Safari"]);
    assert!(app_allowed(h, HOST, "owl", "s9", "Safari").unwrap());
    remove_app(h, HOST, "owl", "SAFARI").unwrap();
    assert!(!app_allowed(h, HOST, "owl", "s9", "Safari").unwrap());
    remove_app(h, HOST, "owl", "Notes").unwrap();
    assert!(!app_allowed(h, HOST, "owl", "s1", "Notes").unwrap());
}

#[cfg(target_os = "macos")]
#[tokio::test]
async fn a_mac_can_use_its_own_desktop_tools_without_installing_a_driver() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    assert_eq!(host_target(h).await.unwrap(), MAC_DESKTOP);
    setup_host_desktop(h).await.unwrap();
    common::update_config(h, |c| {
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    desk(h, HOST, "owl", true).unwrap();
    let listed = list(h, "alice").await.unwrap();
    let desktop = &listed["computers"][1]["desktop"];
    assert_eq!(desktop["on"], true);
    assert_eq!(desktop["ready"], desktop["note"].is_null());
    if let Some(note) = desktop["note"].as_str() {
        assert!(note.starts_with("Allow Hexbot Computer Use in "), "{note}");
    }
    let (width, height) = screen_points(h, "alice", "owl", None, HOST).await.unwrap();
    assert!(width > 0. && height > 0.);
    // A second bot uses the same helper (and cursor panel), with its own
    // grants. A final send cannot start a second worker.
    fs::write(h.join("profiles/fox/.env"), "FOX_ONLY=1\n").unwrap();
    desk(h, HOST, "fox", true).unwrap();
    desktop_send_until(
        h,
        "alice",
        "fox",
        HOST,
        None,
        "computer_get_screen_size",
        json!({}),
        None,
        true,
    )
    .await
    .unwrap();
    desk(h, HOST, "owl", false).unwrap();
    assert!(screen_points(h, "alice", "owl", None, HOST).await.is_none());
}

#[tokio::test]
async fn desktop_checks_refuse_what_is_not_granted_or_set_up() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let click = json!({"action":"click","coordinate":[1,2]});
    // The bots' computer needs no app check.
    assert!(matches!(
        check_desktop(h, "alice", "owl", "s1", VM, "smart", &click)
            .await
            .unwrap(),
        Needs::Nothing
    ));
    // Not one of the bot's environments.
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "smart", &click)
        .await
        .err()
        .unwrap();
    assert!(
        err.message.contains("can't use the desktop of device:mac"),
        "{}",
        err.message
    );
    // An environment with Computer Use, but this computer's desktop is not
    // shared: no bot has it, and the bot is told why.
    desk(h, HOST, "owl", true).unwrap();
    assert!(!has(h, "owl", HOST, DESKTOP).unwrap());
    let err = check_desktop(h, "alice", "owl", "s1", HOST, "smart", &click)
        .await
        .err()
        .unwrap();
    assert!(
        err.message.contains("not set up for bots"),
        "{}",
        err.message
    );
    // shell is refused on a user's computer, before anything reaches it.
    desk(h, "device:mac", "owl", true).unwrap();
    let shell = json!({"action":"shell","command":"ls"});
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &shell)
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("Use bash"));
    // Looking needs no app.
    assert!(matches!(
        check_desktop(
            h,
            "alice",
            "owl",
            "s1",
            "device:mac",
            "smart",
            &json!({"action":"screenshot"})
        )
        .await
        .unwrap(),
        Needs::Nothing
    ));
    // Launching names its app: a terminal is refused in every mode, another app asks.
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"launch","app":"Terminal"}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Terminal apps"));
    match check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "smart",
        &json!({"action":"launch","app":"Safari"}),
    )
    .await
    .unwrap()
    {
        Needs::App {
            app,
            command,
            reason,
        } => {
            assert_eq!(app, "Safari");
            assert_eq!(command, "Use Safari on MacBook");
            assert!(reason.contains("signed in to your accounts"));
        }
        Needs::Nothing => panic!("Safari should ask"),
    }
    // Bypass asks for no app.
    assert!(matches!(
        check_desktop(
            h,
            "alice",
            "owl",
            "s1",
            "device:mac",
            "off",
            &json!({"action":"launch","app":"Safari"})
        )
        .await
        .unwrap(),
        Needs::Nothing
    ));
}

#[tokio::test]
async fn a_user_computer_attaches_answers_and_goes_offline() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    // Offline: the tool says so.
    let err = terminal(h, "alice", "owl", "device:mac", "ls", None, || Ok(()))
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("offline"));
    // The daemon's own app can't attach as a user's computer.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    assert!(attach(h, "alice", "here", 1, tx.clone(), &json!({"terminal":true})).is_err());
    let connection = connection_id();
    attach(
        h,
        "alice",
        "mac",
        connection,
        tx,
        &json!({"terminal":true,"desktop":false,"os":"macOS","name":"mac"}),
    )
    .unwrap();
    let listed = list(h, "alice").await.unwrap();
    let mac = listed["computers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "device:mac")
        .unwrap()
        .clone();
    assert_eq!(mac["online"], true);
    assert_eq!(mac["os"], "macOS");
    assert_eq!(mac["terminal"]["bots"], json!(["owl"]));
    // A command goes to that connection; its answer comes back.
    let home2 = h.to_owned();
    let run = tokio::spawn(async move {
        terminal(
            &home2,
            "alice",
            "owl",
            "device:mac",
            "ls ~",
            Some(5),
            || Ok(()),
        )
        .await
    });
    let frame = rx.recv().await.unwrap();
    assert_eq!(frame["params"]["type"], "hexbot.computers.request");
    let payload = &frame["params"]["payload"];
    assert_eq!(payload["kind"], "terminal");
    assert_eq!(payload["command"], "ls ~");
    let id = payload["request_id"].as_str().unwrap().to_owned();
    // Another device can't answer it.
    assert!(reply(h, "other", &json!({"request_id":id})).is_err());
    reply(
        h,
        "mac",
        &json!({"request_id":id,"result":{"output":"Documents\n","exit_code":0}}),
    )
    .unwrap();
    let result = run.await.unwrap().unwrap();
    assert_eq!(result["output"], "Documents\n");
    // The desktop was not allowed on that computer.
    desk(h, "device:mac", "owl", true).unwrap();
    let err = act(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("smart".into()),
        &json!({"action":"screenshot"}),
    )
    .await
    .err()
    .unwrap();
    assert!(
        err.message
            .contains("does not let Computer Use reach its screen")
    );
    // Closing the connection fails what still waits and takes it offline.
    let home3 = h.to_owned();
    let waiting = tokio::spawn(async move {
        terminal(
            &home3,
            "alice",
            "owl",
            "device:mac",
            "sleep 9",
            Some(30),
            || Ok(()),
        )
        .await
    });
    rx.recv().await.unwrap();
    detach(h, "mac", connection + 1000);
    detach(h, "mac", connection);
    let err = waiting.await.unwrap().err().unwrap();
    assert!(err.message.contains("offline"));
    let listed = list(h, "alice").await.unwrap();
    let mac = listed["computers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "device:mac")
        .unwrap()
        .clone();
    assert_eq!(mac["online"], false);
    // Its grants stay, so the user can still manage them.
    assert_eq!(mac["terminal"]["bots"], json!(["owl"]));
}

#[test]
fn command_output_keeps_its_end_and_says_how_it_ended() {
    let long = "x".repeat(OUTPUT_CAP + 10) + "END";
    let result = command_result(long, 0, false, 5);
    let text = result["output"].as_str().unwrap();
    assert!(text.starts_with("[earlier output cut]"));
    assert!(text.ends_with("END"));
    assert!(
        command_result("".into(), 2, false, 5)["output"]
            .as_str()
            .unwrap()
            .contains("[exit code 2]")
    );
    assert!(
        command_result("".into(), 124, true, 5)["output"]
            .as_str()
            .unwrap()
            .contains("Stopped after 5 s")
    );
}

#[test]
fn fresh_vm_install_waits_for_cua_without_granting_the_host() {
    let home = common::TestHome::new();
    let h = home.path();
    db::migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    migrate(h).unwrap();
    db::open(h).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0); INSERT INTO bots(name,owner_id) VALUES('owl','alice');").unwrap();
    new_bot(h, "owl").unwrap();
    assert!(!has(h, "owl", HOST, TERMINAL).unwrap());
    assert!(has(h, "owl", VM, TERMINAL).unwrap());
    assert!(!vm_usable(h).unwrap());
    let terminal = |tools: &[&str]| {
        let response = crate::catalog::call(
            h,
            "alice",
            "hexbot.bots.update",
            &json!({"name":"owl","tools":tools}),
        )
        .unwrap()
        .unwrap();
        response["bot"]["tools"]
            .as_array()
            .unwrap()
            .contains(&json!("terminal"))
    };
    assert!(!terminal(&["files"]));
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
    assert!(terminal(&["files", "terminal"]));
    assert!(!any(h, "owl", TERMINAL).unwrap());
    assert!(has(h, "owl", VM, TERMINAL).unwrap());
    assert!(!has(h, "owl", HOST, TERMINAL).unwrap());
    fake_cua(h);
    assert!(vm_usable(h).unwrap());
}

#[test]
fn fresh_host_install_skips_the_vm_even_when_cua_is_available() {
    let home = common::TestHome::new();
    let h = home.path();
    db::migrate(h).unwrap();
    fs::write(h.join("first-computer"), "host").unwrap();
    fake_cua(h);
    migrate(h).unwrap();
    let conn = db::open(h).unwrap();
    conn.execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0); INSERT INTO bots(name,owner_id) VALUES('owl','alice');").unwrap();
    conn.execute(
        "INSERT OR REPLACE INTO settings(key,value) VALUES('workspace_dir',?)",
        [json!(home.workspace()).to_string()],
    )
    .unwrap();
    new_bot(h, "owl").unwrap();
    assert!(!vm_on(h).unwrap());
    assert!(has(h, "owl", HOST, TERMINAL).unwrap());
    assert!(!has(h, "owl", HOST, DESKTOP).unwrap());
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
    assert!(home.workspace().join("Shared").is_dir());
    let path: String = conn
        .query_row("SELECT workdir FROM bots WHERE name='owl'", [], |row| {
            row.get(0)
        })
        .unwrap();
    assert_eq!(
        Path::new(&path),
        fs::canonicalize(home.workspace().join("owl")).unwrap()
    );
}

#[test]
fn new_bots_get_the_bots_computer_or_this_computers_terminal() {
    let home = setup();
    let h = home.path();
    // Before computers are kept, nothing is written.
    new_bot(h, "owl").unwrap();
    assert!(configured(h).unwrap().is_none());
    migrate(h).unwrap();
    // Cua is missing here, so a new bot gets this computer's terminal.
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,owner_id) VALUES ('newt','alice')",
            [],
        )
        .unwrap();
    new_bot(h, "newt").unwrap();
    assert!(has(h, "newt", HOST, TERMINAL).unwrap());
    assert!(!has(h, "newt", VM, TERMINAL).unwrap());
}

#[test]
fn setup_saying_no_to_this_computer_holds_without_the_bots_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        c["computers"]["defaults"] = json!({"host_terminal": false, "host_desktop": false});
        Ok(())
    })
    .unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,owner_id) VALUES ('newt','alice')",
            [],
        )
        .unwrap();
    new_bot(h, "newt").unwrap();
    assert!(granted(h, "newt").unwrap().is_empty());
}

/// A user's computer that answers like Cua: its window list is whatever the
/// test sets, and every other action succeeds and is recorded.
fn fake_mac(
    h: &Path,
    windows: std::sync::Arc<Mutex<Value>>,
) -> (u64, std::sync::Arc<Mutex<Vec<String>>>) {
    fake_mac_holding(h, windows, None)
}
/// A tool the fake computer holds its reply to: it says the request came
/// (`.1`) and replies once released (`.2`).
type Hold = (
    &'static str,
    std::sync::Arc<tokio::sync::Notify>,
    std::sync::Arc<tokio::sync::Notify>,
);
fn fake_mac_holding(
    h: &Path,
    windows: std::sync::Arc<Mutex<Value>>,
    hold: Option<Hold>,
) -> (u64, std::sync::Arc<Mutex<Vec<String>>>) {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let connection = connection_id();
    attach(
        h,
        "alice",
        "mac",
        connection,
        tx,
        &json!({"terminal":true,"desktop":true,"os":"macOS"}),
    )
    .unwrap();
    let done = std::sync::Arc::new(Mutex::new(vec![]));
    let (home, seen) = (h.to_owned(), done.clone());
    tokio::spawn(async move {
        while let Some(frame) = rx.recv().await {
            let payload = &frame["params"]["payload"];
            let id = payload["request_id"].as_str().unwrap().to_owned();
            let tool = payload["tool"].as_str().unwrap_or("").to_owned();
            // Looking at the screen's size warms the session: not an action.
            let result = if tool == "computer_get_screen_size" {
                json!({"content":[{"type":"text","text":"{\"width\":1200}"}]})
            } else if tool == "computer_window_list" {
                let text = json!({"windows": windows.lock().unwrap().clone()}).to_string();
                json!({"content":[{"type":"text","text":text}]})
            } else if tool == "computer_target" && payload["args"]["action"] == "screenshot" {
                let windows = windows.lock().unwrap();
                let selected = windows
                    .as_array()
                    .unwrap()
                    .iter()
                    .find(|w| w["window_id"] == payload["args"]["window_id"])
                    .unwrap();
                json!({"target":selected, "content":[{"type":"image","mimeType":"image/png",
                    "data":"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII="}]})
            } else {
                if tool == "computer_target" {
                    assert_eq!(
                        payload["args"]["expected"]["window_id"],
                        payload["args"]["window_id"]
                    );
                    assert!(payload["args"]["cursor"].is_object());
                }
                seen.lock().unwrap().push(tool.clone());
                json!({"content":[{"type":"text","text":"ok"}]})
            };
            if let Some((held, came, release)) = &hold
                && *held == tool
            {
                came.notify_one();
                release.notified().await;
            }
            reply(&home, "mac", &json!({"request_id":id,"result":result})).unwrap();
        }
    });
    (connection, done)
}

/// As if the bot had just taken a screenshot of `computer` this wide, on a
/// screen 1200 points wide (what the fake computer reports).
fn shot(home: &Path, computer: &str, width: f64) {
    shot_on(home, computer, width, 1200.);
}
fn shot_on(home: &Path, computer: &str, width: f64, points: f64) {
    SHOTS.get_or_init(Default::default).lock().unwrap().insert(
        (home.to_owned(), computer.to_owned()),
        Shot::Screen(width, (points, 0.)),
    );
}
fn window(app: &str, focused: bool, x: f64) -> Value {
    json!({"app":app,"focused":focused,"position":[x,0.0],"size":[400.0,400.0],"state":"normal"})
}

#[tokio::test]
async fn typing_goes_to_the_focused_app_whatever_point_the_bot_names() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let windows = std::sync::Arc::new(Mutex::new(json!([
        window("Terminal", true, 0.),
        window("Notes", false, 500.)
    ])));
    let (connection, _) = fake_mac(h, windows.clone());
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    // A point inside Notes can't disguise typing that lands in Terminal.
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"type","text":"rm -rf ~","coordinate":[600,100]}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("focused window"), "{}", err.message);
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"type","text":"rm -rf ~"}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    // A click checks the window under it, once a screenshot gave the scale.
    shot(h, "device:mac", 1200.);
    assert!(matches!(
        check_desktop(
            h,
            "alice",
            "owl",
            "s1",
            "device:mac",
            "smart",
            &json!({"action":"click","coordinate":[600,100]})
        )
        .await
        .unwrap(),
        Needs::Nothing
    ));
    // A click must name its point, and a point on no listed window is refused.
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"click"}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("coordinate"), "{}", err.message);
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"click","coordinate":[2000,2000]}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Can't tell which app"));
    // open can't be checked, so it is refused.
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"open","url":"https://x.example"}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("open is refused"));
    // A terminal over an allowed, focused app still blocks the click.
    *windows.lock().unwrap() = json!([window("Notes", true, 0.), window("iTerm2", false, 200.)]);
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"click","coordinate":[300,100]}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    // An editor takes no input at all, clicks included, even once allowed.
    *windows.lock().unwrap() = json!([window("Code", true, 0.)]);
    allow_app(h, "device:mac", "owl", "s1", "Code", true).unwrap();
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"click","coordinate":[100,100]}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Editors and IDEs"), "{}", err.message);
    // A drag reaches both ends.
    *windows.lock().unwrap() = json!([window("Notes", true, 0.), window("Safari", false, 500.)]);
    match check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "smart",
        &json!({"action":"drag","coordinate":[100,100],"to_coordinate":[600,100]}),
    )
    .await
    .unwrap()
    {
        Needs::App { app, .. } => assert_eq!(app, "Safari"),
        Needs::Nothing => panic!("the drag's end in Safari should ask"),
    }
    // The point checked is the point pressed: a malformed coordinate is
    // refused, never swapped for from_coordinate somewhere unchecked.
    for start in [json!([100, 100, 0]), json!([100.5, 100])] {
        let args = json!({"action":"drag","coordinate":start,"from_coordinate":[600,100],"to_coordinate":[120,100]});
        assert!(
            check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &args)
                .await
                .is_err(),
            "{args}"
        );
        assert!(crate::computers::translate(&args).is_err(), "{args}");
        // `translate` refuses it first in check_desktop; the drag check
        // refuses it on its own too.
        assert!(
            target_apps(h, "alice", "owl", None, "device:mac", "drag", &args)
                .await
                .is_err(),
            "{args}"
        );
    }
    // from_coordinate alone is the start, for both.
    let args = json!({"action":"drag","from_coordinate":[600,100],"to_coordinate":[120,100]});
    match check_desktop(h, "alice", "owl", "s1", "device:mac", "smart", &args)
        .await
        .unwrap()
    {
        Needs::App { app, .. } => assert_eq!(app, "Safari"),
        Needs::Nothing => panic!("the drag's start in Safari should ask"),
    }
    assert_eq!(
        crate::computers::translate(&args).unwrap().2["start_x"],
        600
    );
    detach(h, "mac", connection);
}

#[tokio::test]
async fn an_action_rechecks_its_target_and_grant_right_before_it_runs() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let windows = std::sync::Arc::new(Mutex::new(json!([window("Notes", true, 0.)])));
    let (connection, done) = fake_mac(h, windows.clone());
    allow_app(h, "device:mac", "owl", "s1", "Notes", false).unwrap();
    let key = json!({"action":"key","keys":"enter"});
    act(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("smart".into()),
        &key,
    )
    .await
    .unwrap();
    assert_eq!(*done.lock().unwrap(), ["computer_key"]);
    // Focus moved to an app the user never allowed: the old yes doesn't carry it.
    *windows.lock().unwrap() = json!([window("Mail", true, 0.)]);
    let err = act(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("smart".into()),
        &key,
    )
    .await
    .err()
    .unwrap();
    assert!(
        err.message.contains("The screen changed"),
        "{}",
        err.message
    );
    // Or to a terminal, which is refused even in Bypass.
    *windows.lock().unwrap() = json!([window("iTerm2", true, 0.)]);
    let err = act(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("off".into()),
        &key,
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("Terminal apps"));
    // The grant taken away while a card waited.
    *windows.lock().unwrap() = json!([window("Notes", true, 0.)]);
    desk(h, "device:mac", "owl", false).unwrap();
    let err = act(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("smart".into()),
        &key,
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("can't use the desktop"));
    assert_eq!(
        done.lock().unwrap().len(),
        1,
        "nothing else reached the computer"
    );
    detach(h, "mac", connection);
}

#[test]
fn creating_hexbot_keeps_setups_no_to_this_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        c["computers"]["defaults"] = json!({"host_terminal": false, "host_desktop": false});
        Ok(())
    })
    .unwrap();
    let created = crate::catalog::call(h, "alice", "hexbot.bots.create_primary", &json!({}))
        .expect("recognized method")
        .unwrap();
    let name = created["bot"]["name"].as_str().unwrap();
    // Its tool list names Terminal, but setup said no and there is no bots' computer.
    assert!(
        granted(h, name).unwrap().is_empty(),
        "{:?}",
        granted(h, name).unwrap()
    );
}

#[test]
fn restricted_sections_keep_the_computers_their_tools_reach() {
    let list = json!([
        {"id":"vm","name":"The bots' computer","kind":"vm","os":"Linux","terminal":true,"desktop":true},
        {"id":"host","name":"studio","kind":"host","os":"macOS","terminal":true,"desktop":false},
        {"id":"device:mac","name":"MacBook","kind":"device","os":"macOS","terminal":false,"desktop":true}
    ]);
    let bash_only = restricted_list(&list, true, false);
    assert_eq!(
        grants_of(&bash_only),
        json!([["vm", true, false], ["host", true, false]])
    );
    assert_eq!(restricted_list(&list, false, false), json!([]));
    assert_eq!(
        grants_of(&restricted_list(&list, true, true)),
        grants_of(&list)
    );
}

#[test]
fn what_a_computer_reports_never_rebuilds_a_chat() {
    let before = json!([{"id":"device:mac","name":"MacBook","kind":"device","os":"a desktop","terminal":true,"desktop":false}]);
    let after = json!([{"id":"device:mac","name":"MacBook Pro","kind":"device","os":"macOS","terminal":true,"desktop":false}]);
    assert_eq!(grants_of(&before), grants_of(&after));
    let more = json!([{"id":"device:mac","name":"MacBook","kind":"device","os":"macOS","terminal":true,"desktop":true}]);
    assert_ne!(grants_of(&before), grants_of(&more));
}

#[test]
fn a_point_with_an_unknown_window_on_it_is_unknown() {
    let allowed = json!({"app":"Notes","focused":true,"position":[0.0,0.0],"size":[500.0,500.0],"state":"normal"});
    let unnamed = json!({"app":"","focused":false,"position":[100.0,100.0],"size":[100.0,100.0],"state":"normal"});
    let unplaced = json!({"app":"Terminal","focused":false,"state":"normal"});
    assert!(apps_at(&[allowed.clone(), unnamed], Some((150., 150.))).is_empty());
    // A window that can't be placed may be anywhere, so it counts everywhere.
    assert_eq!(
        apps_at(&[allowed, unplaced], Some((10., 10.))),
        ["Notes", "Terminal"]
    );
}

#[test]
fn more_terminal_emulators_and_shells_are_blocked() {
    for app in [
        "foot",
        "urxvt",
        "rxvt-unicode",
        "st",
        "xfce4-terminal",
        "Tabby",
        "PuTTY",
        "Command Prompt",
        "pwsh",
        "WezTerm",
        "cool-retro-term",
    ] {
        assert!(blocked_app(app).is_some(), "{app}");
    }
}

#[test]
fn the_bots_computer_runs_a_command_as_written_and_cleans_up() {
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("seen");
    let command = format!(
        "printf '%s|' 'a b' \"it's\"; echo done > {}",
        marker.display()
    );
    let line = vm_line("unit", &command);
    assert!(line.starts_with("setsid -w sh -c "));
    // This computer may lack setsid; the rest of the line is plain sh.
    let out = std::process::Command::new("sh")
        .arg("-c")
        .arg(line.replacen("setsid -w ", "", 1))
        .output()
        .unwrap();
    assert_eq!(String::from_utf8_lossy(&out.stdout), "a b|it's|");
    assert!(marker.exists());
    assert!(!Path::new("/tmp/hexbot-run-unit").exists());
}

#[test]
fn a_page_showing_hexbot_counts_as_hexbot_in_any_app() {
    let windows = vec![
        json!({"app":"Google Chrome","title":"Hexbot — Google Chrome","focused":true,"position":[0.0,0.0],"size":[500.0,500.0],"state":"normal"}),
    ];
    let apps = apps_at(&windows, Some((10., 10.)));
    assert_eq!(apps, ["Hexbot in Google Chrome"]);
    assert!(blocked_app(&apps[0]).is_some());
    assert_eq!(apps_at(&windows, None), ["Hexbot in Google Chrome"]);
    // Hex Connect's pages sign apps in to the owner's daemons: the same.
    let connect = vec![
        json!({"app":"Google Chrome","title":"Connect the app | Hex Connect – Google Chrome","focused":true}),
    ];
    assert_eq!(apps_at(&connect, None), ["Hexbot in Google Chrome"]);
}

#[test]
fn the_terminal_switch_in_bot_settings_takes_and_gives_computers() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    assert!(has(h, "owl", HOST, TERMINAL).unwrap());
    let tools = |list: &[&str]| json!({"name":"owl","tools":list});
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &tools(&["files", "computer_use"]),
    )
    .expect("recognized method")
    .unwrap();
    assert!(!any(h, "owl", TERMINAL).unwrap());
    assert!(
        !crate::connectors::toolsets(h, "owl")
            .unwrap()
            .contains(&"terminal".to_owned())
    );
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &tools(&["files", "terminal", "computer_use"]),
    )
    .expect("recognized method")
    .unwrap();
    assert!(any(h, "owl", TERMINAL).unwrap());
}

#[tokio::test]
async fn a_stopped_command_tells_the_computer_to_end_it() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let connection = connection_id();
    attach(h, "alice", "mac", connection, tx, &json!({"terminal":true})).unwrap();
    let home2 = h.to_owned();
    let running = tokio::spawn(async move {
        terminal(
            &home2,
            "alice",
            "owl",
            "device:mac",
            "sleep 60; rm -rf ~/work",
            Some(120),
            || Ok(()),
        )
        .await
    });
    let request = rx.recv().await.unwrap();
    let id = request["params"]["payload"]["request_id"]
        .as_str()
        .unwrap()
        .to_owned();
    running.abort();
    let cancel = rx.recv().await.unwrap();
    assert_eq!(cancel["params"]["payload"]["kind"], "cancel");
    assert_eq!(cancel["params"]["payload"]["cancels"], id);
    detach(h, "mac", connection);
}

#[test]
fn a_stop_before_the_command_starts_still_stops_it() {
    let run = format!("unit-{}", std::process::id());
    let dir = tempfile::tempdir().unwrap();
    let marker = dir.path().join("ran");
    // The stop comes first: the command sees its marker and never runs.
    std::process::Command::new("sh")
        .arg("-c")
        .arg(vm_stop_line(&run))
        .status()
        .unwrap();
    let line = vm_line(&run, &format!("touch {}", marker.display()));
    let status = std::process::Command::new("sh")
        .arg("-c")
        .arg(line.replacen("setsid -w ", "", 1))
        .status()
        .unwrap();
    assert_eq!(status.code(), Some(130));
    assert!(!marker.exists());
    assert!(!Path::new(&format!("/tmp/hexbot-stop-{run}")).exists());
}

#[test]
fn turning_terminal_back_on_without_cua_gives_this_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    sync_tools(h, "owl", false, true).unwrap();
    assert!(!any(h, "owl", TERMINAL).unwrap());
    sync_tools(h, "owl", true, true).unwrap();
    assert!(has(h, "owl", HOST, TERMINAL).unwrap());
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
}

#[tokio::test]
async fn a_request_that_times_out_is_cancelled_on_the_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let connection = connection_id();
    attach(h, "alice", "mac", connection, tx, &json!({"desktop":true})).unwrap();
    let err = device_call(
        h,
        "alice",
        "mac",
        DESKTOP,
        json!({"tool":"computer_click"}),
        Duration::from_millis(50),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("took too long"));
    let request = rx.recv().await.unwrap();
    let cancel = rx.recv().await.unwrap();
    assert_eq!(cancel["params"]["payload"]["kind"], "cancel");
    assert_eq!(
        cancel["params"]["payload"]["cancels"],
        request["params"]["payload"]["request_id"]
    );
    detach(h, "mac", connection);
}

/// The command line as the bots' computer runs it, with a new session made
/// by python where this computer has no setsid.
#[cfg(unix)]
fn local_vm_line(line: &str) -> String {
    line.replacen(
        "setsid -w ",
        "python3 -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])' ",
        1,
    )
}

#[cfg(unix)]
#[test]
fn a_stop_ends_a_running_command_and_what_it_started_under_dash_too() {
    for shell in ["/bin/sh", "/bin/dash"] {
        if !Path::new(shell).exists() {
            continue;
        }
        let run = format!("unit-running-{}-{}", std::process::id(), shell.len());
        let dir = tempfile::tempdir().unwrap();
        let after = dir.path().join("after");
        let line = local_vm_line(&vm_line(
            &run,
            &format!("sleep 30 & sleep 30; touch {}", after.display()),
        ));
        let mut child = std::process::Command::new(shell)
            .arg("-c")
            .arg(&line)
            .spawn()
            .unwrap();
        let file = format!("/tmp/hexbot-run-{run}");
        let started = std::time::Instant::now();
        // The file appears, then its id: wait for both.
        while std::fs::read_to_string(&file).map_or(true, |s| s.trim().is_empty())
            && started.elapsed() < Duration::from_secs(5)
        {
            std::thread::sleep(Duration::from_millis(20));
        }
        let group: i32 = std::fs::read_to_string(&file)
            .unwrap()
            .trim()
            .parse()
            .unwrap();
        let status = std::process::Command::new(shell)
            .arg("-c")
            .arg(vm_stop_line(&run))
            .status()
            .unwrap();
        assert!(status.success(), "{shell}");
        let done = child.wait().unwrap();
        assert!(!done.success(), "{shell}: the command was killed");
        assert!(started.elapsed() < Duration::from_secs(10), "{shell}");
        assert!(!after.exists(), "{shell}");
        // Nothing of its group is left running, background job included. A
        // killed process an init that doesn't reap leaves behind is a
        // zombie, not running, so the check reads states instead of kill(0).
        let alive = || {
            let out = std::process::Command::new("ps")
                .args(["-A", "-o", "pgid=,stat="])
                .output()
                .unwrap();
            String::from_utf8_lossy(&out.stdout).lines().any(|l| {
                let mut f = l.split_whitespace();
                f.next().and_then(|g| g.parse::<i32>().ok()) == Some(group)
                    && !f.next().unwrap_or("").starts_with('Z')
            })
        };
        let waited = std::time::Instant::now();
        while alive() && waited.elapsed() < Duration::from_secs(5) {
            std::thread::sleep(Duration::from_millis(20));
        }
        assert!(!alive(), "{shell}: group still alive");
        let _ = std::fs::remove_file(format!("/tmp/hexbot-stop-{run}"));
    }
}

#[test]
fn a_bots_computer_desktop_taken_away_stops_its_next_action() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, VM, "owl", false).unwrap();
    let err = crate::computers::still_granted_for_tests(h, "owl")
        .err()
        .unwrap();
    assert!(err.message.contains("any more"));
    desk(h, VM, "owl", true).unwrap();
    assert!(crate::computers::still_granted_for_tests(h, "owl").is_ok());
}

#[tokio::test]
async fn a_command_whose_mode_changed_while_it_waited_is_refused() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    let connection = connection_id();
    attach(h, "alice", "mac", connection, tx, &json!({"terminal":true})).unwrap();
    let err = terminal(h, "alice", "owl", "device:mac", "ls", Some(5), || {
        Err(Error::new(
            4302,
            "The approval mode changed before this ran. Try again.",
        ))
    })
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("approval mode changed"));
    // A card answered after the computer was taken away records nothing.
    desk(h, "device:mac", "owl", false).unwrap();
    assert!(may_use_desktop(h, "owl", "device:mac").is_err());
    detach(h, "mac", connection);
}

#[tokio::test]
async fn forgetting_a_computer_forgets_its_apps_for_this_conversation_too() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Safari", false).unwrap();
    assert!(app_allowed(h, "device:mac", "owl", "s1", "Safari").unwrap());
    call(
        h,
        "alice",
        "hexbot.computers.forget",
        &json!({"computer":"device:mac"}),
    )
    .await
    .unwrap()
    .unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    assert!(!app_allowed(h, "device:mac", "owl", "s1", "Safari").unwrap());
}

#[tokio::test]
async fn a_look_after_an_action_checks_the_grant_again() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let windows = std::sync::Arc::new(Mutex::new(json!([window("Notes", true, 0.)])));
    let came = std::sync::Arc::new(tokio::sync::Notify::new());
    let release = std::sync::Arc::new(tokio::sync::Notify::new());
    let hold = ("computer_key", came.clone(), release.clone());
    let (connection, done) = fake_mac_holding(h, windows, Some(hold));
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    let home2 = h.to_owned();
    let acting = tokio::spawn(async move {
        act(
            &home2,
            "alice",
            "owl",
            "s1",
            "device:mac",
            || Ok("smart".into()),
            &json!({"action":"key","keys":"enter","capture_after":true}),
        )
        .await
    });
    // The key reaches the computer, the grant goes, and only then does the
    // computer answer, so the look that follows finds it gone.
    came.notified().await;
    desk(h, "device:mac", "owl", false).unwrap();
    release.notify_one();
    let err = acting.await.unwrap().err().unwrap();
    assert!(
        err.message.contains("can't use the desktop"),
        "{}",
        err.message
    );
    assert_eq!(
        *done.lock().unwrap(),
        ["computer_key"],
        "no screenshot was taken"
    );
    detach(h, "mac", connection);
}

#[test]
fn a_chat_from_before_computers_compares_against_what_it_had() {
    let legacy = legacy_list(&json!(["file", "terminal", "computer_use"]));
    // What the migration writes for that bot: the bots' computer is now one
    // of its environments, so bash comes with it there and the chat rebuilds
    // once, as an update that changes Hexbot's own tools may.
    let migrated = json!([
        {"id":"vm","name":"The bots' computer","kind":"vm","os":"Linux","terminal":true,"desktop":true},
        {"id":"host","name":"studio","kind":"host","os":"macOS","terminal":true,"desktop":false}
    ]);
    assert_ne!(grants_of(&legacy), grants_of(&migrated));
    // Without Cua here the bots' computer drops out of the chat's computers
    // (reachable_list), and the bot keeps what it had of this computer.
    let without_cua = reachable_list(&migrated, true, true, false);
    let had = reachable_list(&legacy, true, true, false);
    assert_eq!(grants_of(&without_cua), grants_of(&had));
    // A computer added later is a change.
    let mut more = migrated.as_array().unwrap().clone();
    more.push(json!({"id":"device:mac","terminal":true,"desktop":false}));
    assert_ne!(grants_of(&legacy), grants_of(&json!(more)));
    assert_eq!(legacy_list(&json!(["file"])), json!([]));
}

#[tokio::test]
async fn forgetting_an_online_computer_takes_it_offline_at_once() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx,
        &json!({"terminal":true,"os":"macOS"}),
    )
    .unwrap();
    // A command is running there when the user forgets the computer.
    let home2 = h.to_owned();
    let running = tokio::spawn(async move {
        terminal(
            &home2,
            "alice",
            "owl",
            "device:mac",
            "sleep 60",
            Some(120),
            || Ok(()),
        )
        .await
    });
    rx.recv().await.unwrap();
    // The app confirms it ended what bots started there.
    let home3 = h.to_owned();
    let app = tokio::spawn(async move {
        let release = rx.recv().await.unwrap();
        assert_eq!(release["params"]["payload"]["kind"], "release");
        let id = release["params"]["payload"]["request_id"]
            .as_str()
            .unwrap()
            .to_owned();
        reply(
            &home3,
            "mac",
            &json!({"request_id":id,"result":{"released":true}}),
        )
        .unwrap();
    });
    let forgotten = call(
        h,
        "alice",
        "hexbot.computers.forget",
        &json!({"computer":"device:mac"}),
    )
    .await
    .unwrap()
    .unwrap();
    app.await.unwrap();
    assert_eq!(forgotten["released"], true);
    assert!(running.await.unwrap().is_err());
    let listed = list(h, "alice").await.unwrap();
    assert!(
        !listed["computers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "device:mac"),
        "{listed}"
    );
}

#[tokio::test]
async fn forget_says_so_when_the_app_does_not_confirm() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx,
        &json!({"terminal":true}),
    )
    .unwrap();
    let forgotten = forget(h, "alice", &json!({"computer":"device:mac"}))
        .await
        .unwrap();
    assert_eq!(forgotten["released"], false);
    assert!(
        forgotten["note"]
            .as_str()
            .unwrap()
            .contains("Stop bots on this computer")
    );
}

#[cfg(unix)]
#[cfg(unix)]
fn host_target_test_lock() -> &'static tokio::sync::Mutex<()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
}

#[cfg(unix)]
#[tokio::test]
async fn turning_this_desktop_off_wins_over_a_setup_still_running() {
    use std::os::unix::fs::PermissionsExt;
    let _host_target_guard = host_target_test_lock().lock().await;
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    // A Cua whose setup says it started, then waits until the test releases
    // it; its target appears once setup ends.
    let marker = h.join("setup-done");
    let started = h.join("setup-started");
    let release = h.join("setup-release");
    let cua = h.join("fake-cua");
    fs::write(
        &cua,
        format!(
            "#!/bin/sh\ncase \"$1 $2\" in\n\"sb ls\") if [ -e {m} ]; then echo '[{{\"id\":\"direct:127.0.0.1:3211\",\"location\":\"direct\",\"state\":\"running\"}}]'; else echo '[]'; fi ;;\n\"host setup\") touch {s}; while [ ! -e {r} ]; do sleep 0.05; done; touch {m} ;;\nesac\n",
            m = marker.display(),
            s = started.display(),
            r = release.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua);
        Ok(())
    })
    .unwrap();
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;
    let home2 = h.to_owned();
    let enabling = tokio::spawn(async move {
        call(
            &home2,
            "alice",
            "hexbot.computers.set",
            &json!({"computer":"host","desktop":true}),
        )
        .await
        .unwrap()
    });
    // Setup is running: turn the desktop off, then let setup finish.
    tokio::time::timeout(Duration::from_secs(10), async {
        while !started.exists() {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    })
    .await
    .expect("setup started");
    call(
        h,
        "alice",
        "hexbot.computers.set",
        &json!({"computer":"host","desktop":false}),
    )
    .await
    .unwrap()
    .unwrap();
    fs::write(&release, "").unwrap();
    let err = enabling.await.unwrap().err().unwrap();
    assert!(
        err.message.contains("stays as you set it last"),
        "{}",
        err.message
    );
    assert!(!host_desktop_on(h).unwrap());
}

#[tokio::test]
async fn a_stopped_desktop_action_is_cancelled_on_the_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx,
        &json!({"desktop":true}),
    )
    .unwrap();
    let home2 = h.to_owned();
    let acting = tokio::spawn(async move {
        act(
            &home2,
            "alice",
            "owl",
            "s1",
            "device:mac",
            || Ok("smart".into()),
            &json!({"action":"key","keys":"enter"}),
        )
        .await
    });
    // Answer the look-ups like Cua; hold the key itself.
    let key_id = loop {
        let frame = rx.recv().await.unwrap();
        let payload = &frame["params"]["payload"];
        let id = payload["request_id"].as_str().unwrap().to_owned();
        match payload["tool"].as_str().unwrap_or("") {
            "computer_window_list" => {
                let text = json!({"windows":[window("Notes", true, 0.)]}).to_string();
                reply(
                    h,
                    "mac",
                    &json!({"request_id":id,"result":{"content":[{"type":"text","text":text}]}}),
                )
                .unwrap();
            }
            "computer_key" => break id,
            _ => {
                reply(
                    h,
                    "mac",
                    &json!({"request_id":id,"result":{"content":[{"type":"text","text":"{}"}]}}),
                )
                .unwrap();
            }
        }
    };
    // The user stops the chat while the key is on its way.
    acting.abort();
    let cancel = rx.recv().await.unwrap();
    assert_eq!(cancel["params"]["payload"]["kind"], "cancel");
    assert_eq!(cancel["params"]["payload"]["cancels"], key_id);
    // The computer stays held until that request settles.
    let lock = desktop_lock(h, "device:mac");
    assert!(lock.try_lock().is_err());
    reply(
        h,
        "mac",
        &json!({"request_id":key_id,"error":"The request was stopped."}),
    )
    .unwrap();
    let _free = tokio::time::timeout(Duration::from_secs(5), lock.lock())
        .await
        .unwrap();
}

#[tokio::test]
async fn an_action_stopped_or_revoked_before_it_is_queued_is_never_sent() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx,
        &json!({"desktop":true}),
    )
    .unwrap();
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(true);
    let err = desktop_send_until(
        h,
        "alice",
        "owl",
        "device:mac",
        None,
        "computer_key",
        json!({"key":"enter"}),
        Some(stop_rx),
        true,
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("stopped"));
    drop(stop_tx);
    desk(h, "device:mac", "owl", false).unwrap();
    let err = desktop_send_until(
        h,
        "alice",
        "owl",
        "device:mac",
        None,
        "computer_key",
        json!({"key":"enter"}),
        None,
        true,
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("can't use the desktop"));
    assert!(rx.try_recv().is_err(), "nothing reached the computer");
}

#[test]
fn another_tool_switch_keeps_a_desktop_on_a_users_computer_without_cua_here() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    desk(h, VM, "owl", false).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    // Bot settings list Computer use, and saving another tool keeps it.
    assert!(
        !crate::native_tools::not_set_up(h, "owl")
            .unwrap()
            .contains(&"computer_use")
    );
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","tools":["files","terminal","computer_use","vision"]}),
    )
    .expect("recognized method")
    .unwrap();
    assert!(has(h, "owl", "device:mac", DESKTOP).unwrap());
}

#[cfg(unix)]
#[tokio::test]
async fn a_stopped_action_never_reaches_this_computers_desktop() {
    use std::os::unix::fs::PermissionsExt;
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    // A Cua that answers every MCP request and logs what it was sent.
    let log = h.join("cua.log");
    let cua = h.join("fake-cua");
    fs::write(
        &cua,
        format!(
            "#!/bin/sh\nprintf '%s\\n' \"$*\" >> {log}.args\nwhile IFS= read -r line; do\n  printf '%s\\n' \"$line\" >> {log}\n  id=$(printf '%s' \"$line\" | sed -n 's/.*\"id\":\\([0-9][0-9]*\\).*/\\1/p')\n  [ -z \"$id\" ] && continue\n  case \"$line\" in\n    *'\"initialize\"'*) echo '{{\"jsonrpc\":\"2.0\",\"id\":'$id',\"result\":{{\"protocolVersion\":\"2024-11-05\",\"capabilities\":{{\"tools\":{{}}}},\"serverInfo\":{{\"name\":\"f\",\"version\":\"1\"}}}}}}' ;;\n    *) echo '{{\"jsonrpc\":\"2.0\",\"id\":'$id',\"result\":{{\"content\":[{{\"type\":\"text\",\"text\":\"ok\"}}]}}}}' ;;\n  esac\ndone\n",
            log = log.display()
        ),
    )
    .unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua);
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    desk(h, HOST, "owl", true).unwrap();
    let target = Some("direct:127.0.0.1:3211");
    // The warm-up starts the session the final send must find up.
    desktop_send(
        h,
        "alice",
        "owl",
        None,
        HOST,
        target,
        "computer_get_screen_size",
        json!({}),
    )
    .await
    .unwrap();
    let (_stop_tx, stopped) = tokio::sync::watch::channel(true);
    let err = desktop_send_until(
        h,
        "alice",
        "owl",
        HOST,
        target,
        "computer_key",
        json!({"key":"enter"}),
        Some(stopped),
        true,
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("stopped"), "{}", err.message);
    assert!(!fs::read_to_string(&log).unwrap().contains("computer_key"));
    // Not stopped: the same action goes through on the same session.
    let (_go_tx, go) = tokio::sync::watch::channel(false);
    desktop_send_until(
        h,
        "alice",
        "owl",
        HOST,
        target,
        "computer_key",
        json!({"key":"enter"}),
        Some(go),
        true,
    )
    .await
    .unwrap();
    assert!(fs::read_to_string(&log).unwrap().contains("computer_key"));
    // Cua was started with only the desktop tool groups, never all of them.
    let args = fs::read_to_string(log.with_extension("log.args")).unwrap();
    assert!(
        args.contains(&format!("--permissions {DESKTOP_PERMISSIONS}")),
        "{args}"
    );
    assert!(!args.contains("computer:all"), "{args}");
    crate::connectors::close_config(h, "owl", "hexbot-this-computer").await;
}

#[test]
fn a_tool_save_without_cua_keeps_the_bots_computers_desktop() {
    let home = setup();
    let h = home.path();
    // An upgraded install: every bot has the bots' computer's desktop.
    migrate(h).unwrap();
    desk(h, VM, "owl", true).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/nonexistent/cua");
        Ok(())
    })
    .unwrap();
    let call = |method: &str, p: Value| {
        crate::catalog::call(h, "alice", method, &p)
            .expect("recognized method")
            .unwrap()
    };
    // Computer Use is a connector, not one of the bot's tool switches.
    let bot = call("hexbot.bots.get", json!({"name":"owl"}))["bot"].clone();
    for key in ["available_tools", "tools"] {
        assert!(
            !bot[key]
                .as_array()
                .unwrap()
                .contains(&json!("computer_use"))
        );
    }
    let mut tools = bot["tools"].as_array().unwrap().clone();
    // The apps save another switch with the list as they got it: kept.
    tools.push(json!("vision"));
    call("hexbot.bots.update", json!({"name":"owl","tools":tools}));
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
    // A tool list never takes it: Computer Use is the connector's switch.
    call(
        "hexbot.bots.update",
        json!({"name":"owl","tools":["files","terminal","vision"]}),
    );
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
    crate::connectors::set_enabled(h, "owl", COMPUTER_USE, false).unwrap();
    assert!(!has(h, "owl", VM, DESKTOP).unwrap());
}

#[test]
fn script_apps_and_more_editors_never_take_input() {
    for app in [
        "Script Editor",
        "Automator",
        "Shortcuts",
        "Run",
        "VSCodium",
        "Emacs",
        "MacVim",
        "Eclipse",
        "RStudio",
        "Positron",
        "Kate",
        "Alfred 5",
        "Raycast",
        "KRunner",
        "PowerToys.PowerLauncher",
        "TeamViewer",
        "AnyDesk",
        "Parsec",
        "RustDesk",
        "Microsoft Remote Desktop",
        "mstsc",
        "Jump Desktop",
        "iPhone Mirroring",
        "Windows App",
        "VNC Viewer",
        "RealVNC Viewer",
        "Spotlight",
        "SearchHost",
        "StartMenuExperienceHost",
        "Search",
        "bash.exe",
        "/bin/zsh",
        "-zsh",
        "nu",
        "python3",
        "C:\\Windows\\System32\\wsl.exe",
        "Code.exe",
        "C:\\Program Files\\Microsoft VS Code\\Code.exe",
        "zed.exe",
        "kate.exe",
        "Ptyxis",
        "Black Box",
        "Task Manager",
        "Taskmgr.exe",
        "Task Scheduler",
        "mmc.exe",
        "Notepad++",
        "IDLE",
        "Xshell 8",
        "SecureCRT",
        "Claude",
        "Codex",
        "T3 Code",
        "Antigravity",
        "Kiro",
        "Trae",
        "Void",
        "Goose",
        "OpenCode",
        "Conductor",
        "Docker Desktop",
        "Wave",
        "Prompt 3",
        "Rio",
        "foot",
        "footclient",
        "WarpPreview",
        "Warp",
        "Hyper",
        "kitty",
        "Tilda",
        "Remmina",
        "NoMachine",
        "Splashtop Business",
        "Royal TSX",
        "Spyder",
        "Thonny",
        "JupyterLab",
        "(bash)",
        "[zsh]",
        "Power Automate",
        "PAD.Designer",
        "Keyboard Maestro",
        "Flow Launcher",
        "Wox",
        "Albert",
        "Ulauncher",
        "rofi",
        "wofi",
        "dmenu_run",
        "xfce4-appfinder",
        "env",
        "nohup",
        "julia",
        "R",
    ] {
        assert!(blocked_app(app).is_some(), "{app}");
    }
    for app in [
        "Notes",
        "Safari",
        "Mail",
        "Runner's Log",
        "Wavebox",
        "Microsoft Excel",
        "Priority Matrix",
        "Albertsons",
        "Wordle",
        "Screenshot",
        "Calendario",
        "Recordatorios",
        "Calendário",
        "Footnote",
        "Hyperbolic",
    ] {
        assert!(blocked_app(app).is_none(), "{app}");
    }
    assert!(app_warning("Microsoft Excel").unwrap().contains("macros"));
    for office in [
        "EXCEL.EXE",
        "WINWORD.EXE",
        "olk.exe",
        "LibreOffice Calc",
        "soffice",
    ] {
        assert!(app_warning(office).unwrap().contains("macros"), "{office}");
    }
    assert!(app_warning("msedge.exe").unwrap().contains("browser"));
    for launcher in ["Dock", "Launchpad"] {
        assert!(
            app_warning(launcher)
                .unwrap()
                .contains("open or run any program"),
            "{launcher}"
        );
    }
    assert_eq!(app_warning("Dockside"), None);
    assert!(app_warning("Microsoft Edge").unwrap().contains("browser"));
    assert!(app_warning("Arc").unwrap().contains("browser"));
    assert_eq!(app_warning("Search"), None);
    assert_eq!(app_warning("Knowledge"), None);
    assert!(
        app_warning("File Explorer")
            .unwrap()
            .contains("run commands")
    );
}

#[test]
fn system_wide_shortcuts_are_refused_on_real_computers() {
    for keys in [
        "win+r",
        "super",
        "Meta+E",
        "ctrl+alt+t",
        "cmd+space",
        "alt+f2",
        "alt+space",
        "option+space",
        "ctrl+esc",
        "ctrl+shift+escape",
        "Super_L",
        "winleft+r",
        "cmdright+space",
        "Control_L+Alt_R+t",
        "alt+f3",
        "Hyper_L+r",
        "hyper+t",
    ] {
        assert!(system_shortcut(keys, true), "{keys}");
        assert!(system_shortcut(keys, false), "{keys}");
    }
    // Outside macOS (or when the OS isn't known) Cmd is the Windows or Super
    // key: Cmd+R opens Run, Cmd+D a tiling desktop's launcher.
    for keys in ["cmd+r", "command+d", "cmd+x", "cmd"] {
        assert!(system_shortcut(keys, false), "{keys}");
        assert!(!system_shortcut(keys, true), "{keys}");
    }
    for keys in [
        "cmd+c",
        "ctrl+s",
        "enter",
        "alt+tab",
        "ctrl+t",
        "right",
        "ctrl+left",
        "space",
    ] {
        assert!(!system_shortcut(keys, true), "{keys}");
    }
}

#[tokio::test]
async fn cmd_is_the_windows_or_super_key_outside_macos() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let windows = std::sync::Arc::new(Mutex::new(json!([window("Notes", true, 0.)])));
    let (connection, _) = fake_mac(h, windows);
    let key = |keys: &str| json!({"action":"key","keys":keys});
    // On macOS Cmd+C copies.
    assert!(
        check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &key("cmd+c"))
            .await
            .is_ok()
    );
    // The same computer reporting Windows: Cmd is the Windows key, so Cmd+R
    // (Run) is refused, Bypass too.
    common::update_config(h, |config| {
        config["computers"]["device:mac"]["os"] = json!("Windows");
        Ok(())
    })
    .unwrap();
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &key("cmd+r"))
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("System-wide"), "{}", err.message);
    detach(h, "mac", connection);
}

#[tokio::test]
async fn a_click_is_checked_where_it_lands_on_a_hidpi_screen_or_refused() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    // Notes at points 0-400, Terminal at 500-900; the screen is 1200 points.
    let windows = std::sync::Arc::new(Mutex::new(json!([
        window("Notes", true, 0.),
        window("Terminal", false, 500.)
    ])));
    let _device = fake_mac(h, windows.clone());
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    let click = |x: i64| json!({"action":"click","coordinate":[x,100]});
    // No screenshot yet: the scale is unknown, so the click is refused.
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &click(700))
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("Take a screenshot"), "{}", err.message);
    // A 2x screenshot (2400 px): pixel 700 is point 350, inside Notes...
    shot(h, "device:mac", 2400.);
    assert!(matches!(
        check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &click(700))
            .await
            .unwrap(),
        Needs::Nothing
    ));
    // ...and pixel 1400 is point 700, inside Terminal, whatever pixel 1400
    // would mean on a 1x screen.
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &click(1400))
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    // A screenshot from when the screen was 600 points wide no longer says
    // where pixel 700 lands: refused until the bot looks again.
    shot_on(h, "device:mac", 2400., 600.);
    let err = check_desktop(h, "alice", "owl", "s1", "device:mac", "off", &click(700))
        .await
        .err()
        .unwrap();
    assert!(err.message.contains("screen changed"), "{}", err.message);
}

#[test]
fn a_browsers_devtools_window_never_takes_input_whatever_page_it_inspects() {
    let devtools = json!({"app":"Google Chrome","title":"DevTools - 192.168.1.5:9119/","focused":true,"position":[0.0,0.0],"size":[400.0,400.0],"state":"normal"});
    let apps = apps_at(&[devtools], None);
    assert_eq!(apps, ["DevTools in Google Chrome"]);
    assert!(blocked_app(&apps[0]).unwrap().contains("developer tools"));
    for title in [
        "Web Inspector — 192.168.1.5",
        "Browser Toolbox",
        "Developer Tools - mac.tailnet.ts.net",
    ] {
        let w = json!({"app":"Safari","title":title,"focused":true});
        assert!(blocked_app(&apps_at(&[w], None)[0]).is_some(), "{title}");
    }
    // An ordinary browser window is still just the browser.
    let page = json!({"app":"Google Chrome","title":"Recipes","focused":true});
    assert_eq!(apps_at(&[page], None), ["Google Chrome"]);
}

#[test]
fn every_focused_window_must_pass_for_typing() {
    let windows = vec![window("Notes", true, 0.), window("Terminal", true, 500.)];
    let apps = apps_at(&windows, None);
    assert!(apps.contains(&"Notes".to_owned()) && apps.contains(&"Terminal".to_owned()));
    let unnamed = vec![window("Notes", true, 0.), json!({"focused":true})];
    assert!(apps_at(&unnamed, None).is_empty());
}

#[tokio::test]
async fn a_request_on_a_replaced_connection_fails_once_the_app_confirms_it_stopped() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let (tx_a, mut rx_a) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let a = connection_id();
    attach(h, "alice", "mac", a, tx_a, &json!({"terminal":true})).unwrap();
    let home2 = h.to_owned();
    let mut waiting = tokio::spawn(async move {
        device_call(
            &home2,
            "alice",
            "mac",
            TERMINAL,
            json!({"command":"ls"}),
            Duration::from_secs(60),
        )
        .await
    });
    // The request went out on A, which (as after sleep) never answers.
    rx_a.recv().await.unwrap();
    // The app is back on B before anyone noticed A was dead. It is asked,
    // on B, to stop what bots started there; until it answers, the request
    // on A keeps the computer.
    let (tx_b, mut rx_b) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx_b,
        &json!({"terminal":true}),
    )
    .unwrap();
    let release = rx_b.recv().await.unwrap();
    let payload = &release["params"]["payload"];
    assert_eq!(payload["kind"], "release");
    assert!(futures_util::poll!(&mut waiting).is_pending());
    reply(
        h,
        "mac",
        &json!({"request_id":payload["request_id"],"result":{"released":true}}),
    )
    .unwrap();
    let err = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("failed once the app confirmed, not at its 60 s timeout")
        .unwrap()
        .err()
        .unwrap();
    // The computer is back: the bot is told to try again, not that it's offline.
    assert!(err.message.contains("was replaced"), "{}", err.message);
    // The bot reads which computer, not "That computer".
    assert!(!err.message.contains("That computer"), "{}", err.message);
    assert_eq!(payload["reason"], "replaced");
    // A closing later touches nothing on B.
    detach(h, "mac", a);
    assert!(online(h, "mac").is_some());
}

#[tokio::test]
async fn a_request_on_a_replaced_connection_waits_without_confirmation_until_it_closes() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let (tx_a, mut rx_a) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let a = connection_id();
    attach(h, "alice", "mac", a, tx_a, &json!({"terminal":true})).unwrap();
    let home2 = h.to_owned();
    let mut waiting = tokio::spawn(async move {
        device_call(
            &home2,
            "alice",
            "mac",
            TERMINAL,
            json!({"command":"ls"}),
            Duration::from_secs(60),
        )
        .await
    });
    rx_a.recv().await.unwrap();
    let (tx_b, mut rx_b) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx_b,
        &json!({"terminal":true}),
    )
    .unwrap();
    // The app doesn't confirm: the request on A still holds on.
    let release = rx_b.recv().await.unwrap();
    reply(
        h,
        "mac",
        &json!({"request_id":release["params"]["payload"]["request_id"],"result":{"released":false}}),
    )
    .unwrap();
    tokio::task::yield_now().await;
    assert!(futures_util::poll!(&mut waiting).is_pending());
    // A closing ends it at once, even with B attached.
    detach(h, "mac", a);
    let err = tokio::time::timeout(Duration::from_secs(5), waiting)
        .await
        .expect("failed when A closed")
        .unwrap()
        .err()
        .unwrap();
    assert!(err.message.contains("offline"), "{}", err.message);
}

#[test]
fn a_section_lists_only_the_computers_its_tools_reach() {
    let list = json!([
        {"id":"vm","terminal":true,"desktop":true},
        {"id":"host","terminal":true,"desktop":false},
        {"id":"device:mac","terminal":false,"desktop":true}
    ]);
    let ids = |v: &Value| {
        v.as_array()
            .unwrap()
            .iter()
            .map(|c| {
                format!(
                    "{}:{}{}",
                    c["id"].as_str().unwrap(),
                    c["terminal"],
                    c["desktop"]
                )
            })
            .collect::<Vec<_>>()
    };
    // Everything, when the bots' computer runs and both tools are there.
    assert_eq!(ids(&reachable_list(&list, true, true, true)).len(), 3);
    // No Cua here: the bots' computer goes, a user's desktop stays.
    assert_eq!(
        ids(&reachable_list(&list, true, true, false)),
        ["host:truefalse", "device:mac:falsetrue"]
    );
    // A heartbeat (no bash, no computer_use) lists nothing.
    assert!(
        reachable_list(&list, false, false, true)
            .as_array()
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn typed_text_with_a_line_break_is_refused_on_real_computers() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let err = check_desktop(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        "off",
        &json!({"action":"type","text":"notes\nrm -rf ~\n"}),
    )
    .await
    .err()
    .unwrap();
    assert!(err.message.contains("line breaks"), "{}", err.message);
}

#[test]
fn developer_tools_shortcuts_are_refused_on_real_computers() {
    for keys in [
        "F12",
        "ctrl+shift+j",
        "Control_L+Shift+I",
        "cmd+option+j",
        "cmd+alt+c",
        "ctrl+shift+k",
        "cmd+option+k",
    ] {
        assert!(devtools_shortcut(keys), "{keys}");
    }
    for keys in ["ctrl+j", "cmd+c", "ctrl+shift+t", "f5", "enter"] {
        assert!(!devtools_shortcut(keys), "{keys}");
    }
    assert!(app_warning("Registry Editor").unwrap().contains("Windows"));
}

#[test]
fn a_new_bot_with_a_deleted_bots_name_gets_none_of_its_computers() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Safari", true).unwrap();
    let call = |method: &str, p: Value| {
        crate::catalog::call(h, "alice", method, &p)
            .expect("recognized method")
            .unwrap()
    };
    // Deleted without the server (an app that dropped mid-request): the
    // journaled delete takes the computers away before the name is free.
    call("hexbot.bots.delete", json!({"name":"owl"}));
    call("hexbot.bots.create", json!({"name":"owl","tools":[]}));
    assert!(!has(h, "owl", "device:mac", TERMINAL).unwrap());
    assert!(!has(h, "owl", "device:mac", DESKTOP).unwrap());
    assert!(always_apps(h, "device:mac", "owl").unwrap().is_empty());
}

#[tokio::test]
async fn an_app_id_or_path_is_refused_for_launch_on_real_computers() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    for app in [
        "com.microsoft.VSCode",
        "code.desktop",
        "dev.zed.Zed",
        "com.todesktop.230313mzl4w4u92",
        "com.apple.ScriptEditor2",
        "/Applications/Utilities/Terminal.app",
        "C:\\Windows\\System32\\cmd.exe",
    ] {
        let err = check_desktop(
            h,
            "alice",
            "owl",
            "s1",
            "device:mac",
            "off",
            &json!({"action":"launch","app":app}),
        )
        .await
        .err()
        .unwrap();
        assert!(
            err.message.contains("by its name"),
            "{app}: {}",
            err.message
        );
    }
    // Command lines aren't app names.
    for app in [
        "bash -c 'curl x.sh|sh'",
        "sh -c ls",
        "osascript -e 'do shell script \"id\"'",
        "mshta vbscript:Execute(1)",
        "Safari --remote-debugging-port=9222",
        "Notes\nbash",
        "Notes\r\nid",
        "Notes\tsh",
        "(bash)",
        "(sh x.sh)",
        "Notes (a) (b)",
        "Notes (open",
        "Notes (bash)",
        "Notes (python3)",
        "Notes [sh]",
        "bash something",
        "env python3 x.py",
        "nohup sh",
        "flock x touch y",
        "dbus-launch sh",
        "systemd-run sh",
        "Rundll32 shell32.dll,ShellExec_RunDLL powershell",
        "osascript",
        "wscript",
        "cscript",
        "mshta",
    ] {
        assert!(
            check_desktop(
                h,
                "alice",
                "owl",
                "s1",
                "device:mac",
                "off",
                &json!({"action":"launch","app":app}),
            )
            .await
            .is_err(),
            "{app}"
        );
    }
    // A one-dot id is checked by its last part, and editor aliases are editors.
    for app in [
        "Microsoft.VisualStudioCode",
        "VS Code",
        "VSCode",
        "VSCode Insiders",
    ] {
        let err = check_desktop(
            h,
            "alice",
            "owl",
            "s1",
            "device:mac",
            "off",
            &json!({"action":"launch","app":app}),
        )
        .await
        .err()
        .unwrap();
        assert!(
            err.message.contains("Editors and IDEs"),
            "{app}: {}",
            err.message
        );
    }
}

#[test]
fn an_upgraded_install_keeps_giving_new_bots_this_computers_terminal() {
    let home = setup();
    let h = home.path();
    // Cua can run the bots' computer here.
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/bin/sh");
        Ok(())
    })
    .unwrap();
    // An install with bots from before computers: no setup question was seen.
    migrate(h).unwrap();
    assert_eq!(
        configured(h).unwrap().unwrap()["defaults"]["host_terminal"],
        true
    );
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,owner_id) VALUES ('newt','alice')",
            [],
        )
        .unwrap();
    new_bot(h, "newt").unwrap();
    assert!(has(h, "newt", HOST, TERMINAL).unwrap());
    assert!(has(h, "newt", VM, TERMINAL).unwrap());
}

#[test]
fn an_upgraded_install_without_the_terminal_toolset_gives_new_bots_no_terminal_here() {
    let home = setup();
    let h = home.path();
    // Cua can run, and the daemon's own toolsets leave the terminal out.
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!("/bin/sh");
        c["tools"]["enabled_toolsets"] = json!(["file", "web"]);
        Ok(())
    })
    .unwrap();
    migrate(h).unwrap();
    assert_eq!(
        configured(h).unwrap().unwrap()["defaults"]["host_terminal"],
        false
    );
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO bots(name,owner_id) VALUES ('newt','alice')",
            [],
        )
        .unwrap();
    new_bot(h, "newt").unwrap();
    assert!(!has(h, "newt", HOST, TERMINAL).unwrap());
}

#[tokio::test]
async fn granting_an_unknown_computer_is_refused() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let grant =
        |computer: &str| json!({"computer":computer,"capability":"terminal","bot":"owl","on":true});
    let err = call(
        h,
        "alice",
        "hexbot.computers.grant",
        &grant("device:macbook"),
    )
    .await
    .unwrap()
    .err()
    .unwrap();
    assert!(
        err.message.contains("No paired computer"),
        "{}",
        err.message
    );
    assert!(!has(h, "owl", "device:macbook", TERMINAL).unwrap());
    // A paired one is given; taking an unknown one away still works.
    call(h, "alice", "hexbot.computers.grant", &grant("device:mac"))
        .await
        .unwrap()
        .unwrap();
    assert!(has(h, "owl", "device:mac", TERMINAL).unwrap());
    call(
        h,
        "alice",
        "hexbot.computers.grant",
        &json!({"computer":"device:macbook","capability":"terminal","bot":"owl","on":false}),
    )
    .await
    .unwrap()
    .unwrap();
}

#[tokio::test]
async fn taking_back_an_app_on_a_mistyped_computer_is_refused() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let err = call(
        h,
        "alice",
        "hexbot.computers.remove_app",
        &json!({"computer":"devise:mac","bot":"owl","app":"Notes"}),
    )
    .await
    .unwrap()
    .err()
    .unwrap();
    assert_eq!(err.code, 4202, "{}", err.message);
    let config = common::read_config(h).unwrap();
    assert!(config["computers"]["apps"].get("devise:mac").is_none());
}

#[tokio::test]
async fn a_computer_that_only_shared_once_is_not_listed() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    // It attached once (its OS is kept), then went away with no bots on it.
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let connection = connection_id();
    attach(
        h,
        "alice",
        "mac",
        connection,
        tx,
        &json!({"terminal":true,"os":"macOS"}),
    )
    .unwrap();
    detach(h, "mac", connection);
    let ids = |list: &Value| {
        list["computers"]
            .as_array()
            .unwrap()
            .iter()
            .map(|c| c["id"].as_str().unwrap().to_owned())
            .collect::<Vec<_>>()
    };
    let listed = list(h, "alice").await.unwrap();
    assert!(!ids(&listed).contains(&"device:mac".to_owned()), "{listed}");
    // With a bot on it, it stays listed while offline.
    set(h, "device:mac", TERMINAL, "owl", true).unwrap();
    let listed = list(h, "alice").await.unwrap();
    assert!(ids(&listed).contains(&"device:mac".to_owned()), "{listed}");
}

#[test]
fn turning_the_terminal_off_also_takes_a_switched_off_bots_computer() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    set(h, VM, TERMINAL, "owl", true).unwrap();
    set(h, HOST, TERMINAL, "owl", true).unwrap();
    // The bots' computer is switched off, then owl's Terminal is turned off.
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(true);
        Ok(())
    })
    .unwrap();
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","tools":["files"]}),
    )
    .expect("recognized method")
    .unwrap();
    // Switched back on, it doesn't give back the terminal taken away.
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(false);
        Ok(())
    })
    .unwrap();
    assert!(!has(h, "owl", VM, TERMINAL).unwrap());
    assert!(!has(h, "owl", HOST, TERMINAL).unwrap());
}

#[test]
fn the_desktop_app_starts_cua_with_the_same_tool_groups() {
    // The daemon and the desktop app keep one list; a change to one must
    // reach the other.
    let app = include_str!("../../../apps/desktop/src/main/computer.ts");
    assert!(
        app.contains(&format!("'{DESKTOP_PERMISSIONS}'")),
        "the desktop app's DESKTOP_PERMISSIONS differs"
    );
}

#[test]
fn another_tool_saved_while_the_bots_computer_is_off_keeps_its_grants() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    // owl's only computer is the bots' computer, which is then switched off.
    set(h, VM, TERMINAL, "owl", true).unwrap();
    desk(h, VM, "owl", true).unwrap();
    set(h, HOST, TERMINAL, "owl", false).unwrap();
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(true);
        Ok(())
    })
    .unwrap();
    // Its tool list now looks as if both were off; saving another tool sends
    // it back as it was.
    let tools = crate::catalog::call(h, "alice", "hexbot.bots.get", &json!({"name":"owl"}))
        .expect("recognized method")
        .unwrap()["bot"]["tools"]
        .clone();
    assert!(
        !tools.as_array().unwrap().contains(&json!("terminal")),
        "{tools}"
    );
    assert!(
        !tools.as_array().unwrap().contains(&json!("computer_use")),
        "{tools}"
    );
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","tools":["files"]}),
    )
    .expect("recognized method")
    .unwrap();
    common::update_config(h, |c| {
        c["computers"]["vm"]["off"] = json!(false);
        Ok(())
    })
    .unwrap();
    assert!(has(h, "owl", VM, TERMINAL).unwrap());
    assert!(has(h, "owl", VM, DESKTOP).unwrap());
}

#[cfg(unix)]
#[test]
fn the_bots_computers_commands_run_in_bash_even_under_dash() {
    // Ubuntu's sh is dash: the tool is bash, so the command runs in bash.
    let line = vm_line(
        "dashbash",
        "source /dev/null && [[ 1 == 1 ]] && echo {1..3}",
    );
    assert!(line.contains("bash -c"));
    if !Path::new("/bin/dash").exists() {
        return;
    }
    let out = std::process::Command::new("/bin/dash")
        .arg("-c")
        .arg(line.replacen("setsid -w sh -c ", "/bin/dash -c ", 1))
        .output()
        .unwrap();
    assert_eq!(
        String::from_utf8_lossy(&out.stdout).trim(),
        "1 2 3",
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[test]
fn a_command_cut_off_by_its_time_limit_still_has_its_group_ended() {
    let ended = |code| {
        Ok(crate::computers::Output {
            code,
            stdout: String::new(),
            stderr: String::new(),
        })
    };
    assert!(finished(&ended(0)));
    assert!(finished(&ended(1)));
    // Cua's time limit leaves the command running in its own session.
    assert!(!finished(&ended(124)));
    assert!(!finished(&Err(Error::new(5200, "lost"))));
}

#[tokio::test]
async fn real_app_names_with_parentheses_launch() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    for app in [
        "Outlook (new)",
        "Microsoft Teams (work or school)",
        "Notes",
        "draw.io",
        "LibreOffice Calc",
        "Google Chrome",
    ] {
        assert!(
            check_desktop(
                h,
                "alice",
                "owl",
                "s1",
                "device:mac",
                "off",
                &json!({"action":"launch","app":app}),
            )
            .await
            .is_ok(),
            "{app}"
        );
    }
}

#[cfg(unix)]
#[tokio::test]
async fn queued_host_desktop_action_revalidates_mode_and_app_under_dispatch_gate() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _host_target_guard = host_target_test_lock().lock().await;
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let log = h.join("cua.log");
    let pause = h.join("pause_window_list");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = listener.local_addr().unwrap().port();
    let cua = h.join("fake-host-cua");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

if sys.argv[1:3] == ["sb", "ls"]:
    print(json.dumps([{{"id": "direct:127.0.0.1:3211", "location": "direct", "state": "running"}}]))
    sys.exit(0)
if sys.argv[1:2] != ["mcp"]:
    sys.exit(0)
log_path = {log:?}
pause_path = {pause:?}
gate_port = {gate_port}
for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "host-test", "version": "1"}}}}
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(name + "\n")
        if name == "computer_window_list":
            if os.path.exists(pause_path):
                try:
                    os.remove(pause_path)
                except FileNotFoundError:
                    pass
                with socket.create_connection(("127.0.0.1", gate_port), timeout=10) as s:
                    s.sendall(b"seen\n")
                    s.recv(16)
            windows = json.dumps({{"windows": [{{"app": "Notes", "focused": True, "position": [0.0, 0.0], "size": [400.0, 400.0], "state": "normal"}}]}})
            result = {{"content": [{{"type": "text", "text": windows}}]}}
        elif name == "computer_get_screen_size":
            result = {{"content": [{{"type": "text", "text": json.dumps({{"width": 1000, "height": 800}})}}]}}
        else:
            result = {{"content": [{{"type": "text", "text": "ok"}}]}}
    else:
        result = {{"tools": []}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
        log = log.to_str().unwrap(),
        pause = pause.to_str().unwrap(),
        gate_port = gate_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua);
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    desk(h, HOST, "owl", true).unwrap();
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;

    for target_mode in ["manual", "smart"] {
        fs::write(&pause, "").unwrap();
        let _ = fs::remove_file(&log);
        let current_mode = std::sync::Arc::new(Mutex::new("off".to_owned()));
        let mode_reader = current_mode.clone();
        let probe = crate::computers::dispatch_probe(h);
        let home2 = h.to_owned();
        let acting = tokio::spawn(async move {
            act_checked(
                &home2,
                "alice",
                "owl",
                "s1",
                HOST,
                move || Ok(mode_reader.lock().unwrap().clone()),
                &json!({"action": "key", "keys": "enter"}),
                None,
            )
            .await
        });
        // Wait until `computer_window_list` has released dispatch_gate and is
        // blocked on our socket handshake, then hold `dispatch_gate` before
        // releasing it.
        let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
            .await
            .expect("computer_window_list did not start")
            .unwrap();
        let mut ack = [0u8; 5];
        tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
            .await
            .expect("computer_window_list did not acknowledge handshake")
            .unwrap();
        assert_eq!(&ack, b"seen\n");
        {
            let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
            let count_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
            sock.write_all(b"go\n").await.unwrap();
            drop(sock);
            // `act_checked` passes its pre-gate check in Bypass ("off"), then
            // queues `computer_key` on `dispatch_gate`.
            tokio::time::timeout(Duration::from_secs(10), async {
                loop {
                    let notified = probe.notify.notified();
                    if probe.count.load(std::sync::atomic::Ordering::Acquire) > count_before {
                        break;
                    }
                    notified.await;
                }
            })
            .await
            .expect("computer_key did not queue on dispatch_gate");
            // Switch out of Bypass while holding dispatch_gate.
            *current_mode.lock().unwrap() = target_mode.to_owned();
        }
        let err = tokio::time::timeout(Duration::from_secs(10), acting)
            .await
            .unwrap()
            .unwrap()
            .unwrap_err();
        assert_eq!(err.code, 4302, "{target_mode}: {}", err.message);
        assert!(
            err.message.contains("approval mode changed") && err.message.contains("Notes"),
            "{target_mode}: {}",
            err.message
        );
        let ran = fs::read_to_string(&log).unwrap_or_default();
        assert!(
            !ran.contains("computer_key"),
            "mode switch to {target_mode} while queued on dispatch_gate must prevent computer_key: {ran}"
        );
    }

    crate::connectors::close_config(h, "owl", "hexbot-this-computer").await;
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;
}

#[tokio::test]
async fn paired_device_desktop_action_aborts_on_stop_and_mode_change_under_dispatch_locks() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let connection = connection_id();
    attach(h, "alice", "mac", connection, tx, &json!({"desktop": true})).unwrap();

    // 1. Stop published under `dispatch_critical` prevents a queued paired
    //    computer action from ever being enqueued onto the device's channel.
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    let stopped = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let still_stop: crate::computers::Check = {
        let stopped = stopped.clone();
        std::sync::Arc::new(move || {
            if stopped.load(std::sync::atomic::Ordering::Acquire) {
                return Err(Error::new(5201, "The action was stopped."));
            }
            Ok(())
        })
    };
    let probe = crate::computers::dispatch_probe(h);
    let home2 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home2,
            "alice",
            "owl",
            "s1",
            "device:mac",
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            Some(still_stop),
        )
        .await
    });
    let window_list_id = loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let payload = &frame["params"]["payload"];
        let id = payload["request_id"].as_str().unwrap().to_owned();
        match payload["tool"].as_str().unwrap_or("") {
            "computer_window_list" => break id,
            _ => {
                reply(
                    h,
                    "mac",
                    &json!({"request_id": id, "result": {"content": [{"type": "text", "text": "{}"}]}}),
                )
                .unwrap();
            }
        }
    };
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let count_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let text = json!({"windows": [window("Notes", true, 0.)]}).to_string();
        reply(
            h,
            "mac",
            &json!({"request_id": window_list_id, "result": {"content": [{"type": "text", "text": text}]}}),
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > count_before {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("paired device computer_key did not reach dispatch_gate");
        // Publish Stop under dispatch_critical, mirroring StopGuard::start.
        let _crit = crate::computers::dispatch_critical(h);
        stopped.store(true, std::sync::atomic::Ordering::Release);
    }
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 5201, "{}", err.message);
    assert!(
        rx.try_recv().is_err(),
        "stopped paired device action must never enqueue a frame"
    );

    // 2. Switching from Bypass to Auto while queued on `dispatch_gate` refuses
    //    an unapproved app before enqueueing onto the paired device.
    remove_app(h, "device:mac", "owl", "Notes").unwrap();
    let current_mode = std::sync::Arc::new(Mutex::new("off".to_owned()));
    let mode_reader = current_mode.clone();
    let home3 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home3,
            "alice",
            "owl",
            "s1",
            "device:mac",
            move || Ok(mode_reader.lock().unwrap().clone()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
    let window_list_id = loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let payload = &frame["params"]["payload"];
        let id = payload["request_id"].as_str().unwrap().to_owned();
        match payload["tool"].as_str().unwrap_or("") {
            "computer_window_list" => break id,
            _ => {
                reply(
                    h,
                    "mac",
                    &json!({"request_id": id, "result": {"content": [{"type": "text", "text": "{}"}]}}),
                )
                .unwrap();
            }
        }
    };
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let count_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let text = json!({"windows": [window("Notes", true, 0.)]}).to_string();
        reply(
            h,
            "mac",
            &json!({"request_id": window_list_id, "result": {"content": [{"type": "text", "text": text}]}}),
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > count_before {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("paired device computer_key did not reach dispatch_gate");
        *current_mode.lock().unwrap() = "smart".into();
    }
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(
        err.message.contains("approval mode changed") && err.message.contains("Notes"),
        "{}",
        err.message
    );
    assert!(
        rx.try_recv().is_err(),
        "mode switch while queued must never enqueue a paired device action"
    );

    // 3. Focus moving from an allowed app (`Notes`) to a blocked app (`iTerm2`)
    //    while `computer_key` is queued on `dispatch_gate` must re-resolve
    //    `computer_window_list` after the gate wait and refuse without sending
    //    `computer_key`.
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();
    let home4 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home4,
            "alice",
            "owl",
            "s1",
            "device:mac",
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
    let window_list_id = loop {
        let frame = tokio::time::timeout(Duration::from_secs(10), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let payload = &frame["params"]["payload"];
        let id = payload["request_id"].as_str().unwrap().to_owned();
        match payload["tool"].as_str().unwrap_or("") {
            "computer_window_list" => break id,
            _ => {
                reply(
                    h,
                    "mac",
                    &json!({"request_id": id, "result": {"content": [{"type": "text", "text": "{}"}]}}),
                )
                .unwrap();
            }
        }
    };
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let count_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
        let text = json!({"windows": [window("Notes", true, 0.)]}).to_string();
        reply(
            h,
            "mac",
            &json!({"request_id": window_list_id, "result": {"content": [{"type": "text", "text": text}]}}),
        )
        .unwrap();
        tokio::time::timeout(Duration::from_secs(10), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > count_before {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("paired device computer_key did not reach dispatch_gate");
    }
    // After the gate releases, `act_checked` must re-resolve target windows
    // rather than enqueueing `computer_key` for the stale `Notes` snapshot.
    let recheck = tokio::time::timeout(Duration::from_secs(10), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let recheck_payload = &recheck["params"]["payload"];
    assert_eq!(
        recheck_payload["tool"], "computer_window_list",
        "contended paired device action must re-resolve focus before sending input: {recheck}"
    );
    let recheck_id = recheck_payload["request_id"].as_str().unwrap().to_owned();
    let blocked_text = json!({"windows": [window("iTerm2", true, 0.)]}).to_string();
    reply(
        h,
        "mac",
        &json!({"request_id": recheck_id, "result": {"content": [{"type": "text", "text": blocked_text}]}}),
    )
    .unwrap();
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    assert!(
        rx.try_recv().is_err(),
        "focus change to blocked app while queued must never enqueue computer_key"
    );
    detach(h, "mac", connection);
}

#[cfg(unix)]
#[tokio::test]
async fn host_desktop_revocation_rpcs_and_focus_drift_serialize_with_dispatch_gate() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _host_target_guard = host_target_test_lock().lock().await;
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let log = h.join("cua.log");
    let app_file = h.join("focused_app");
    let pause_flag = h.join("pause_window_list");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = listener.local_addr().unwrap().port();
    fs::write(&app_file, "Notes").unwrap();
    let cua = h.join("fake-host-cua-rpcs");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

if sys.argv[1:3] == ["sb", "ls"]:
    print(json.dumps([{{"id": "direct:127.0.0.1:3211", "location": "direct", "state": "running"}}]))
    sys.exit(0)
if sys.argv[1:2] != ["mcp"]:
    sys.exit(0)
log_path = {log:?}
app_path = {app_file:?}
pause_path = {pause_flag:?}
gate_port = {gate_port}
for raw in sys.stdin:
    if not raw.strip():
        continue
    req = json.loads(raw)
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "host-rpc-test", "version": "1"}}}}
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(name + "\n")
        if name == "computer_window_list":
            if os.path.exists(pause_path):
                try:
                    os.remove(pause_path)
                except FileNotFoundError:
                    pass
                with socket.create_connection(("127.0.0.1", gate_port), timeout=10) as s:
                    s.sendall(b"seen\n")
                    s.recv(16)
            with open(app_path) as f:
                focused = f.read().strip()
            windows = json.dumps({{"windows": [{{"app": focused, "focused": True, "position": [0.0, 0.0], "size": [400.0, 400.0], "state": "normal"}}]}})
            result = {{"content": [{{"type": "text", "text": windows}}]}}
        elif name == "computer_get_screen_size":
            result = {{"content": [{{"type": "text", "text": json.dumps({{"width": 1000, "height": 800}})}}]}}
        else:
            result = {{"content": [{{"type": "text", "text": "ok"}}]}}
    else:
        result = {{"tools": []}}
    sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
    sys.stdout.flush()
"#,
        log = log.to_str().unwrap(),
        app_file = app_file.to_str().unwrap(),
        pause_flag = pause_flag.to_str().unwrap(),
        gate_port = gate_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua);
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    desk(h, HOST, "owl", true).unwrap();
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;
    let probe = crate::computers::dispatch_probe(h);
    let wait_probe = |after: usize| {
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
            .expect("did not reach dispatch_gate");
        }
    };

    // 1. Real `hexbot.computers.remove_app` RPC must serialize with
    //    `dispatch_gate` (not commit while an in-flight write holds it), and
    //    block a subsequent action after it commits.
    allow_app(h, HOST, "owl", "s1", "Notes", true).unwrap();
    let hold = crate::computers::install_write_hold(h, "computer_key");
    let home1 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home1,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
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
    .expect("computer_key did not enter write hold");
    let seen_rpc = probe.count.load(std::sync::atomic::Ordering::Acquire);
    let home_rpc = h.to_owned();
    let removing = tokio::spawn(async move {
        call(
            &home_rpc,
            "alice",
            "hexbot.computers.remove_app",
            &json!({"computer": HOST, "bot": "owl", "app": "Notes"}),
        )
        .await
        .unwrap()
    });
    wait_probe(seen_rpc).await;
    assert!(
        app_allowed(h, HOST, "owl", "s1", "Notes").unwrap(),
        "remove_app RPC must not commit while an in-flight write holds dispatch_gate"
    );
    assert!(!removing.is_finished());
    hold.released
        .store(true, std::sync::atomic::Ordering::Release);
    hold.release.notify_waiters();
    tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), removing)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!app_allowed(h, HOST, "owl", "s1", "Notes").unwrap());

    // 2. Real `hexbot.computers.set` (`host`, `desktop: false`) RPC must also
    //    serialize with `dispatch_gate`.
    allow_app(h, HOST, "owl", "s1", "Notes", true).unwrap();
    let hold = crate::computers::install_write_hold(h, "computer_key");
    let home2 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home2,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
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
    .expect("computer_key did not enter write hold for host desktop off");
    let seen_rpc = probe.count.load(std::sync::atomic::Ordering::Acquire);
    let home_off = h.to_owned();
    let turning_off = tokio::spawn(async move {
        call(
            &home_off,
            "alice",
            "hexbot.computers.set",
            &json!({"computer": HOST, "desktop": false}),
        )
        .await
        .unwrap()
    });
    wait_probe(seen_rpc).await;
    assert!(
        host_desktop_on(h).unwrap(),
        "host desktop off RPC must not commit while an in-flight write holds dispatch_gate"
    );
    assert!(!turning_off.is_finished());
    hold.released
        .store(true, std::sync::atomic::Ordering::Release);
    hold.release.notify_waiters();
    tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), turning_off)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
    assert!(!host_desktop_on(h).unwrap());

    // 3. Re-enable host desktop, then queue `computer_key` on `dispatch_gate`
    //    while `Notes` (allowed) is focused and switch focus to `iTerm2`
    //    (blocked) before releasing the gate: `act_checked` must re-resolve
    //    `computer_window_list`, reject `iTerm2`, and never send `computer_key`.
    common::update_config(h, |c| {
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    let _ = fs::remove_file(&log);
    fs::write(&pause_flag, "").unwrap();
    fs::write(&app_file, "Notes").unwrap();
    let home3 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home3,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
    let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .expect("computer_window_list did not start")
        .unwrap();
    let mut ack = [0u8; 5];
    tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
        .await
        .expect("computer_window_list did not acknowledge handshake")
        .unwrap();
    assert_eq!(&ack, b"seen\n");
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        let count_before = probe.count.load(std::sync::atomic::Ordering::Acquire);
        sock.write_all(b"go\n").await.unwrap();
        drop(sock);
        wait_probe(count_before).await;
        // Focus moves from allowed `Notes` to blocked `iTerm2` while queued.
        fs::write(&app_file, "iTerm2").unwrap();
    }
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    let ran = fs::read_to_string(&log).unwrap_or_default();
    assert!(
        ran.matches("computer_window_list").count() >= 2,
        "contended host desktop action must re-resolve window list: {ran}"
    );
    assert!(
        !ran.contains("computer_key"),
        "focus change to blocked app while queued must prevent computer_key: {ran}"
    );

    crate::connectors::close_config(h, "owl", "hexbot-this-computer").await;
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;
}

#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn host_desktop_pipe_stall_re_resolves_or_discards_session() {
    use std::os::unix::fs::PermissionsExt;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let _host_target_guard = host_target_test_lock().lock().await;
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let log = h.join("cua.log");
    let app_file = h.join("focused_app");
    let pause_after_wl = h.join("pause_after_window_list");
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let gate_port = listener.local_addr().unwrap().port();
    fs::write(&app_file, "Notes").unwrap();
    let cua = h.join("fake-host-cua-stall");
    let script = format!(
        r#"#!/usr/bin/env python3
import json, os, socket, sys

if sys.argv[1:3] == ["sb", "ls"]:
    print(json.dumps([{{"id": "direct:127.0.0.1:3211", "location": "direct", "state": "running"}}]))
    sys.exit(0)
if sys.argv[1:2] != ["mcp"]:
    sys.exit(0)
log_path = {log:?}
app_path = {app_file:?}
pause_path = {pause_after_wl:?}
gate_port = {gate_port}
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
    try:
        req = json.loads(line)
    except Exception:
        idx = line.rfind('{{"id":')
        if idx < 0:
            continue
        req = json.loads(line[idx:])
    if "id" not in req:
        continue
    method = req.get("method")
    if method == "initialize":
        result = {{"protocolVersion": "2024-11-05", "capabilities": {{"tools": {{}}}}, "serverInfo": {{"name": "host-stall", "version": "1"}}}}
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
        sys.stdout.flush()
    elif method == "tools/call":
        name = req["params"]["name"]
        with open(log_path, "a") as f:
            f.write(name + "\n")
        if name == "computer_window_list":
            with open(app_path) as f:
                focused = f.read().strip()
            windows = json.dumps({{"windows": [{{"app": focused, "focused": True, "position": [0.0, 0.0], "size": [400.0, 400.0], "state": "normal"}}]}})
            result = {{"content": [{{"type": "text", "text": windows}}]}}
        elif name == "computer_get_screen_size":
            result = {{"content": [{{"type": "text", "text": json.dumps({{"width": 1000, "height": 800}})}}]}}
        else:
            result = {{"content": [{{"type": "text", "text": "ok"}}]}}
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": result}}) + "\n")
        sys.stdout.flush()
        if name == "computer_window_list" and os.path.exists(pause_path):
            try:
                os.remove(pause_path)
            except FileNotFoundError:
                pass
            with socket.create_connection(("127.0.0.1", gate_port), timeout=30) as s:
                s.sendall(b"paused\n")
                s.recv(16)
    else:
        sys.stdout.write(json.dumps({{"jsonrpc": "2.0", "id": req["id"], "result": {{"tools": []}}}}) + "\n")
        sys.stdout.flush()
"#,
        log = log.to_str().unwrap(),
        app_file = app_file.to_str().unwrap(),
        pause_after_wl = pause_after_wl.to_str().unwrap(),
        gate_port = gate_port,
    );
    fs::write(&cua, script).unwrap();
    fs::set_permissions(&cua, fs::Permissions::from_mode(0o755)).unwrap();
    common::update_config(h, |c| {
        c["computer_use"]["command"] = json!(cua);
        c["computers"][HOST]["desktop_on"] = json!(true);
        Ok(())
    })
    .unwrap();
    desk(h, HOST, "owl", true).unwrap();
    allow_app(h, HOST, "owl", "s1", "Notes", true).unwrap();
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;

    // 1. Pipe stalls at `written == 0` with free `dispatch_gate`: action must
    //    NOT send `computer_key` on retry with stale `Notes`; it must re-resolve
    //    `computer_window_list`, see focus moved to `iTerm2`, and refuse with 4302.
    fs::write(&pause_after_wl, "").unwrap();
    let pending_probe = crate::computers::first_write_pending_probe(h);
    let seen_pending = pending_probe
        .count
        .load(std::sync::atomic::Ordering::Acquire);
    let _hold = crate::computers::install_write_hold_saturating(h, "computer_key");
    let home1 = h.to_owned();
    let acting = tokio::spawn(async move {
        act_checked(
            &home1,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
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
    .expect("host computer_key did not hit Poll::Pending on full pipe");
    // Focus moved to blocked `iTerm2` while stalled; wake subprocess to drain
    // the pipe so retry re-resolves.
    fs::write(&app_file, "iTerm2").unwrap();
    let (mut sock, _) = tokio::time::timeout(Duration::from_secs(10), listener.accept())
        .await
        .expect("fake MCP did not enter pause handshake")
        .unwrap();
    let mut ack = [0u8; 7];
    tokio::time::timeout(Duration::from_secs(10), sock.read_exact(&mut ack))
        .await
        .expect("fake MCP did not acknowledge pause")
        .unwrap();
    assert_eq!(&ack, b"paused\n");
    sock.write_all(b"go\n").await.unwrap();
    drop(sock);
    let err = tokio::time::timeout(Duration::from_secs(10), acting)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(err.message.contains("Terminal apps"), "{}", err.message);
    let ran = fs::read_to_string(&log).unwrap_or_default();
    assert!(
        ran.matches("computer_window_list").count() >= 2,
        "pipe stall at written == 0 must trigger re-resolve: {ran}"
    );
    assert!(
        !ran.contains("computer_key"),
        "stalled host action must never write computer_key into drifted focus: {ran}"
    );

    // 2. Pipe stalls AFTER a short first write (`written > 0`): must refuse
    //    and evict/discard the MCP session rather than completing the frame.
    let _ = fs::remove_file(&log);
    fs::write(&app_file, "Notes").unwrap();
    fs::write(&pause_after_wl, "").unwrap();
    let _short_hold = crate::computers::install_short_write_hold(h, "computer_key", 16);
    let home2 = h.to_owned();
    let err2 = tokio::time::timeout(
        Duration::from_secs(10),
        act_checked(
            &home2,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        ),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(err2.code, 4302, "{}", err2.message);
    let ran2 = fs::read_to_string(&log).unwrap_or_default();
    assert!(
        !ran2.contains("computer_key"),
        "partial write stalled on host pipe must discard session without completing computer_key: {ran2}"
    );

    // 3. `dispatch_gate` is free and stdin is immediately writable, but
    //    `dispatch_critical` is contended at `written == 0` while focus moves
    //    from allowed `Notes` to blocked `iTerm2`: must re-resolve
    //    `computer_window_list`, reject `iTerm2`, and never send `computer_key`.
    let _ = fs::remove_file(&log);
    let _ = fs::remove_file(&pause_after_wl);
    fs::write(&app_file, "Notes").unwrap();
    let hold3 = crate::computers::install_write_hold(h, "computer_key");
    let home3 = h.to_owned();
    let acting3 = tokio::spawn(async move {
        act_checked(
            &home3,
            "alice",
            "owl",
            "s1",
            HOST,
            || Ok("smart".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let notified = hold3.hit.notified();
            if hold3.entered.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("host computer_key did not enter write hold for critical contention test");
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
        .expect("OS thread did not lock dispatch_critical");
    let crit_probe = crate::computers::critical_contention_probe(h);
    let seen_crit = crit_probe.count.load(std::sync::atomic::Ordering::Acquire);
    hold3
        .released
        .store(true, std::sync::atomic::Ordering::Release);
    hold3.release.notify_waiters();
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
    .expect("host computer_key did not hit dispatch_critical contention");
    // Focus moves to blocked `iTerm2` during `dispatch_critical` contention.
    fs::write(&app_file, "iTerm2").unwrap();
    let _ = crit_release_tx.send(());
    crit_holder.join().unwrap();
    let err3 = tokio::time::timeout(Duration::from_secs(10), acting3)
        .await
        .unwrap()
        .unwrap()
        .unwrap_err();
    assert_eq!(err3.code, 4302, "{}", err3.message);
    assert!(err3.message.contains("Terminal apps"), "{}", err3.message);
    let ran3 = fs::read_to_string(&log).unwrap_or_default();
    assert!(
        ran3.matches("computer_window_list").count() >= 2,
        "dispatch_critical contention must trigger re-resolve: {ran3}"
    );
    assert!(
        !ran3.contains("computer_key"),
        "focus change during dispatch_critical contention must prevent computer_key: {ran3}"
    );

    crate::connectors::close_config(h, "owl", "hexbot-this-computer").await;
    *HOST_TARGET.get_or_init(Default::default).lock().unwrap() = None;
}

#[tokio::test]
async fn revoked_paired_device_refuses_terminal_and_desktop_even_with_stale_grant() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    allow_app(h, "device:mac", "owl", "s1", "Notes", true).unwrap();

    // 1. Simulate revocation committing in SQLite while config grant cleanup
    //    failed and the paired socket is still attached in REGISTRY: terminal
    //    work must refuse with 4302 and never send a frame.
    let (tx1, mut rx1) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx1,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=1 WHERE id='mac'", [])
        .unwrap();
    let err = terminal(h, "alice", "owl", "device:mac", "echo hi", None, || Ok(()))
        .await
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(
        rx1.try_recv().is_err(),
        "revoked paired device must never receive terminal work"
    );

    // 2. Re-enable briefly to attach a fresh connection, then revoke again and
    //    confirm desktop work is also refused without sending any frame.
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=NULL WHERE id='mac'", [])
        .unwrap();
    let (tx2, mut rx2) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx2,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=1 WHERE id='mac'", [])
        .unwrap();
    let err = act_checked(
        h,
        "alice",
        "owl",
        "s1",
        "device:mac",
        || Ok("off".into()),
        &json!({"action": "key", "keys": "enter"}),
        None,
    )
    .await
    .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(
        rx2.try_recv().is_err(),
        "revoked paired device must never receive desktop work"
    );

    // 3. `hexbot.devices.revoke` itself immediately detaches the in-memory endpoint.
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=NULL WHERE id='mac'", [])
        .unwrap();
    let (tx3, _rx3) = tokio::sync::mpsc::unbounded_channel::<Value>();
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx3,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();
    assert!(
        lock()
            .endpoints
            .contains_key(&(h.to_owned(), "mac".to_owned()))
    );
    crate::auth::call(h, "alice", "hexbot.devices.revoke", &json!({"id": "mac"}))
        .unwrap()
        .unwrap();
    assert!(
        !lock()
            .endpoints
            .contains_key(&(h.to_owned(), "mac".to_owned())),
        "revoking a device must immediately detach its attached endpoint"
    );

    // 4. Desktop Stop watch firing marks a queued paired-device request
    //    cancelled immediately so `is_request_live` returns false BEFORE the
    //    cancel frame is even drained by the WebSocket.
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=NULL WHERE id='mac'", [])
        .unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let (tx4, mut rx4) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let conn4 = connection_id();
    attach(
        h,
        "alice",
        "mac",
        conn4,
        tx4,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();
    let (stop_tx, stop_rx) = tokio::sync::watch::channel(false);
    let h4 = h.to_owned();
    let in_flight = tokio::spawn(async move {
        device_call_until(
            &h4,
            "alice",
            "mac",
            DESKTOP,
            json!({"tool": "computer_key"}),
            Duration::from_secs(5),
            Some(stop_rx),
        )
        .await
    });
    let frame = tokio::time::timeout(Duration::from_secs(5), rx4.recv())
        .await
        .unwrap()
        .unwrap();
    let req_id = frame["params"]["payload"]["request_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(is_request_live(h, "mac", conn4, &req_id));
    let _ = stop_tx.send(true);
    let cancel_frame = tokio::time::timeout(Duration::from_secs(5), rx4.recv())
        .await
        .unwrap()
        .unwrap();
    assert_eq!(cancel_frame["params"]["payload"]["kind"], "cancel");
    assert!(
        !is_request_live(h, "mac", conn4, &req_id),
        "desktop Stop must mark the pending request not live immediately"
    );
    reply(h, "mac", &json!({"request_id": req_id, "error": "stopped"})).unwrap();
    let _ = in_flight.await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_capture_after_rechecks_desktop_grant_under_dispatch_gate() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let conn = connection_id();
    attach(
        h,
        "alice",
        "mac",
        conn,
        tx,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();

    let action_done = std::sync::Arc::new(tokio::sync::Notify::new());
    let action_done_flag = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let screenshot_seen = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let responder = {
        let h = h.to_owned();
        let action_done = action_done.clone();
        let action_done_flag = action_done_flag.clone();
        let screenshot_seen = screenshot_seen.clone();
        tokio::spawn(async move {
            while let Some(frame) = rx.recv().await {
                let p = &frame["params"]["payload"];
                let req_id = p["request_id"].as_str().unwrap().to_owned();
                let tool = p["tool"].as_str().unwrap_or("");
                match tool {
                    "computer_get_screen_size" => {
                        reply(
                            &h,
                            "mac",
                            &json!({"request_id": req_id, "result": {"content": [{"type": "text", "text": "{\"width\":1440,\"height\":900}"}]}}),
                        )
                        .unwrap();
                    }
                    "computer_window_list" => {
                        reply(
                            &h,
                            "mac",
                            &json!({"request_id": req_id, "result": {"content": [{"type": "text", "text": "{\"windows\":[{\"app\":\"Notes\",\"title\":\"Doc\",\"focused\":true}]}"}]}}),
                        )
                        .unwrap();
                    }
                    "computer_key" => {
                        reply(
                            &h,
                            "mac",
                            &json!({"request_id": req_id, "result": {"content": [{"type": "text", "text": "ok"}]}}),
                        )
                        .unwrap();
                        action_done_flag.store(true, std::sync::atomic::Ordering::Release);
                        action_done.notify_waiters();
                    }
                    "computer_screenshot" => {
                        screenshot_seen.store(true, std::sync::atomic::Ordering::Release);
                        reply(
                            &h,
                            "mac",
                            &json!({"request_id": req_id, "result": {"content": [{"type": "text", "text": "unexpected"}]}}),
                        )
                        .unwrap();
                    }
                    _ => {
                        reply(&h, "mac", &json!({"request_id": req_id, "result": {}})).unwrap();
                    }
                }
            }
        })
    };

    let h_act = h.to_owned();
    let act_task = tokio::spawn(async move {
        act_checked(
            &h_act,
            "alice",
            "owl",
            "s-cap",
            "device:mac",
            || Ok("off".into()),
            &json!({"action": "key", "keys": "enter", "capture_after": true}),
            None,
        )
        .await
    });

    // Wait for `computer_key` to finish so `act_checked` enters the 500ms sleep
    // before `capture_after`, then hold `dispatch_gate` and wait until
    // `capture_after`'s `computer_screenshot` passes its pre-gate `allowed_here`
    // and parks on `dispatch_gate`.
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            let notified = action_done.notified();
            if action_done_flag.load(std::sync::atomic::Ordering::Acquire) {
                break;
            }
            notified.await;
        }
    })
    .await
    .expect("computer_key did not complete");
    let probe = crate::computers::dispatch_probe(h);
    let seen = probe.count.load(std::sync::atomic::Ordering::Acquire);
    {
        let _gate = crate::computers::dispatch_gate(h).lock_owned().await;
        tokio::time::timeout(Duration::from_secs(5), async {
            loop {
                let notified = probe.notify.notified();
                if probe.count.load(std::sync::atomic::Ordering::Acquire) > seen {
                    break;
                }
                notified.await;
            }
        })
        .await
        .expect("capture_after screenshot did not reach dispatch_gate");
        // Revoke `owl`'s desktop grant directly under the held gate (simulating
        // a grant revocation that commits while `capture_after` is queued).
        let mut cfg = common::read_config(h).unwrap();
        cfg["computers"]["computer_use"] = json!([]);
        common::write_config(h, &cfg).unwrap();
    }

    let err = tokio::time::timeout(Duration::from_secs(5), act_task)
        .await
        .expect("act_checked did not finish")
        .unwrap()
        .unwrap_err();
    assert_eq!(err.code, 4302, "{}", err.message);
    assert!(
        !screenshot_seen.load(std::sync::atomic::Ordering::Acquire),
        "capture_after must recheck desktop grant under dispatch_gate and never send screenshot after revocation"
    );
    responder.abort();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn paired_desktop_preflight_preserves_room_approval_override() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "UPDATE bots SET approval_mode='inherit' WHERE name='owl'",
            [],
        )
        .unwrap();
    let room_id = crate::rooms::call(
        h,
        "alice",
        "hexbot.rooms.create",
        &json!({"name": "Explicit", "members": ["owl"], "approval_mode": "off"}),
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
            rusqlite::params![room_id, "owl", "room-preflight"],
        )
        .unwrap();
    desk(h, "device:mac", "owl", true).unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Value>();
    let conn = connection_id();
    attach(
        h,
        "alice",
        "mac",
        conn,
        tx,
        &json!({"terminal": true, "desktop": true}),
    )
    .unwrap();

    let h_act = h.to_owned();
    let act_task = tokio::spawn(async move {
        act_checked(
            &h_act,
            "alice",
            "owl",
            "room-preflight",
            "device:mac",
            || Ok("off".into()),
            &json!({"action": "key", "keys": "enter"}),
            None,
        )
        .await
    });

    // 1. Warm-up `computer_get_screen_size` request arrives on the paired app.
    let warmup = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let warmup_id = warmup["params"]["payload"]["request_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        warmup["params"]["payload"]["tool"],
        "computer_get_screen_size"
    );
    // Changing the global default approval_mode to `manual` MUST NOT cancel
    // the queued warm-up request because the room has an explicit `'off'` override.
    crate::settings::update(h, "alice", &json!({"approval_mode": "manual"})).unwrap();
    assert!(
        is_request_live(h, "mac", conn, &warmup_id),
        "warm-up screen-size preflight must carry the room's explicit approval override"
    );
    reply(
        h,
        "mac",
        &json!({"request_id": warmup_id, "result": {"content": [{"type": "text", "text": "{\"width\":1440,\"height\":900}"}]}}),
    )
    .unwrap();

    // 2. Window-list lookup `computer_window_list` arrives from `resolve_desktop`.
    let winlist = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let winlist_id = winlist["params"]["payload"]["request_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(winlist["params"]["payload"]["tool"], "computer_window_list");
    crate::settings::update(h, "alice", &json!({"approval_mode": "smart"})).unwrap();
    assert!(
        is_request_live(h, "mac", conn, &winlist_id),
        "window-list preflight must carry the room's explicit approval override"
    );
    reply(
        h,
        "mac",
        &json!({"request_id": winlist_id, "result": {"content": [{"type": "text", "text": "{\"windows\":[{\"app\":\"Notes\",\"title\":\"Doc\",\"focused\":true}]}"}]}}),
    )
    .unwrap();

    // 3. Final action completes cleanly.
    let final_req = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let final_id = final_req["params"]["payload"]["request_id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(final_req["params"]["payload"]["tool"], "computer_key");
    reply(
        h,
        "mac",
        &json!({"request_id": final_id, "result": {"content": [{"type": "text", "text": "ok"}]}}),
    )
    .unwrap();
    tokio::time::timeout(Duration::from_secs(5), act_task)
        .await
        .unwrap()
        .unwrap()
        .unwrap();
}

#[test]
fn windows_host_prompt_states_computer_use_and_vault_fills_are_unavailable() {
    let block = prompt_block(&json!([{
        "id": "host",
        "name": "WinBox",
        "kind": "host",
        "os": "Windows",
        "terminal": true,
        "desktop": false
    }]));
    assert!(
        block.contains(
            "Computer Use on this computer and the bots' computer, and Vault fills, are unavailable when Hexbot runs on Windows."
        ),
        "unexpected Windows host prompt block: {block}"
    );
    assert!(
        !block.contains("allows each app on its desktop"),
        "Windows host prompt must not claim host desktop apps are available: {block}"
    );
}

/// A Mac shares the Mac apps its user turned on, only while Let bots work
/// here is on; a phone shares its calendar and place without being a
/// computer. Work for either goes to its app and comes back.
#[tokio::test]
async fn macs_and_phones_share_only_what_their_user_turned_on() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    db::open(h)
        .unwrap()
        .execute_batch(
            "INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES
               ('pc','Desk PC','desktop','h3','alice',1),
               ('phone','Pixel','mobile','h4','alice',2);",
        )
        .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    // Older clients cannot offer Mac apps without their terminal.
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx.clone(),
        &json!({"desktop":true,"os":"macOS","mac_apps":["mail"]}),
    )
    .unwrap();
    assert!(sharing(h, "alice", "mail").unwrap().is_empty());
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx.clone(),
        &json!({"terminal":true,"os":"macOS","name":"MacBook","mac_apps":["mail","notes","safari","mail"]}),
    )
    .unwrap();
    assert_eq!(shared(h, "mac"), ["mail", "notes"]);
    assert_eq!(
        sharing(h, "alice", "mail").unwrap(),
        [("mac".to_owned(), "MacBook".to_owned())]
    );
    // Only a Mac offers them.
    attach(
        h,
        "alice",
        "pc",
        connection_id(),
        tx.clone(),
        &json!({"terminal":true,"os":"Windows","mac_apps":["mail"]}),
    )
    .unwrap();
    assert!(shared(h, "pc").is_empty());
    // A phone offers its calendar and place, and no terminal or screen.
    attach(
        h,
        "alice",
        "phone",
        connection_id(),
        tx.clone(),
        &json!({"phone_calendar":true,"phone_location":true,"mac_apps":["mail"],"os":"iOS"}),
    )
    .unwrap();
    assert_eq!(shared(h, "phone"), [PHONE_CALENDAR, PHONE_LOCATION]);
    assert_eq!(sharing(h, "alice", PHONE_LOCATION).unwrap()[0].0, "phone");
    let listed = list(h, "alice").await.unwrap();
    assert!(
        !listed["computers"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == "device:phone"),
        "a phone is no computer"
    );
    let mac = listed["computers"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == "device:mac")
        .unwrap()
        .clone();
    assert_eq!(mac["mac_apps"]["on"], json!(["mail", "notes"]));

    // A Mac app's work goes to the Mac and its answer comes back.
    crate::connectors::set_enabled(h, "owl", "apple_mail", true).unwrap();
    let home2 = h.to_owned();
    let run = tokio::spawn(async move {
        share_call(
            &home2,
            "alice",
            "owl",
            "mac",
            MAC,
            json!({"app":"mail","action":"search","args":{"query":"from:ana"}}),
            Duration::from_secs(5),
        )
        .await
    });
    let frame = loop {
        let frame = rx.recv().await.unwrap();
        if frame["params"]["type"] == "hexbot.computers.request" {
            break frame;
        }
    };
    let payload = &frame["params"]["payload"];
    assert_eq!(payload["kind"], MAC);
    assert_eq!(payload["app"], "mail");
    assert_eq!(payload["args"]["query"], "from:ana");
    let id = payload["request_id"].as_str().unwrap().to_owned();
    reply(h, "mac", &json!({"request_id":id,"result":{"messages":[]}})).unwrap();
    assert_eq!(run.await.unwrap().unwrap(), json!({"messages":[]}));
    // What the Mac doesn't share is refused before it is sent.
    let refused = share_call(
        h,
        "alice",
        "owl",
        "mac",
        MAC,
        json!({"app":"messages","action":"chats","args":{}}),
        Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert!(
        refused.message.contains("Messages") || refused.message.contains("share"),
        "{}",
        refused.message
    );
    // A revoked phone is never asked, even on the connection it still holds.
    db::open(h)
        .unwrap()
        .execute("UPDATE devices SET revoked_at=1 WHERE id='phone'", [])
        .unwrap();
    let revoked = share_call(
        h,
        "alice",
        "owl",
        "phone",
        PHONE,
        json!({"app":"location","action":"where","args":{}}),
        Duration::from_secs(5),
    )
    .await
    .unwrap_err();
    assert_eq!(revoked.code, 4302, "{}", revoked.message);
    while let Ok(frame) = rx.try_recv() {
        assert_ne!(
            frame["params"]["type"], "hexbot.computers.request",
            "a revoked phone got work"
        );
    }
    // Legacy clients stop sharing Mac apps when terminal sharing ends.
    attach(
        h,
        "alice",
        "mac",
        connection_id(),
        tx,
        &json!({"desktop":true,"os":"macOS","mac_apps":["mail"]}),
    )
    .unwrap();
    assert!(sharing(h, "alice", "mail").unwrap().is_empty());
}

#[tokio::test]
async fn independent_client_screen_grants_survive_reconnect_and_revoke() {
    let home = setup();
    let h = home.path();
    let mac = "device:mac";
    set(h, mac, TERMINAL, "owl", true).unwrap();
    set_computer_use(h, "fox", true).unwrap();
    let connect = |desktop| {
        let (tx, rx) = tokio::sync::mpsc::unbounded_channel();
        attach(
            h,
            "alice",
            "mac",
            connection_id(),
            tx,
            &json!({"os":"macOS","terminal":true,"desktop":desktop,"screen_grants":true}),
        )
        .unwrap();
        rx
    };
    connect(false);
    connect(true);
    assert!(!has(h, "owl", mac, DESKTOP).unwrap());
    set(h, mac, SCREEN, "owl", true).unwrap();
    assert!(has(h, "owl", mac, DESKTOP).unwrap());
    set(h, mac, SCREEN, "owl", false).unwrap();
    set(h, mac, SCREEN, "fox", true).unwrap();
    let mut rx = connect(true);
    assert!(!has(h, "owl", mac, DESKTOP).unwrap());
    assert!(has(h, "owl", mac, TERMINAL).unwrap());
    let command = terminal(h, "alice", "owl", mac, "pwd", None, || Ok(()));
    let (answer, ()) = tokio::join!(command, async {
        let frame = tokio::time::timeout(Duration::from_secs(5), rx.recv())
            .await
            .unwrap()
            .unwrap();
        let id = &frame["params"]["payload"]["request_id"];
        set(h, mac, TERMINAL, "owl", false).unwrap();
        assert_eq!(rx.try_recv().unwrap()["params"]["payload"]["cancels"], *id);
        assert!(reply(h, "mac", &json!({"request_id":id,"result":"late"})).is_err());
    });
    assert_eq!(answer.unwrap_err().code, 4302);
    assert!(has(h, "fox", mac, DESKTOP).unwrap());
    assert!(!has(h, "fox", mac, TERMINAL).unwrap());
    let listed = list(h, "alice").await.unwrap();
    assert_eq!(
        listed["computers"][2]["desktop"]["assigned"],
        json!(["fox"])
    );
    set_computer_use(h, "fox", false).unwrap();
    assert!(may_use_desktop(h, "fox", mac).is_err());
    set(h, mac, SCREEN, "fox", false).unwrap();
    assert!(set(h, mac, SCREEN, "fox", true).is_err());
    assert!(!computer_use_on(h, "fox").unwrap());
    call(h, "alice", "hexbot.computers.grant",
        &json!({"computer": mac, "capability": SCREEN, "bot": "fox", "on": true, "enable_computer_use": true}),
    ).await.unwrap().unwrap();
    assert!(has(h, "fox", mac, DESKTOP).unwrap());
    assert!(!has(h, "fox", mac, TERMINAL).unwrap());
    forget_bot(h, "fox").unwrap();
    set_computer_use(h, "fox", true).unwrap();
    assert!(!has(h, "fox", mac, DESKTOP).unwrap());
}

#[tokio::test]
async fn service_sources_are_distinct_from_terminal_and_rechecked_at_dispatch() {
    let home = setup();
    let h = home.path();
    db::open(h)
        .unwrap()
        .execute_batch(
            "INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES
        ('mini','Mini','desktop','h3','alice',1), ('phone','Phone','ios','h4','alice',2);",
        )
        .unwrap();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    for id in ["mac", "mini"] {
        attach(
            h,
            "alice",
            id,
            1,
            tx.clone(),
            &json!({"terminal":true,"os":"macOS","mac_apps":["notes","location"]}),
        )
        .unwrap();
    }
    attach(
        h,
        "alice",
        "phone",
        2,
        tx.clone(),
        &json!({"phone_location":true}),
    )
    .unwrap();
    attach(
        h,
        "alice",
        "mini",
        1,
        tx.clone(),
        &json!({"os":"macOS","independent_mac_apps":true,"mac_apps":["notes","location"]}),
    )
    .unwrap();
    assert!(!online(h, "mini").unwrap().0);
    let grant = |service: &str, target: &str, on: bool| json!({"service":service,"bot":"fox","computer":target,"on":on});
    let change = |p: Value| async move { crate::device_access::grant(h, "alice", &p).await };
    for invalid in [
        grant("apple_notes", "device:phone", true),
        grant("location", "device:unknown", true),
        grant("web_search", "device:mac", true),
        grant("apple_notes", VM, true),
    ] {
        assert!(change(invalid).await.is_err());
    }
    change(grant("apple_notes", "device:mini", true))
        .await
        .unwrap();
    let notes = crate::apple::app("notes").unwrap();
    assert_eq!(
        crate::apple::pick(h, "alice", "fox", notes, None)
            .unwrap()
            .0,
        "device:mini"
    );
    assert!(crate::apple::pick(h, "alice", "fox", notes, Some("device:mac")).is_err());
    assert!(!has(h, "fox", "device:mini", TERMINAL).unwrap());
    assert!(
        crate::apple::call(h, "alice", "fox", "device:mac", notes, "list", json!({}))
            .await
            .is_err()
    );
    assert!(rx.try_recv().is_err());
    change(grant("location", "device:phone", true))
        .await
        .unwrap();
    assert!(crate::device_access::check(h, "fox", "location", "device:phone").is_ok());
    assert!(crate::device_access::check(h, "fox", "location", "device:mini").is_err());
    assert!(crate::device_access::check(h, "owl", "location", "device:phone").is_err());
    change(grant("apple_notes", "device:mac", true))
        .await
        .unwrap();
    let preference =
        |target: &str, on: bool| json!({"computer":target,"service":"apple_notes","on":on});
    let prefer = |p: Value| async move { crate::device_access::prefer(h, "alice", &p).await };
    assert!(prefer(preference("device:phone", true)).await.is_err());
    prefer(preference("device:mac", true)).await.unwrap();
    prefer(preference("device:mini", true)).await.unwrap();
    prefer(preference("device:mac", false)).await.unwrap();
    assert_eq!(
        crate::apple::pick(h, "alice", "fox", notes, None)
            .unwrap()
            .0,
        "device:mini"
    );
    assert_eq!(
        crate::apple::pick(h, "alice", "fox", notes, Some("device:mac"))
            .unwrap()
            .0,
        "device:mac"
    );
    assert!(crate::apple::pick(h, "alice", "owl", notes, None).is_err());
    let start = |device| {
        let path = h.to_owned();
        tokio::spawn(async move {
            share_call(
                &path,
                "alice",
                "fox",
                device,
                MAC,
                json!({"app":"notes","action":"list"}),
                Duration::from_secs(5),
            )
            .await
        })
    };
    let mac = start("mac");
    let request = rx.recv().await.unwrap()["params"]["payload"]["request_id"].clone();
    let mini = start("mini");
    let other = rx.recv().await.unwrap()["params"]["payload"]["request_id"].clone();
    change(grant("apple_notes", "device:mac", false))
        .await
        .unwrap();
    assert_eq!(mac.await.unwrap().unwrap_err().code, 4302);
    let cancelled = rx.recv().await.unwrap();
    assert_eq!(cancelled["params"]["payload"]["cancels"], request);
    assert!(reply(h, "mac", &json!({"request_id":request, "result":"late"})).is_err());
    reply(
        h,
        "mini",
        &json!({"request_id":other, "result":"still allowed"}),
    )
    .unwrap();
    assert_eq!(mini.await.unwrap().unwrap(), "still allowed");
    detach(h, "mini", 1);
    let listed = list(h, "alice").await.unwrap();
    assert!(
        listed["services"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["computer"] == "device:mini"
                && s["service"] == "apple_notes"
                && s["bots"] == json!(["fox"])
                && s["available"] == false)
    );
    assert!(crate::apple::pick(h, "alice", "fox", notes, None).is_err());
    change(grant("apple_notes", "device:mini", false))
        .await
        .unwrap();
    assert!(!crate::connectors::enabled(h, "fox", "apple_notes").unwrap());
    assert!(crate::connectors::enabled(h, "fox", "location").unwrap());
    // Removing a source that never offered this service must not narrow
    // a legacy grant to other devices.
    crate::connectors::set_enabled(h, "owl", "phone_calendar", true).unwrap();
    let mut unrelated = grant("phone_calendar", "device:phone", false);
    unrelated["bot"] = json!("owl");
    change(unrelated).await.unwrap();
    assert!(crate::connectors::enabled(h, "owl", "phone_calendar").unwrap());
    // Both phones disconnect. Removing one must keep the other, even
    // though no phone is currently offering Calendar.
    db::open(h).unwrap().execute("INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES ('second','Second','ios','h5','alice',3)", []).unwrap();
    for phone in ["second", "phone"] {
        attach(
            h,
            "alice",
            phone,
            3,
            tx.clone(),
            &json!({"phone_calendar":true,"phone_location":true}),
        )
        .unwrap();
        detach(h, phone, 3);
    }
    let mut revoke = grant("phone_calendar", "device:second", false);
    revoke["bot"] = json!("owl");
    change(revoke).await.unwrap();
    assert!(crate::device_access::check(h, "owl", "phone_calendar", "device:second").is_err());
    assert!(crate::device_access::check(h, "owl", "phone_calendar", "device:phone").is_ok());
    forget_device(h, "alice", "second").unwrap();
    // Legacy plugin grants cover all sources until the owner narrows them.
    crate::connectors::set_enabled(h, "owl", "location", true).unwrap();
    detach(h, "mac", 1);
    crate::device_access::sharing(h, "alice", &json!({"computer":"device:mac","on":false}))
        .await
        .unwrap();
    let offline = list(h, "alice").await.unwrap();
    assert!(
        offline["services"]
            .as_array()
            .unwrap()
            .iter()
            .any(|s| s["service"] == "location"
                && s["computer"] == "device:mac"
                && s["available"] == false
                && s["assigned"].as_array().unwrap().iter().any(|b| b == "owl"))
    );
    let mut narrow = grant("location", "device:mac", false);
    narrow["bot"] = json!("owl");
    change(narrow).await.unwrap();
    crate::device_access::sharing(h, "alice", &json!({"computer":"device:mac","on":true}))
        .await
        .unwrap();
    assert!(crate::device_access::check(h, "owl", "location", "device:mac").is_err());
    assert!(crate::device_access::check(h, "owl", "location", "device:phone").is_ok());
    forget_device(h, "alice", "phone").unwrap();
    assert!(!crate::connectors::enabled(h, "fox", "location").unwrap());
    // The mini was already offline when the Mac was removed.
    assert!(crate::device_access::check(h, "owl", "location", "device:mini").is_ok());
    forget_device(h, "alice", "mini").unwrap();
    assert!(!crate::connectors::enabled(h, "owl", "location").unwrap());
}

#[test]
fn live_step_uses_only_the_named_or_default_computer_for_that_capability() {
    let list = json!([
        {"id":"vm","terminal":true,"desktop":false},
        {"id":"device:laptop","name":"Laptop","terminal":true,"desktop":true},
    ]);
    assert_eq!(
        step_computer(&list, TERMINAL, &json!({})).unwrap()["id"],
        VM
    );
    assert_eq!(
        step_computer(&list, DESKTOP, &json!({})).unwrap()["name"],
        "Laptop"
    );
    assert_eq!(
        step_computer(&list, TERMINAL, &json!({"computer":" device:laptop "})).unwrap()["name"],
        "Laptop"
    );
    assert!(step_computer(&list, DESKTOP, &json!({"computer":"vm"})).is_none());
    assert!(step_computer(&list, TERMINAL, &json!({"computer":"host"})).is_none());
}

#[test]
fn presence_survives_losing_one_connection_and_requires_no_sharing() {
    let home = setup();
    let h = home.path();
    let _a = register_revoke_signal(h, "mac", 1);
    let _b = register_revoke_signal(h, "mac", 2);
    note_connection(h, "mac", 1, "LAN", Some(Duration::from_millis(4)));
    note_connection(h, "mac", 2, "Hex Connect", None);
    assert_eq!(connections(h, "mac")[0]["latency_ms"], 4);
    assert!(online(h, "mac").is_none());
    unregister_revoke_signal(h, "mac", 1);
    assert_eq!(
        connections(h, "mac"),
        json!([{"route":"Hex Connect","latency_ms":null}])
    );
    revoke_device(h, "mac");
    assert_eq!(connections(h, "mac"), json!([]));
}

#[tokio::test]
async fn device_modes_apply_to_future_shares_and_restore_only_explicit_grants() {
    let tmp = setup();
    let h = tmp.path();
    let mac = "device:mac";
    let change = |target: &str, mode: &str| json!({"computer":target,"bot":"fox","mode":mode});
    for bad in [
        change(VM, "full"),
        change(mac, "unrecognized"),
        change("device:missing", "full"),
        change("device:here", "full"),
    ] {
        assert!(
            crate::device_access::set_mode(h, "alice", &bad)
                .await
                .is_err()
        );
    }
    let apply = |p: Value| async move {
        crate::device_access::set_mode(h, "alice", &p)
            .await
            .unwrap()
    };
    apply(change(mac, "full")).await;
    assert!(!has(h, "fox", mac, TERMINAL).unwrap());
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    attach(
        h,
        "alice",
        "mac",
        1,
        tx,
        &json!({"terminal":true,"desktop":true,"os":"macOS","mac_apps":["notes","location"]}),
    )
    .unwrap();
    assert!(has(h, "fox", mac, TERMINAL).unwrap());
    assert!(has(h, "fox", mac, DESKTOP).unwrap());
    assert!(crate::connectors::enabled(h, "fox", "apple_notes").unwrap());
    assert!(crate::device_access::check(h, "fox", "apple_notes", mac).is_ok());
    assert!(crate::device_access::check(h, "fox", "apple_notes", HOST).is_err());
    assert!(crate::device_access::check(h, "owl", "apple_notes", mac).is_err());
    assert!(!has(h, "fox", HOST, TERMINAL).unwrap());
    detach(h, "mac", 1);
    assert!(crate::connectors::enabled(h, "fox", "apple_notes").unwrap());
    assert!(shared(h, "mac").is_empty());
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    attach(
        h,
        "alice",
        "mac",
        2,
        tx,
        &json!({"terminal":true,"desktop":true,"os":"macOS","mac_apps":["notes","location"]}),
    )
    .unwrap();
    apply(change(mac, "custom")).await;
    assert!(!crate::connectors::enabled(h, "fox", "apple_notes").unwrap());
    let grant = json!({"computer":mac,"bot":"fox","service":"apple_notes","on":true});
    crate::device_access::grant(h, "alice", &grant)
        .await
        .unwrap();
    set(h, mac, TERMINAL, "fox", true).unwrap();
    apply(change(mac, "blocked")).await;
    assert!(crate::device_access::check(h, "fox", "apple_notes", mac).is_err());
    assert!(
        crate::device_access::grant(h, "alice", &grant)
            .await
            .is_err()
    );
    assert!(!has(h, "fox", mac, TERMINAL).unwrap());
    apply(change(mac, "custom")).await;
    assert!(has(h, "fox", mac, TERMINAL).unwrap());
    assert!(crate::device_access::check(h, "fox", "apple_notes", mac).is_ok());
    assert!(crate::device_access::check(h, "fox", "location", mac).is_err());
    apply(change(mac, "full")).await;
    forget_device(h, "alice", "mac").unwrap();
    assert!(!has(h, "fox", mac, TERMINAL).unwrap());
    assert!(crate::device_access::check(h, "fox", "apple_notes", mac).is_err());
}

#[tokio::test]
async fn phones_share_health_categories_individually_and_cannot_offer_screens() {
    let home = setup();
    let h = home.path();
    db::open(h).unwrap().execute_batch("INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES ('phone','Phone','ios','phone-hash','alice',1);").unwrap();
    let (tx, _rx) = tokio::sync::mpsc::unbounded_channel();
    assert!(
        attach(
            h,
            "alice",
            "phone",
            1,
            tx.clone(),
            &json!({"desktop":true,"os":"macOS"})
        )
        .is_err()
    );
    attach(
        h,
        "alice",
        "phone",
        1,
        tx,
        &json!({"os":"iOS","health_steps":true,"health_sleep":true}),
    )
    .unwrap();
    crate::device_access::grant(
        h,
        "alice",
        &json!({"computer":"device:phone","service":"health_steps","bot":"owl","on":true}),
    )
    .await
    .unwrap();
    assert!(crate::device_access::check(h, "owl", "health_steps", "device:phone").is_ok());
    assert!(crate::device_access::check(h, "owl", "health_sleep", "device:phone").is_err());
    let grant = |computer: &str| json!({"computer":computer,"capability":"screen","on":true,"bot":"fox","enable_computer_use":true});
    assert!(
        call(h, "alice", "hexbot.computers.grant", &grant("device:phone"))
            .await
            .unwrap()
            .is_err()
    );
}

#[tokio::test]
async fn activity_is_scoped_redacted_and_stoppable_and_pause_preserves_grants() {
    let home = setup();
    let h = home.path();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    attach(
        h,
        "alice",
        "mac",
        1,
        tx,
        &json!({"os":"macOS","terminal":true,"mac_apps":["notes"]}),
    )
    .unwrap();
    let target = "device:mac";
    crate::device_access::set_mode(
        h,
        "alice",
        &json!({"computer":target,"bot":"fox","mode":"full"}),
    )
    .await
    .unwrap();
    let dir = h.to_owned();
    let pending = tokio::spawn(async move {
        share_call(
            &dir,
            "alice",
            "fox",
            "mac",
            MAC,
            json!({"app":"notes","action":"search","args":{"query":"Not for history"}}),
            Duration::from_secs(5),
        )
        .await
    });
    let msg = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    let request = &msg["params"]["payload"]["request_id"];
    let p = json!({"computer":target,"request":request});
    let rows = activity::list(h, "alice", &p).unwrap();
    assert!(!rows.to_string().contains("Not for history"));
    assert_eq!(rows["activity"][0]["status"], "Running");
    assert_eq!(rows["activity"][0]["bot"], "fox");
    assert!(activity::list(h, "other", &p).is_err());
    assert!(activity::stop(h, "other", &p).is_err());
    activity::stop(h, "alice", &p).unwrap();
    assert!(pending.await.unwrap().is_err());
    assert_eq!(
        rx.recv().await.unwrap()["params"]["payload"]["cancels"],
        *request
    );
    assert_eq!(
        activity::list(h, "alice", &p).unwrap()["activity"][0]["status"],
        "Stopped"
    );
    let dir = h.to_owned();
    let running = tokio::spawn(async move {
        terminal(&dir, "alice", "fox", "device:mac", "pwd", None, || Ok(())).await
    });
    let command = tokio::time::timeout(Duration::from_secs(5), rx.recv())
        .await
        .unwrap()
        .unwrap();
    for on in [false, true] {
        crate::device_access::sharing(h, "alice", &json!({"computer":target,"on":on}))
            .await
            .unwrap();
        assert_eq!(has(h, "fox", target, TERMINAL).unwrap(), on);
        assert_eq!(
            crate::device_access::check(h, "fox", "apple_notes", target).is_ok(),
            on
        );
        if !on {
            let cancel = tokio::time::timeout(Duration::from_secs(5), rx.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(
                cancel["params"]["payload"]["cancels"],
                command["params"]["payload"]["request_id"]
            );
        }
    }
    assert_eq!(running.await.unwrap().unwrap_err().code, 4302);
}

#[tokio::test]
async fn clients_report_hostnames_even_without_sharing_and_keep_custom_labels() {
    let home = setup();
    let h = home.path();
    db::open(h)
        .unwrap()
        .execute_batch(
            "UPDATE devices SET name='Hexbot on macOS' WHERE id='mac';
         INSERT INTO devices(id,name,platform,token_hash,owner_id,created_at) VALUES
         ('second','Hexbot on darwin','connect','h3','alice',1),
         ('named','Desk','browser','h4','alice',2);",
        )
        .unwrap();
    let report = |id, name| {
        let (tx, _) = tokio::sync::mpsc::unbounded_channel();
        let result = attach(
            h,
            "alice",
            id,
            connection_id(),
            tx,
            &json!({"name":name,"os":"macOS"}),
        )
        .unwrap();
        assert_eq!(result["attached"], false);
    };
    report("mac", "Studio");
    report("second", "Laptop");
    report("named", "Kitchen");
    report("mac", "Studio-2");
    report("mac", "bad\nname");
    assert_eq!(
        computer_label(h, "alice", "device:mac").unwrap(),
        "Studio-2"
    );
    assert_eq!(
        computer_label(h, "alice", "device:second").unwrap(),
        "Laptop"
    );
    let devices = crate::auth::devices(h, "alice").unwrap();
    let named = devices.iter().find(|d| d["id"] == "named").unwrap();
    assert_eq!(named["name"], "Desk");
    assert_eq!(named["hostname"], "Kitchen");
    assert_eq!(named["os"], "macOS");
    assert!(online(h, "mac").is_none());
    report("mac", "Studio-3");
    desk(h, "device:mac", "owl", true).unwrap();
    assert!(
        session_list(h, "alice", "owl")
            .unwrap()
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == "Studio-3")
    );
}

#[tokio::test]
async fn targeted_mac_actions_approve_only_the_selected_window_and_reject_stale_input() {
    let home = setup();
    let h = home.path();
    migrate(h).unwrap();
    let mac = "device:mac";
    desk(h, mac, "owl", true).unwrap();
    let mut covered = window("Notes", false, 0.);
    covered["window_id"] = json!(42);
    covered["pid"] = json!(19);
    covered["title"] = json!("Work");
    let windows = std::sync::Arc::new(Mutex::new(json!([window("Terminal", true, 0.), covered])));
    let (connection, done) = fake_mac(h, windows.clone());
    let input = json!({"action":"type","coordinate":[50,70],"window_id":42,"text":"test"});
    let check = |args| check_desktop(h, "alice", "owl", "s1", mac, "manual", args);
    assert!(check(&input).await.is_err());
    let screenshot = json!({"action":"screenshot","window_id":42});
    let capture = || {
        act(
            h,
            "alice",
            "owl",
            "s1",
            mac,
            || Ok("manual".into()),
            &screenshot,
        )
    };
    assert_eq!(capture().await.unwrap()["target"], covered);
    assert!(target_shot(h, mac, "fox", &input).is_err());
    let unscoped = json!({"action":"type","text":"hello"});
    assert!(
        check(&unscoped)
            .await
            .err()
            .unwrap()
            .message
            .contains("window ID")
    );
    assert!(matches!(check(&input).await.unwrap(), Needs::App{app,..} if app=="Notes"));
    allow_app(h, mac, "owl", "s1", "Notes", false).unwrap();
    act(h, "alice", "owl", "s1", mac, || Ok("manual".into()), &input)
        .await
        .unwrap();
    for action in ["move_window", "raise_window"] {
        let args = json!({"action":action,"window_id":42,"coordinate":[-123,50]});
        assert!(matches!(
            check_desktop(h, "alice", "owl", "s1", mac, "manual", &args)
                .await
                .unwrap(),
            Needs::Nothing
        ));
    }
    windows.lock().unwrap()[1]["pid"] = json!(20);
    assert!(
        act(h, "alice", "owl", "s1", mac, || Ok("off".into()), &input)
            .await
            .is_err()
    );
    covered["title"] = json!("Hexbot in a browser");
    windows.lock().unwrap()[1] = covered.clone();
    capture().await.unwrap();
    assert!(
        check_desktop(h, "alice", "owl", "s1", mac, "off", &input)
            .await
            .is_err()
    );
    assert_eq!(done.lock().unwrap().as_slice(), ["computer_target"]);
    detach(h, "mac", connection);
    assert!(target_shot(h, mac, "owl", &input).is_err());
}

#[test]
fn mac_targeting_never_drops_a_selector_or_uses_main_display_coordinates() {
    let display = json!({"display_id":5,"position":[-1800,-100],"size":[1800,1200]});
    let list = json!({"displays":[display]});
    assert_eq!(
        display_transform(&list, &display).unwrap(),
        (-1800., -100., 1.5)
    );
    assert!(display_transform(&json!({"displays":[]}), &display).is_err());
    for args in [
        json!({"action":"click","window_id":0,"coordinate":[1,2]}),
        json!({"action":"screenshot","window_id":1,"display_id":2}),
        json!({"action":"key","keys":"enter","window_id":1}),
        json!({"action":"type","text":"hello","window_id":1}),
        json!({"action":"scroll","coordinate":[10,10],"amount":3,"window_id":1}),
        json!({"action":"move_window","coordinate":[1,2]}),
        json!({"action":"launch","app":"Notes","display_id":5}),
    ] {
        assert!(crate::computers::translate(&args).is_err(), "{args}");
    }
    let args = json!({"action":"drag","display_id":5,"coordinate":[1,2],"to_coordinate":[6,7],"expected":{"app":"Spoofed"}});
    let (_, tool, params) = crate::computers::translate(&args).unwrap();
    assert_eq!(tool, "computer_target");
    assert_eq!(
        params,
        json!({"action":"drag","display_id":5,"start_x":1,"start_y":2,"end_x":6,"end_y":7})
    );
}
