use super::*;

/// Every Mac app is a connector in the catalog, shown with the user's devices.
#[test]
fn each_mac_app_is_a_connector_on_your_devices() {
    let catalog = crate::connectors::catalog();
    for app in APPS {
        let entry = catalog
            .iter()
            .find(|c| c["id"] == app.connector)
            .unwrap_or_else(|| panic!("{} is not in the catalog", app.connector));
        assert_eq!(entry["group"], "devices", "{}", app.connector);
        assert_eq!(by_connector(app.connector), Some(app));
        assert_eq!(self::app(app.id), Some(app));
    }
    assert_eq!(self::app("terminal"), None);
}

/// The daemon asks the script only for actions it has: each name the tools
/// send is a key of its app in `assets/mac.js`.
#[test]
fn the_script_runs_every_action_the_daemon_asks_for() {
    let asked: &[(&str, &[&str])] = &[
        (
            "calendar",
            &["calendars", "list", "create", "update", "delete"],
        ),
        ("reminders", &["lists", "list", "add", "update", "delete"]),
        ("contacts", &["search", "read"]),
        ("notes", &["search", "read", "create", "append"]),
        ("mail", &["search", "read", "original", "deliver"]),
        (
            "messages",
            &["chats", "read", "search", "recipient", "deliver"],
        ),
        ("location", &["where"]),
    ];
    assert_eq!(asked.len(), APPS.len());
    for (id, actions) in asked {
        let object = format!("const {id}App = {{");
        let start = SCRIPT
            .find(&object)
            .unwrap_or_else(|| panic!("{id} has no app in the script"));
        let body = &SCRIPT[start..start + SCRIPT[start..].find("\n}\n").unwrap()];
        for action in *actions {
            assert!(
                body.contains(&format!("\n  {action}("))
                    || body.contains(&format!("\n  {action}:")),
                "{id} has no {action}"
            );
        }
        assert!(
            SCRIPT.contains(&format!("  {id}: {id}App")),
            "{id} isn't dispatched"
        );
    }
}

#[test]
fn only_macos_counts_as_a_mac() {
    assert!(is_mac_os("macOS"));
    assert!(is_mac_os("macOS 26.2"));
    assert!(is_mac_os("Mac OS X"));
    assert!(is_mac_os("darwin"));
    assert!(!is_mac_os("Windows"));
    assert!(!is_mac_os("Linux"));
    assert!(!is_mac_os("iOS"));
}

#[test]
fn the_scripts_answer_is_its_result_or_its_refusal() {
    assert_eq!(
        script_answer(json!({"ok": true, "result": {"events": []}})).unwrap(),
        json!({"events": []})
    );
    let refused =
        script_answer(json!({"ok": false, "error": "Allow Hexbot in Privacy & Security."}))
            .unwrap_err();
    assert_eq!(refused.code, 4211);
    assert_eq!(refused.message, "Allow Hexbot in Privacy & Security.");
    let silent = script_answer(json!({"ok": false})).unwrap_err();
    assert_eq!(silent.message, "The Mac app gave no answer.");
    let long = script_answer(json!({"ok": false, "error": "x".repeat(5_000)})).unwrap_err();
    assert_eq!(long.message.chars().count(), 2_000);
}

/// With no Mac sharing an app, a call says how to share it, and a named
/// device that doesn't share it says so too.
#[test]
fn a_call_with_no_mac_sharing_says_how_to_share_one() {
    let home = tempfile::tempdir().unwrap();
    let mail = self::app("mail").unwrap();
    let none = pick(home.path(), "owner", "owl", mail, None).unwrap_err();
    assert_eq!(none.code, 4210);
    assert!(
        none.message.contains("Mac apps in Settings, Devices"),
        "{}",
        none.message
    );
    let named = pick(home.path(), "owner", "owl", mail, Some("device:abc")).unwrap_err();
    assert!(
        named.message.starts_with("device:abc doesn't share Mail"),
        "{}",
        named.message
    );
}

#[cfg(target_os = "macos")]
#[test]
fn this_mac_shares_the_apps_the_owner_turned_on() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    crate::db::migrate(h).unwrap();
    assert!(host_apps(h).unwrap().is_empty());
    assert_eq!(
        host_entry(h).unwrap(),
        json!({"available": true, "on": [], "here": true})
    );
    set_host_apps(h, &json!(["calendar", "mail", "calendar"])).unwrap();
    assert_eq!(host_apps(h).unwrap(), ["calendar", "mail"]);
    crate::db::open(h).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('owner','Owner','admin',0); INSERT INTO bots(name,owner_id) VALUES ('owl','owner');").unwrap();
    let dir = h.join("profiles/owl");
    std::fs::create_dir_all(&dir).unwrap();
    common::update_config(&dir, |config| {
        config["tools"]["enabled_toolsets"] = json!([self::app("mail").unwrap().connector]);
        Ok(())
    })
    .unwrap();
    let (device, _) = pick(h, "owner", "owl", self::app("mail").unwrap(), None).unwrap();
    assert_eq!(device, machines::HOST);
    assert!(pick(h, "owner", "owl", self::app("messages").unwrap(), None).is_err());
    // An app Hexbot doesn't know is refused, and nothing changes.
    let bad = set_host_apps(h, &json!(["calendar", "safari"])).unwrap_err();
    assert!(
        bad.message.contains("mac_apps takes calendar, reminders"),
        "{}",
        bad.message
    );
    assert_eq!(host_apps(h).unwrap(), ["calendar", "mail"]);
    assert!(set_host_apps(h, &json!("calendar")).is_err());
    // Turning them off takes them away again.
    set_host_apps(h, &json!([])).unwrap();
    assert!(host_apps(h).unwrap().is_empty());
}

#[cfg(not(target_os = "macos"))]
#[test]
fn a_daemon_off_a_mac_has_no_mac_apps() {
    let home = tempfile::tempdir().unwrap();
    assert!(host_apps(home.path()).unwrap().is_empty());
    assert_eq!(host_entry(home.path()).unwrap(), Value::Null);
    assert_eq!(
        set_host_apps(home.path(), &json!(["mail"]))
            .unwrap_err()
            .code,
        4302
    );
}

/// The script itself runs under `osascript`, reads its request from stdin,
/// and refuses what it doesn't know without touching any app.
#[cfg(target_os = "macos")]
#[tokio::test]
async fn the_script_answers_on_this_mac() {
    let unknown = App {
        id: "safari",
        connector: "safari",
        name: "Safari",
    };
    let refused = run_here(&unknown, "list", json!({})).await.unwrap_err();
    assert_eq!(refused.code, 4211);
    assert_eq!(refused.message, "Unknown Mac app or action.");
    // An own property that isn't an action is refused the same way.
    let calendar = self::app("calendar").unwrap();
    let refused = run_here(calendar, "toString", json!({})).await.unwrap_err();
    assert_eq!(refused.message, "Unknown Mac app or action.");
}

/// A Mac the user owns isn't reached as this computer: its app answers.
#[tokio::test]
async fn a_call_to_this_computer_needs_it_to_share_the_app() {
    let home = tempfile::tempdir().unwrap();
    let notes = self::app("notes").unwrap();
    let refused = call(
        home.path(),
        "owner",
        "owl",
        machines::HOST,
        notes,
        "search",
        json!({}),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.code, 4302);
    assert!(
        refused.message.contains("doesn't share Notes"),
        "{}",
        refused.message
    );
    let unknown = call(
        home.path(),
        "owner",
        "owl",
        "phone",
        notes,
        "search",
        json!({}),
    )
    .await
    .unwrap_err();
    assert_eq!(unknown.code, 4202);
}
