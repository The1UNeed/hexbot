use crate::{common, connectors, db, plugins};
use serde_json::{Value, json};
use std::{fs, path::Path};

#[test]
fn disabled_connector_with_an_incident_is_not_ready() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {
            "files": {"command": "node", "disabled": true, "bots": []}
        }}),
    )
    .unwrap();
    db::open(home.path()).unwrap().execute(
        "INSERT INTO bot_incidents(id,bot,kind,connector,text,created_at) VALUES ('incident','owl','connector_error','mcp:files','old failure',0)",
        [],
    ).unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(row(&listed, "connectors", "mcp:files")["ready"], false);
    assert_eq!(
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({
                "kind":"connector", "id":"mcp:files", "bots":["owl"]
            })
        )
        .unwrap_err()
        .code,
        4209
    );
}

#[test]
fn a_server_or_package_with_an_empty_value_is_not_given_until_set_up() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {
            "files": {"command": "node", "env": {"FILES_TOKEN": ""}, "bots": []}
        }}),
    )
    .unwrap();
    let mut install = github();
    install["bots"] = json!(["owl", "cat"]);
    call(home.path(), "alice", "hexbot.plugins.install", install).unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    let files = row(&listed, "connectors", "mcp:files");
    assert_eq!(files["ready"], false);
    assert_eq!(files["state_text"], "Needs FILES_TOKEN");
    assert_eq!(row(&listed, "packages", "github")["ready"], false);
    let give = |kind: &str, id: &str, bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind": kind, "id": id, "bots": bots}),
        )
    };
    assert_eq!(
        give("connector", "mcp:files", json!(["owl"]))
            .unwrap_err()
            .code,
        4209
    );
    assert_eq!(
        connectors::set_enabled(home.path(), "owl", "mcp:files", true)
            .unwrap_err()
            .code,
        4209
    );
    // Taking one bot away keeps the other's grant for when it is set up;
    // giving one back waits for setup.
    assert_eq!(
        give("package", "github", json!(["owl"])).unwrap()["plugin"]["bots"],
        json!([])
    );
    assert_eq!(
        give("package", "github", json!(["owl", "cat"]))
            .unwrap_err()
            .code,
        4209
    );
    plugins::configure(
        home.path(),
        "github",
        &json!({"env": {"GITHUB_TOKEN": "secret"}}),
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(row(&listed, "packages", "github")["bots"], json!(["owl"]));
    // Taking it away is always allowed.
    assert_eq!(
        give("package", "github", json!([])).unwrap()["plugin"]["bots"],
        json!([])
    );
    call(
        home.path(),
        "alice",
        "hexbot.plugins.configure",
        json!({"kind":"connector","id":"mcp:files","env":{"FILES_TOKEN":"secret"}}),
    )
    .unwrap();
    assert_eq!(
        give("connector", "mcp:files", json!(["owl"])).unwrap()["plugin"]["bots"],
        json!(["owl"])
    );
}

#[test]
fn recreated_bot_does_not_inherit_grants_after_cleanup_error() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {
            "a": {"command":"node", "bots":["owl"]},
            "b": {"command":"node", "bots":["owl"]}
        }}),
    )
    .unwrap();
    let unrelated = home.path().join("profiles/cat/config.yaml");
    fs::write(&unrelated, "mcp_servers: [\n").unwrap();
    let deleted = crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.delete",
        &json!({"name":"owl"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(deleted["deleted"], true);
    assert_eq!(deleted["history_pending"], true);
    assert!(
        crate::catalog::call(
            home.path(),
            "alice",
            "hexbot.bots.create",
            &json!({"name":"owl"})
        )
        .unwrap()
        .is_err()
    );
    fs::write(&unrelated, "{}\n").unwrap();
    let create = || {
        crate::catalog::call(
            home.path(),
            "alice",
            "hexbot.bots.create",
            &json!({"name":"owl"}),
        )
        .unwrap()
    };
    crate::catalog::finish_bot_deletes(home.path()).unwrap();
    create().unwrap();
    assert!(
        servers(home.path(), "owl").is_empty(),
        "new bot inherited deleted bot's MCP assignment"
    );
}

/// Alice owns owl and cat; Bob owns fox.
pub(super) fn setup() -> tempfile::TempDir {
    let home = tempfile::tempdir().unwrap();
    db::migrate(home.path()).unwrap();
    db::open(home.path()).unwrap().execute_batch("INSERT INTO users(id,display_name,role,created_at) VALUES ('alice','Alice','admin',0),('bob','Bob','member',0); INSERT INTO bots(name,owner_id) VALUES ('owl','alice'),('cat','alice'),('fox','bob');").unwrap();
    for bot in ["owl", "cat", "fox"] {
        fs::create_dir_all(home.path().join("profiles").join(bot)).unwrap();
    }
    home
}
fn call(home: &Path, who: &str, method: &str, p: Value) -> crate::Result<Value> {
    plugins::call(home, who, method, &p).expect("plugins method")
}
fn row<'a>(list: &'a Value, group: &str, id: &str) -> &'a Value {
    list[group]
        .as_array()
        .unwrap()
        .iter()
        .find(|r| r["id"] == id)
        .unwrap_or_else(|| panic!("{group} has no {id}"))
}
fn servers(home: &Path, bot: &str) -> Vec<String> {
    connectors::mcp_servers(home, bot)
        .unwrap()
        .as_object()
        .unwrap()
        .keys()
        .cloned()
        .collect()
}
async fn add_mcp(home: &Path, p: Value) -> Value {
    connectors::call(home, "alice", "hexbot.connectors.add_mcp", &p)
        .await
        .unwrap()
        .unwrap()
}
fn skill(home: &Path, name: &str, frontmatter: &str) {
    let dir = home.join("skills/testing").join(name);
    fs::create_dir_all(&dir).unwrap();
    fs::write(
        dir.join("SKILL.md"),
        format!("---\nname: {name}\ndescription: Test skill\n{frontmatter}---\nBody\n"),
    )
    .unwrap();
}

#[tokio::test]
async fn a_new_server_reaches_only_the_bots_it_is_given() {
    let home = setup();
    add_mcp(home.path(), json!({"name":"files","command":"node"})).await;
    assert!(servers(home.path(), "owl").is_empty());
    assert!(servers(home.path(), "fox").is_empty());

    let given = call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"connector","id":"mcp:files","bots":["owl","cat"]}),
    )
    .unwrap();
    assert_eq!(given["plugin"]["bots"], json!(["cat", "owl"]));
    assert_eq!(servers(home.path(), "owl"), ["files"]);
    assert!(servers(home.path(), "fox").is_empty());

    // Saving the server again keeps its bots; saving from a bot's settings adds it.
    add_mcp(home.path(), json!({"name":"files","command":"npx"})).await;
    assert_eq!(servers(home.path(), "cat"), ["files"]);
    connectors::set_enabled(home.path(), "cat", "mcp:files", false).unwrap();
    add_mcp(
        home.path(),
        json!({"name":"files","command":"npx","bot":"cat"}),
    )
    .await;
    assert_eq!(servers(home.path(), "cat"), ["files"]);
    assert_eq!(
        connectors::mcp_servers(home.path(), "owl").unwrap()["files"]["command"],
        "npx"
    );

    // A deleted bot leaves every list, so a new bot of that name starts with none.
    connectors::forget_bot(home.path(), "owl").unwrap();
    assert_eq!(
        common::read_config(home.path()).unwrap()["mcp_servers"]["files"]["bots"],
        json!(["cat"])
    );
}

#[tokio::test]
async fn assigning_keeps_other_owners_bots_and_refuses_theirs() {
    let home = setup();
    add_mcp(home.path(), json!({"name":"files","command":"node"})).await;
    connectors::assign_mcp(home.path(), "files", &["fox".into(), "owl".into()]).unwrap();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"connector","id":"mcp:files","bots":["cat"]}),
    )
    .unwrap();
    assert_eq!(servers(home.path(), "fox"), ["files"]);
    assert!(servers(home.path(), "owl").is_empty());
    assert_eq!(
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"connector","id":"mcp:files","bots":["fox"]}),
        )
        .unwrap_err()
        .code,
        4302
    );
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&listed, "connectors", "mcp:files")["bots"],
        json!(["cat"])
    );
}

#[test]
fn a_switched_off_server_keeps_who_it_is_given_to() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {
            "files": {"command": "node", "disabled": true, "bots": ["fox", "owl"]}
        }}),
    )
    .unwrap();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"connector","id":"mcp:files","bots":[]}),
    )
    .unwrap();
    assert_eq!(
        common::read_config(home.path()).unwrap()["mcp_servers"]["files"]["bots"],
        json!(["fox"])
    );
}

#[test]
fn a_switched_off_server_can_be_taken_from_one_of_its_bots() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {
            "files": {"command": "node", "disabled": true, "bots": ["cat", "owl"]}
        }}),
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&listed, "connectors", "mcp:files")["bots"],
        json!(["cat", "owl"])
    );
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"connector","id":"mcp:files","bots":["owl"]}),
    )
    .unwrap();
    assert_eq!(
        common::read_config(home.path()).unwrap()["mcp_servers"]["files"]["bots"],
        json!(["owl"])
    );
}

#[test]
fn a_revoke_racing_a_keep_never_regives_a_switched_off_server() {
    let home = setup();
    for _ in 0..20 {
        common::write_config(
            home.path(),
            &json!({"mcp_servers": {
                "files": {"command": "node", "disabled": true, "bots": ["owl"]}
            }}),
        )
        .unwrap();
        let assign = |bots: Value| {
            call(
                home.path(),
                "alice",
                "hexbot.plugins.set_bots",
                json!({"kind":"connector","id":"mcp:files","bots":bots}),
            )
        };
        std::thread::scope(|scope| {
            scope.spawn(|| assign(json!([])).unwrap());
            scope.spawn(|| {
                let _ = assign(json!(["owl"]));
            });
        });
        assert_eq!(
            common::read_config(home.path()).unwrap()["mcp_servers"]["files"]["bots"],
            json!([])
        );
    }
}

#[test]
fn a_skill_ready_through_a_bots_own_key_can_be_given_to_that_bot() {
    let home = setup();
    skill(
        home.path(),
        "needs-key",
        "prerequisites:\n  env_vars: [HEXBOT_TEST_OWL_ONLY_KEY]\n",
    );
    fs::write(
        home.path().join("profiles/owl/.env"),
        "HEXBOT_TEST_OWL_ONLY_KEY=set\n",
    )
    .unwrap();
    let assign = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"skill","id":"needs-key","bots":bots}),
        )
    };
    // The page offers it to Owl alone.
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    let needs_key = row(&listed, "skills", "needs-key");
    assert_eq!(needs_key["ready"], false);
    assert_eq!(needs_key["ready_bots"], json!(["owl"]));
    assign(json!([])).unwrap();
    assign(json!(["owl"])).unwrap();
    assert_eq!(assign(json!(["owl", "cat"])).unwrap_err().code, 4209);
    // A bot asking for itself is checked with its own keys too.
    assign(json!([])).unwrap();
    plugins::set_for_bot(home.path(), "alice", "skill", "needs-key", "owl", true).unwrap();
    assert_eq!(
        plugins::set_for_bot(home.path(), "alice", "skill", "needs-key", "cat", true)
            .unwrap_err()
            .code,
        4209
    );
}

#[test]
fn a_bot_asking_for_a_skill_leaves_other_bots_as_they_are() {
    let home = setup();
    skill(home.path(), "plain", "");
    let assign = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"skill","id":"plain","bots":bots}),
        )
        .unwrap()
    };
    assign(json!(["owl"]));
    // Owl taken away meanwhile, then Cat's own change lands.
    assign(json!([]));
    plugins::set_for_bot(home.path(), "alice", "skill", "plain", "cat", true).unwrap();
    assert_eq!(skill_on(home.path(), "owl", "plain"), Some(false));
    assert_eq!(skill_on(home.path(), "cat", "plain"), Some(true));
}

#[test]
fn bots_given_a_server_at_the_same_time_all_keep_it() {
    let home = setup();
    let names = (0..12).map(|i| format!("bot{i}")).collect::<Vec<_>>();
    let conn = db::open(home.path()).unwrap();
    for name in &names {
        conn.execute("INSERT INTO bots(name,owner_id) VALUES (?,'alice')", [name])
            .unwrap();
        fs::create_dir_all(home.path().join("profiles").join(name)).unwrap();
    }
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {"files": {"command": "node", "bots": []}}}),
    )
    .unwrap();
    std::thread::scope(|scope| {
        for name in &names {
            let home = home.path();
            scope.spawn(move || connectors::set_enabled(home, name, "mcp:files", true).unwrap());
        }
    });
    let mut given =
        strings_of(&common::read_config(home.path()).unwrap()["mcp_servers"]["files"]["bots"]);
    given.sort();
    let mut expected = names.clone();
    expected.sort();
    assert_eq!(given, expected);
}

#[test]
fn migration_writes_each_servers_bots_and_drops_profile_copies() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers":{
            "shared":{"command":"node"},
            "picked":{"command":"node","bots":["cat"]}
        }}),
    )
    .unwrap();
    // Older versions copied every server into each profile and switched it off there.
    common::write_config(
        &home.path().join("profiles/fox"),
        &json!({"mcp_servers":{"shared":{"command":"stale","disabled":true},"own":{"command":"mine"}}}),
    )
    .unwrap();
    common::write_config(
        &home.path().join("profiles/owl"),
        &json!({"mcp_servers":{"shared":{"command":"stale"}}}),
    )
    .unwrap();
    // Before migrating, a server without a list reaches every bot but one
    // switched off in its profile, and never takes the profile's stale copy.
    assert_eq!(
        connectors::mcp_servers(home.path(), "owl").unwrap()["shared"]["command"],
        "node"
    );
    assert!(!servers(home.path(), "fox").contains(&"shared".into()));

    db::migrate(home.path()).unwrap();
    let root = common::read_config(home.path()).unwrap();
    assert_eq!(root["mcp_servers"]["shared"]["bots"], json!(["cat", "owl"]));
    assert_eq!(root["mcp_servers"]["picked"]["bots"], json!(["cat"]));
    let fox = common::read_config(&home.path().join("profiles/fox")).unwrap();
    assert_eq!(fox["mcp_servers"], json!({"own":{"command":"mine"}}));
    assert_eq!(servers(home.path(), "fox"), ["own"]);
    assert_eq!(servers(home.path(), "owl"), ["shared"]);
    // Migrating again changes nothing.
    db::migrate(home.path()).unwrap();
    assert_eq!(common::read_config(home.path()).unwrap(), root);
}

#[test]
fn migration_keeps_the_bots_of_a_server_still_waiting_for_a_value() {
    let home = setup();
    common::write_config(
        home.path(),
        &json!({"mcp_servers":{"github":{"command":"node","env":{"GITHUB_TOKEN":""}}}}),
    )
    .unwrap();
    db::migrate(home.path()).unwrap();
    let root = common::read_config(home.path()).unwrap();
    assert!(
        !strings_of(&root["mcp_servers"]["github"]["bots"]).is_empty(),
        "{root}"
    );
    assert!(!servers(home.path(), "owl").contains(&"github".into()));
    crate::plugins::configure(
        home.path(),
        "github",
        &json!({"env": {"GITHUB_TOKEN": "secret"}}),
    )
    .unwrap();
    assert!(servers(home.path(), "owl").contains(&"github".into()));
}

#[test]
fn a_skill_waiting_for_setup_is_hidden_and_cannot_be_given() {
    let home = setup();
    skill(
        home.path(),
        "needs-tool",
        "prerequisites:\n  commands: [hexbot-test-missing-command]\n",
    );
    skill(
        home.path(),
        "needs-key",
        "prerequisites:\n  env_vars: [HEXBOT_TEST_SKILL_KEY]\n",
    );
    skill(home.path(), "elsewhere", "platforms: [plan9]\n");
    skill(home.path(), "plain", "");

    let listed = call(
        home.path(),
        "alice",
        "hexbot.plugins.list",
        json!({"bot":"owl"}),
    )
    .unwrap();
    let tool = row(&listed, "skills", "needs-tool");
    assert_eq!(tool["ready"], false);
    assert_eq!(tool["enabled"], false);
    assert_eq!(
        tool["missing"],
        json!([{"kind":"command","name":"hexbot-test-missing-command"}])
    );
    // Until it has what it needs, no bot has it.
    assert_eq!(tool["bots"], json!([]));
    assert_eq!(
        row(&listed, "skills", "elsewhere")["missing"],
        json!([{"kind":"platform","name":["plan9"]}])
    );
    assert_eq!(row(&listed, "skills", "plain")["enabled"], true);
    assert!(row(&listed, "skills", "plain").get("path").is_none());
    let enabled = crate::catalog::enabled_skills(home.path(), "owl").unwrap();
    assert!(enabled.iter().any(|s| s["name"] == "plain"));
    assert!(!enabled.iter().any(|s| s["name"] == "needs-tool"));

    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"skill","id":"needs-key","bots":[]}),
    )
    .unwrap();
    assert_eq!(
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"skill","id":"needs-key","bots":["owl"]}),
        )
        .unwrap_err()
        .code,
        4209
    );
    // Saving the key sets the skill up; giving it to a bot then works.
    fs::write(home.path().join(".env"), "HEXBOT_TEST_SKILL_KEY=value\n").unwrap();
    let given = call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"skill","id":"needs-key","bots":["owl"]}),
    )
    .unwrap();
    assert_eq!(given["plugin"]["ready"], true);
    assert_eq!(given["plugin"]["bots"], json!(["owl"]));
}

#[test]
fn saving_a_bots_skills_keeps_its_choice_for_one_waiting_for_setup() {
    let home = setup();
    skill(
        home.path(),
        "needs-tool",
        "prerequisites:\n  commands: [hexbot-test-missing-command]\n",
    );
    skill(home.path(), "plain", "");
    // The client sends the skills it shows as on; the waiting one is not among them.
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","skills":["plain"]}),
    )
    .unwrap()
    .unwrap();
    let owl = crate::skills::resolve(home.path(), Some("owl")).unwrap();
    assert!(
        owl.iter()
            .any(|s| s.name == "needs-tool" && s.enabled_for_bot)
    );
}

#[test]
fn every_bot_has_computer_use_and_never_the_daemons_code_or_browser() {
    let home = setup();
    common::write_config(
        &home.path().join("profiles/owl"),
        &json!({"tools":{"enabled_toolsets":["browser","code_execution","terminal"]}}),
    )
    .unwrap();
    assert_eq!(
        connectors::toolsets(home.path(), "owl").unwrap(),
        ["terminal", "computer_use"]
    );
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    // Older clients still read the list; it stays, empty.
    assert_eq!(listed["capabilities"], json!([]));
}

#[test]
fn a_bots_list_shows_its_own_view_of_each_skill() {
    let home = setup();
    skill(
        home.path(),
        "needs-key",
        "prerequisites:\n  env_vars: [HEXBOT_TEST_OWL_ONLY_KEY]\n",
    );
    skill(home.path(), "plain", "");
    fs::write(
        home.path().join("profiles/owl/.env"),
        "HEXBOT_TEST_OWL_ONLY_KEY=set\n",
    )
    .unwrap();
    crate::skills::set_enabled(home.path(), Some("owl"), "plain", false).unwrap();
    let listed = call(
        home.path(),
        "alice",
        "hexbot.plugins.list",
        json!({"bot":"owl"}),
    )
    .unwrap();
    assert_eq!(row(&listed, "skills", "needs-key")["ready"], true);
    let plain = row(&listed, "skills", "plain");
    assert_eq!(plain["enabled_for_bot"], false);
    assert_eq!(plain["enabled"], false);
    assert_eq!(plain["bots"], json!(["cat"]));
}

#[test]
fn built_in_tools_are_not_plugins_any_more() {
    let home = setup();
    for kind in ["capability", "lamp"] {
        assert_eq!(
            call(
                home.path(),
                "alice",
                "hexbot.plugins.set_bots",
                json!({"kind":kind,"id":"computer_use","bots":["owl"]}),
            )
            .unwrap_err()
            .code,
            4202
        );
    }
}

#[test]
fn a_connector_waiting_for_its_key_is_given_to_nobody_until_set_up() {
    let home = setup();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    let notion = row(&listed, "connectors", "notion");
    if notion["ready"] == true {
        return; // NOTION_API_KEY is set in this environment.
    }
    // On by default for every bot, but no bot has it before it is set up.
    assert_eq!(notion["bots"], json!([]));
    let give = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"connector","id":"notion","bots":bots}),
        )
    };
    // Taking it from Owl before setup sticks; giving it back has to wait.
    give(json!(["cat"])).unwrap();
    assert_eq!(give(json!(["cat", "owl"])).unwrap_err().code, 4209);
    // Once set up, it reaches the bots it is still on for.
    fs::write(home.path().join(".env"), "NOTION_API_KEY=secret\n").unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(row(&listed, "connectors", "notion")["bots"], json!(["cat"]));
    assert_eq!(
        give(json!(["cat", "owl"])).unwrap()["plugin"]["bots"],
        json!(["cat", "owl"])
    );
}

#[test]
fn a_connector_ready_through_a_bots_own_key_can_be_given_to_that_bot() {
    let home = setup();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    if row(&listed, "connectors", "notion")["ready"] == true {
        return; // NOTION_API_KEY is set in this environment.
    }
    fs::write(
        home.path().join("profiles/owl/.env"),
        "NOTION_API_KEY=owl-only\n",
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&listed, "connectors", "notion")["ready_bots"],
        json!(["owl"])
    );
    // Cat's grant from new-bot defaults waits for setup, so clients keep it.
    assert_eq!(
        row(&listed, "connectors", "notion")["waiting_bots"],
        json!(["cat"])
    );
    let assign = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"connector","id":"notion","bots":bots}),
        )
    };
    assign(json!([])).unwrap();
    assign(json!(["owl"])).unwrap();
    assert_eq!(assign(json!(["owl", "cat"])).unwrap_err().code, 4209);
}

#[test]
fn the_cloud_browser_is_gone() {
    let home = setup();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert!(
        !listed["connectors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|row| row["id"] == "cloud_browser")
    );
}
fn strings_of(v: &Value) -> Vec<String> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|s| s.as_str().unwrap().to_owned())
        .collect()
}

const SKILL: &str = "---\ndescription: Find and file GitHub issues.\n---\nUse mcp__github__ tools.";

/// A new skill for everyone that starts off for a bot would turn off that
/// bot's own skill of the same name: it is refused, and the bot's stays on.
#[test]
fn a_new_skill_never_turns_off_a_bots_own_skill_of_its_name() {
    let home = setup();
    let save = |p: Value| crate::skills::call(home.path(), "alice", "hexbot.skills.save", &p);
    save(json!({"name":"notes","content":SKILL,"bot":"owl"})).unwrap();
    let own = || {
        crate::skills::resolve(home.path(), Some("owl"))
            .unwrap()
            .into_iter()
            .find(|s| s.name == "notes")
            .unwrap()
    };
    assert!(own().source == "bot" && own().enabled_for_bot);
    let error = save(json!({"name":"notes","content":SKILL,"create":true,"bots_disabled":["owl"]}))
        .unwrap_err();
    assert_eq!(error.code, 4208, "{}", error.message);
    assert!(own().source == "bot" && own().enabled_for_bot);
    // Whatever the capitals of a skill owl wrote by hand: off for a bot is
    // kept without them.
    let dir = home.path().join("profiles/owl/skills/Minutes");
    fs::create_dir_all(&dir).unwrap();
    fs::write(dir.join("SKILL.md"), SKILL).unwrap();
    let error =
        save(json!({"name":"minutes","content":SKILL,"create":true,"bots_disabled":["owl"]}))
            .unwrap_err();
    assert_eq!(error.code, 4208, "{}", error.message);
    // Another name starts off for owl, as asked.
    save(json!({"name":"agenda","content":SKILL,"create":true,"bots_disabled":["owl"]})).unwrap();
}

fn github() -> Value {
    json!({
        "name": "github",
        "description": "GitHub issues and pull requests",
        "mcp": {"command": "npx", "args": ["-y", "github-mcp"], "env": {"GITHUB_TOKEN": ""}},
        "skills": [{"name": "github-issues", "content": SKILL}],
    })
}
fn skill_on(home: &Path, bot: &str, name: &str) -> Option<bool> {
    crate::skills::resolve(home, Some(bot))
        .unwrap()
        .into_iter()
        .find(|s| s.name == name)
        .map(|s| s.enabled_for_bot)
}

#[tokio::test]
async fn a_package_installs_its_server_and_skills_as_one_plugin() {
    let home = setup();
    let mut install = github();
    install["bots"] = json!(["owl"]);
    let plugin =
        call(home.path(), "alice", "hexbot.plugins.install", install).unwrap()["plugin"].clone();
    assert_eq!(plugin["kind"], "package");
    // Installed for Owl, but no bot has it until its token is filled in.
    assert_eq!(plugin["bots"], json!([]));
    assert_eq!(plugin["skills"][0]["name"], "github-issues");
    // A value left empty is for the user to fill in.
    assert_eq!(plugin["state"], "not_set_up");
    assert_eq!(plugin["state_text"], "Needs GITHUB_TOKEN");
    assert_eq!(plugin["server"]["command"], "npx");
    assert_eq!(
        plugin["server"]["env"],
        json!([{"key":"GITHUB_TOKEN","set":false,"hint":null}])
    );
    // Its server and skill are parts of the package, not rows of their own.
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    for (group, id) in [("connectors", "mcp:github"), ("skills", "github-issues")] {
        assert!(
            !list[group]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == id),
            "{id}"
        );
    }
    assert!(servers(home.path(), "owl").is_empty());
    assert_eq!(skill_on(home.path(), "owl", "github-issues"), Some(true));
    assert_eq!(skill_on(home.path(), "cat", "github-issues"), Some(false));
    assert!(
        !crate::catalog::enabled_skills(home.path(), "owl")
            .unwrap()
            .iter()
            .any(|s| s["name"] == "github-issues")
    );

    // Filling it in gives it to the bots it was installed for, and Settings
    // never send values back.
    let plugin = call(
        home.path(),
        "alice",
        "hexbot.plugins.configure",
        json!({"kind":"package","id":"github","env":{"GITHUB_TOKEN":"ghp_0123456789"}}),
    )
    .unwrap()["plugin"]
        .clone();
    assert_ne!(plugin["state"], "not_set_up");
    assert_eq!(plugin["server"]["env"][0]["hint"], "…6789");
    assert!(!plugin.to_string().contains("ghp_0123456789"));
    assert_eq!(plugin["bots"], json!(["owl"]));
    assert_eq!(servers(home.path(), "owl"), ["github"]);
    assert!(servers(home.path(), "cat").is_empty());

    // Giving it to Cat instead moves both parts.
    let plugin = call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["cat"]}),
    )
    .unwrap()["plugin"]
        .clone();
    assert_eq!(plugin["bots"], json!(["cat"]));
    assert!(servers(home.path(), "owl").is_empty());
    assert_eq!(skill_on(home.path(), "owl", "github-issues"), Some(false));
    assert_eq!(skill_on(home.path(), "cat", "github-issues"), Some(true));
    // A part left on keeps the package on, so it can always be taken away.
    crate::skills::set_enabled(home.path(), Some("cat"), "github-issues", false).unwrap();
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(row(&list, "packages", "github")["bots"], json!(["cat"]));

    // Parts go with the package.
    let error = connectors::call(
        home.path(),
        "alice",
        "hexbot.connectors.remove_mcp",
        &json!({"name":"github"}),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert!(error.message.contains("Remove the plugin instead"));
    let error = connectors::call(
        home.path(),
        "alice",
        "hexbot.connectors.add_mcp",
        &json!({"name":"github","command":"other"}),
    )
    .await
    .unwrap()
    .unwrap_err();
    assert_eq!(error.code, 4208);
    for (method, p) in [
        ("hexbot.skills.delete", json!({"name":"github-issues"})),
        (
            "hexbot.skills.save",
            json!({"name":"github-issues","content":SKILL}),
        ),
    ] {
        let error = crate::skills::call(home.path(), "alice", method, &p).unwrap_err();
        assert!(
            error.message.contains("plugin github"),
            "{method}: {}",
            error.message
        );
    }
    crate::skills::call(
        home.path(),
        "alice",
        "hexbot.skills.save",
        &json!({"name":"github-issues","content":SKILL,"bot":"owl"}),
    )
    .unwrap();
    let error = crate::skills::call(
        home.path(),
        "alice",
        "hexbot.skills.share",
        &json!({"name":"github-issues","bot":"owl","replace":true}),
    )
    .unwrap_err();
    assert!(error.message.contains("plugin github"), "{}", error.message);
    crate::skills::call(
        home.path(),
        "alice",
        "hexbot.skills.delete",
        &json!({"name":"github-issues","bot":"owl"}),
    )
    .unwrap();

    call(
        home.path(),
        "alice",
        "hexbot.plugins.remove",
        json!({"kind":"package","id":"github"}),
    )
    .unwrap();
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert!(list["packages"].as_array().unwrap().is_empty());
    assert!(servers(home.path(), "cat").is_empty());
    assert_eq!(skill_on(home.path(), "cat", "github-issues"), None);
    // Installed again for every bot, set up this time, it is on for every
    // bot of Alice's.
    let mut again = github();
    again["mcp"]["env"]["GITHUB_TOKEN"] = json!("ghp_0123456789");
    call(home.path(), "alice", "hexbot.plugins.install", again).unwrap();
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&list, "packages", "github")["bots"],
        json!(["cat", "owl"])
    );
    assert!(servers(home.path(), "fox").is_empty());
}

#[test]
fn installs_are_checked_before_anything_is_written() {
    let home = setup();
    let error = |p: Value| {
        call(home.path(), "alice", "hexbot.plugins.install", p)
            .unwrap_err()
            .message
    };
    assert!(error(json!({"name":"Bad Name","skills":[]})).contains("plugin name"));
    assert!(error(json!({"name":"empty"})).contains("MCP server, a skill, or both"));
    assert!(
        error(json!({"name":"old","mcp":{"url":"https://example.com/sse","transport":"sse"}}))
            .contains("SSE")
    );
    assert!(error(json!({"name":"two","skills":[{"name":"a","content":SKILL},{"name":"a","content":SKILL}]})).contains("twice"));
    assert!(
        error(json!({"name":"nobody","skills":[{"name":"a","content":"no frontmatter"}]}))
            .contains("frontmatter")
    );
    // A bundled skill, and a skill a bot wrote for itself, keep their names.
    assert!(
        error(json!({"name":"mine","skills":[{"name":"notion","content":SKILL}]}))
            .contains("notion is a skill built into Hexbot")
    );
    let private = home.path().join("profiles/owl/skills/file-pr");
    fs::create_dir_all(&private).unwrap();
    fs::write(private.join("SKILL.md"), SKILL).unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&listed, "collections", "tstack")["unavailable"],
        json!(["file-pr"])
    );
    assert!(
        error(json!({"name":"style","skills":[{"name":"file-pr","content":SKILL}]}))
            .contains("A skill named file-pr already exists")
    );
    // So does a server a bot keeps in its own profile, even another person's
    // bot: giving the package's server to bots would drop that copy.
    let fox = home.path().join("profiles/fox/config.yaml");
    fs::write(&fox, "mcp_servers:\n  github:\n    command: mine\n").unwrap();
    assert!(error(github()).contains("An MCP server named github already exists"));
    assert!(fs::read_to_string(&fox).unwrap().contains("command: mine"));
    fs::remove_file(&fox).unwrap();
    assert!(!home.path().join("plugins/mine").exists());
    call(home.path(), "alice", "hexbot.plugins.install", github()).unwrap();
    assert!(error(github()).contains("already installed"));
    // Headers carry an HTTP server's token.
    let plugin = call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"linear","mcp":{"url":"https://mcp.linear.app/mcp","headers":{"Authorization":""}}}),
    )
    .unwrap()["plugin"]
        .clone();
    assert_eq!(plugin["state_text"], "Needs Authorization");
    assert_eq!(plugin["server"]["url"], "https://mcp.linear.app/mcp");
}

#[test]
fn a_failed_install_leaves_nothing_behind() {
    let home = setup();
    fs::write(
        home.path().join("profiles/cat/config.yaml"),
        "tools: [unclosed",
    )
    .unwrap();
    assert!(call(home.path(), "alice", "hexbot.plugins.install", github()).is_err());
    assert!(!home.path().join("plugins/github").exists());
    let root = fs::read_to_string(home.path().join("config.yaml")).unwrap_or_default();
    assert!(!root.contains("github"), "{root}");
}

#[test]
fn new_bots_get_packages_for_every_bot_but_not_those_for_some() {
    let home = setup();
    let mut scoped = github();
    scoped["bots"] = json!(["owl", "cat"]);
    scoped["mcp"]["env"]["GITHUB_TOKEN"] = json!("ghp_0123456789");
    call(home.path(), "alice", "hexbot.plugins.install", scoped).unwrap();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"writing","skills":[{"name":"house-style","content":SKILL}]}),
    )
    .unwrap();
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        &json!({"name":"raven","display_name":"Raven"}),
    )
    .unwrap()
    .unwrap();
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    // Installed for the bots there were, even all of them, it stays theirs.
    assert_eq!(
        row(&list, "packages", "github")["bots"],
        json!(["cat", "owl"])
    );
    assert!(servers(home.path(), "raven").is_empty());
    assert_eq!(
        row(&list, "packages", "writing")["bots"],
        json!(["cat", "owl", "raven"])
    );
    // Given to every bot from Settings, later bots get it with its values.
    call(
        home.path(),
        "alice",
        "hexbot.plugins.configure",
        json!({"kind":"package","id":"github","env":{"GITHUB_TOKEN":"ghp_0123456789"}}),
    )
    .unwrap();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["owl","cat","raven"]}),
    )
    .unwrap();
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        &json!({"name":"wren","display_name":"Wren"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(servers(home.path(), "wren"), ["github"]);
    assert_eq!(
        connectors::mcp_servers(home.path(), "wren").unwrap()["github"]["env"]["GITHUB_TOKEN"],
        "ghp_0123456789"
    );
    assert_eq!(skill_on(home.path(), "wren", "github-issues"), Some(true));
}

#[test]
fn a_bot_asking_for_itself_changes_only_itself() {
    let home = setup();
    let mut install = github();
    install["bots"] = json!(["owl"]);
    call(home.path(), "alice", "hexbot.plugins.install", install).unwrap();
    // Its token is still empty, so no other bot can have it yet.
    assert_eq!(
        plugins::set_for_bot(home.path(), "alice", "package", "github", "cat", true)
            .unwrap_err()
            .code,
        4209
    );
    call(
        home.path(),
        "alice",
        "hexbot.plugins.configure",
        json!({"kind":"package","id":"github","env":{"GITHUB_TOKEN":"ghp_0123456789"}}),
    )
    .unwrap();
    // Cat asks for it: Owl keeps it, and the scope gains only Cat, so a bot
    // created later still doesn't get it.
    plugins::set_for_bot(home.path(), "alice", "package", "github", "cat", true).unwrap();
    let list = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&list, "packages", "github")["bots"],
        json!(["cat", "owl"])
    );
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        &json!({"name":"raven","display_name":"Raven"}),
    )
    .unwrap()
    .unwrap();
    assert!(servers(home.path(), "raven").is_empty());
    // A deleted bot leaves the list, so a new bot with its name starts without it.
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.delete",
        &json!({"name":"cat"}),
    )
    .unwrap()
    .unwrap();
    assert!(
        !plugins::find(home.path(), "alice", "package", "github")
            .unwrap()
            .to_string()
            .contains("\"cat\"")
    );
    assert!(
        !fs::read_to_string(home.path().join("plugins/github/plugin.json"))
            .unwrap()
            .contains("cat")
    );
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        &json!({"name":"cat","display_name":"Cat"}),
    )
    .unwrap()
    .unwrap();
    assert!(servers(home.path(), "cat").is_empty());
    // Owl taken away meanwhile, then Cat's change lands: Owl stays off.
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["cat"]}),
    )
    .unwrap();
    plugins::set_for_bot(home.path(), "alice", "package", "github", "cat", true).unwrap();
    assert!(servers(home.path(), "owl").is_empty());
    assert_eq!(servers(home.path(), "cat"), ["github"]);
}

#[test]
fn settings_saved_at_the_same_time_all_keep_their_part() {
    let home = setup();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"api","mcp":{"url":"https://example.com/mcp"}}),
    )
    .unwrap();
    let threads = (0..12)
        .map(|i| {
            let home = home.path().to_path_buf();
            std::thread::spawn(move || {
                plugins::configure(
                    &home,
                    "api",
                    &json!({"headers": {format!("X-{i}"): "value"}}),
                )
                .unwrap()
            })
        })
        .collect::<Vec<_>>();
    for thread in threads {
        thread.join().unwrap();
    }
    let headers =
        crate::common::read_config(home.path()).unwrap()["mcp_servers"]["api"]["headers"].clone();
    assert_eq!(headers.as_object().unwrap().len(), 12, "{headers}");
}

#[test]
fn a_package_whose_server_is_gone_does_not_block_new_bots() {
    let home = setup();
    call(home.path(), "alice", "hexbot.plugins.install", github()).unwrap();
    common::update_config(home.path(), |config| {
        config["mcp_servers"]
            .as_object_mut()
            .unwrap()
            .remove("github");
        Ok(())
    })
    .unwrap();
    crate::catalog::call(
        home.path(),
        "alice",
        "hexbot.bots.create",
        &json!({"name":"raven","display_name":"Raven"}),
    )
    .unwrap()
    .unwrap();
    assert_eq!(skill_on(home.path(), "raven", "github-issues"), Some(true));
    // Its skills still go on and off with it.
    call(
        home.path(),
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["owl"]}),
    )
    .unwrap();
    plugins::set_for_bot(home.path(), "alice", "package", "github", "raven", false).unwrap();
    assert_eq!(skill_on(home.path(), "cat", "github-issues"), Some(false));
    assert_eq!(skill_on(home.path(), "raven", "github-issues"), Some(false));
}

#[test]
fn a_package_of_skills_waiting_for_a_key_is_given_to_nobody_until_set_up() {
    let home = setup();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"notes","skills":[{"name":"notes-sync","content":
            "---\ndescription: Sync notes.\nprerequisites:\n  env_vars: [HEXBOT_TEST_NOTES_KEY]\n---\nBody."}]}),
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    let notes = row(&listed, "packages", "notes");
    assert_eq!(notes["ready"], false);
    assert_eq!(notes["bots"], json!([]));
    assert_eq!(notes["state_text"], "Needs HEXBOT_TEST_NOTES_KEY");
    let give = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"package","id":"notes","bots":bots}),
        )
    };
    // Taken away before setup, it can't be given back until set up.
    give(json!([])).unwrap();
    assert_eq!(give(json!(["owl"])).unwrap_err().code, 4209);
    // The skill itself can't be switched on for a bot either; off still works.
    let skill = |enabled: bool| {
        crate::skills::call(
            home.path(),
            "alice",
            "hexbot.skills.set_for_bot",
            &json!({"name":"notes-sync","bot":"owl","enabled":enabled}),
        )
    };
    assert_eq!(skill(true).unwrap_err().code, 4209);
    skill(false).unwrap();
    fs::write(home.path().join(".env"), "HEXBOT_TEST_NOTES_KEY=value\n").unwrap();
    assert_eq!(
        give(json!(["owl"])).unwrap()["plugin"]["bots"],
        json!(["owl"])
    );
    skill(true).unwrap();
}

#[test]
fn a_package_of_skills_set_up_through_a_bots_own_key_can_be_given_to_that_bot() {
    let home = setup();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"notes","skills":[{"name":"notes-sync","content":
            "---\ndescription: Sync notes.\nprerequisites:\n  env_vars: [HEXBOT_TEST_OWL_NOTES_KEY]\n---\nBody."}]}),
    )
    .unwrap();
    fs::write(
        home.path().join("profiles/owl/.env"),
        "HEXBOT_TEST_OWL_NOTES_KEY=value\n",
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    let notes = row(&listed, "packages", "notes");
    assert_eq!(notes["ready"], false);
    assert_eq!(notes["ready_bots"], json!(["owl"]));
    let give = |bots: Value| {
        call(
            home.path(),
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"package","id":"notes","bots":bots}),
        )
    };
    give(json!([])).unwrap();
    assert_eq!(give(json!(["owl", "cat"])).unwrap_err().code, 4209);
    assert_eq!(
        give(json!(["owl"])).unwrap()["plugin"]["bots"],
        json!(["owl"])
    );
    // A bot asking for itself is checked with its own keys too.
    give(json!([])).unwrap();
    plugins::set_for_bot(home.path(), "alice", "package", "notes", "owl", true).unwrap();
    assert_eq!(
        plugins::set_for_bot(home.path(), "alice", "package", "notes", "cat", true)
            .unwrap_err()
            .code,
        4209
    );
}

#[test]
fn a_package_of_skills_does_not_wait_on_a_server_it_does_not_own() {
    let home = setup();
    // A standalone server that happens to share the package's name.
    common::write_config(
        home.path(),
        &json!({"mcp_servers": {"notes": {"command": "node", "env": {"NOTES_TOKEN": ""}, "bots": []}}}),
    )
    .unwrap();
    call(
        home.path(),
        "alice",
        "hexbot.plugins.install",
        json!({"name":"notes","skills":[{"name":"notes-tips","content":
            "---\ndescription: Notes tips.\n---\nBody."}]}),
    )
    .unwrap();
    let listed = call(home.path(), "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(row(&listed, "packages", "notes")["ready"], true);
    assert!(
        crate::skills::resolve(home.path(), Some("owl"))
            .unwrap()
            .iter()
            .any(|s| s.name == "notes-tips" && s.ready)
    );
}

/// A skill a connector comes with is the bot's while it has that connector,
/// and is listed with the connector, not among the skills.
#[test]
fn a_connector_brings_its_skills_and_takes_them_away() {
    let home = setup();
    let h = home.path();
    let skill = |bot: &str| {
        crate::skills::resolve(h, Some(bot))
            .unwrap()
            .into_iter()
            .find(|s| s.name == "blocked-page-recovery")
            .unwrap()
    };
    // New bots search the web, which needs no key, so they have its skill.
    let owl = skill("owl");
    assert_eq!(owl.connectors, ["web_search"]);
    assert!(owl.enabled, "{:?}", owl.missing);
    assert!(
        crate::catalog::enabled_skills(h, "owl")
            .unwrap()
            .iter()
            .any(|s| s["name"] == "blocked-page-recovery")
    );
    let listed = call(h, "alice", "hexbot.plugins.list", json!({})).unwrap();
    assert_eq!(
        row(&listed, "connectors", "web_search")["skills"][0]["name"],
        "blocked-page-recovery"
    );
    assert_eq!(
        row(&listed, "connectors", "excel")["skills"],
        json!([
            {"name": "microsoft-365", "description": crate::skills::find(h, None, "microsoft-365").unwrap().description, "disabled_globally": false},
            {"name": "xlsx", "description": crate::skills::find(h, None, "xlsx").unwrap().description, "disabled_globally": false}
        ])
    );
    let skills = listed["skills"].as_array().unwrap();
    assert!(
        skills
            .iter()
            .all(|s| s["id"] != "blocked-page-recovery" && s["id"] != "xlsx")
    );
    assert!(skills.iter().any(|s| s["id"] == "pdf"));
    // Notion's skill is the Notion connector's, listed with it.
    assert!(skills.iter().all(|s| s["id"] != "notion"));
    assert_eq!(
        row(&listed, "connectors", "notion")["skills"][0]["name"],
        "notion"
    );

    // Without the connector the skill waits for it, and nothing gives it.
    connectors::switch_toolsets(h, "owl", &["web".into()], false).unwrap();
    let owl = skill("owl");
    assert!(!owl.enabled && owl.enabled_for_bot);
    assert_eq!(
        owl.missing,
        [crate::skills::Requirement::Connector(vec![
            "Web search".into()
        ])]
    );
    assert!(skill("cat").enabled);
    let error = crate::skills::call(
        h,
        "alice",
        "hexbot.skills.set_for_bot",
        &json!({"name": "blocked-page-recovery", "bot": "owl", "enabled": true}),
    )
    .unwrap_err();
    assert_eq!(error.code, 4209);
    assert!(
        error.message.contains("comes with Web search"),
        "{}",
        error.message
    );
    // Excel isn't connected, so no bot has its skills.
    assert!(!skill_on_ready(h, "cat", "xlsx"));

    // Turned back on, the skill comes back with it.
    connectors::switch_toolsets(h, "owl", &["web".into()], true).unwrap();
    assert!(skill("owl").enabled);
}

fn skill_on_ready(home: &Path, bot: &str, name: &str) -> bool {
    crate::skills::resolve(home, Some(bot))
        .unwrap()
        .into_iter()
        .any(|s| s.name == name && s.enabled)
}

/// Nobody adds a skill under a built-in skill's name: not the user, a bot,
/// nor a package. A bot's delete only turns a built-in skill off for it.
#[tokio::test]
async fn built_in_skill_names_stay_hexbots() {
    let home = setup();
    let h = home.path();
    for args in [
        json!({"name": "pdf", "content": SKILL}),
        json!({"name": "pdf", "content": SKILL, "bot": "owl"}),
    ] {
        let error = crate::skills::call(h, "alice", "hexbot.skills.save", &args).unwrap_err();
        assert!(
            error.message.contains("pdf is a skill built into Hexbot"),
            "{}",
            error.message
        );
    }
    db::open(h)
        .unwrap()
        .execute(
            "INSERT INTO sections(id,bot,owner_id) VALUES ('owl-chat','owl','alice')",
            [],
        )
        .unwrap();
    crate::runtime_store::open(h)
        .unwrap()
        .execute(
            "INSERT INTO native_sessions(stored_id,owner,bot,prompt) VALUES ('owl-chat','alice','owl','frozen')",
            [],
        )
        .unwrap();
    let manage = |operation: Value| {
        let h = h.to_path_buf();
        async move {
            crate::native_product_tools::call(
                &h,
                "alice",
                "owl",
                "owl-chat",
                "skill_manage",
                &json!({"operations": [operation]}),
            )
            .await
            .unwrap()
        }
    };
    for operation in [
        json!({"name": "pdf", "action": "patch", "old_string": "PDF", "new_string": "Mine"}),
        json!({"name": "skill-creator", "action": "write_file", "file_path": "extra.md", "file_content": "x"}),
    ] {
        let error = manage(operation).await.unwrap_err();
        assert!(
            error.message.contains("built into Hexbot"),
            "{}",
            error.message
        );
    }
    assert!(!h.join("profiles/owl/skills").exists());
    manage(json!({"name": "pdf", "action": "delete"}))
        .await
        .unwrap();
    assert_eq!(skill_on(h, "owl", "pdf"), Some(false));
    assert_eq!(skill_on(h, "cat", "pdf"), Some(true));
    // A skill of the user's own is still theirs to add and delete; adding
    // never replaces one of the same name.
    let add = json!({"name": "house-style", "content": SKILL, "create": true});
    crate::skills::call(h, "alice", "hexbot.skills.save", &add).unwrap();
    let error = crate::skills::call(h, "alice", "hexbot.skills.save", &add).unwrap_err();
    assert!(
        error
            .message
            .contains("A skill named house-style already exists"),
        "{}",
        error.message
    );
    crate::skills::call(
        h,
        "alice",
        "hexbot.skills.delete",
        &json!({"name": "house-style"}),
    )
    .unwrap();
}

#[test]
fn two_accounts_at_one_mcp_url_keep_separate_credentials_and_grants() {
    let home = setup();
    let home = home.path();
    for (name, key, bot) in [
        ("work", "work-secret", "owl"),
        ("personal", "other-secret", "cat"),
    ] {
        let params = json!({"name": name, "bots": [], "mcp": {
            "url":"https://example.com/mcp", "headers":{"Authorization":key}
        }});
        let result = call(home, "alice", "hexbot.plugins.install", params).unwrap();
        assert_eq!(result["plugin"]["bots"], json!([]));
        assert_eq!(result["plugin"]["state_text"], "Configured");
        assert!(!result.to_string().contains(key));
        call(
            home,
            "alice",
            "hexbot.plugins.set_bots",
            json!({"kind":"package","id":name,"bots":[bot]}),
        )
        .unwrap();
    }
    assert_eq!(servers(home, "owl"), ["work"]);
    assert_eq!(servers(home, "cat"), ["personal"]);
    let credentials = |bot, name: &str| {
        connectors::mcp_servers(home, bot).unwrap()[name]["headers"]["Authorization"].clone()
    };
    assert_eq!(credentials("owl", "work"), "work-secret");
    assert_eq!(credentials("cat", "personal"), "other-secret");
    call(
        home,
        "alice",
        "hexbot.plugins.remove",
        json!({"kind":"package","id":"work"}),
    )
    .unwrap();
    assert!(servers(home, "owl").is_empty());
    assert_eq!(credentials("cat", "personal"), "other-secret");
}

fn duplicate(home: &Path, p: Value) -> crate::Result<Value> {
    crate::catalog::call(home, "alice", "hexbot.bots.duplicate", &p).unwrap()
}

/// What a copy takes along, and what stays the bot's own.
#[tokio::test]
async fn a_copy_keeps_the_soul_and_leaves_out_the_life() {
    let home = setup();
    let h = home.path();
    let owl = h.join("profiles/owl");
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","display_name":"Owl","title":"Researcher","persona":"You are Owl. You read slowly.","provider":"openai","model":"gpt-x","reasoning_effort":"high","approval_mode":"off","dream_enabled":false,"tools":["files","scheduling"],"memory_char_limit":900}),
    )
    .unwrap()
    .unwrap();
    fs::create_dir_all(owl.join("skills/own/reading")).unwrap();
    fs::write(
        owl.join("skills/own/reading/SKILL.md"),
        "---\nname: reading\ndescription: How to read\n---\nSlowly\n",
    )
    .unwrap();
    skill(h, "off-for-owl", "");
    crate::skills::set_enabled(h, Some("owl"), "off-for-owl", false).unwrap();
    fs::create_dir_all(owl.join("memories/notes")).unwrap();
    fs::write(owl.join("memories/MEMORY.md"), "Alice's secret").unwrap();
    fs::write(owl.join("memories/notes/2026-01-01.md"), "Alice's day").unwrap();
    fs::write(owl.join("HEARTBEAT.md"), "- check Alice's mail").unwrap();
    fs::write(owl.join(".env"), "OWN_KEY=secret").unwrap();
    crate::catalog::chat_section(h, "alice", "owl").unwrap();
    crate::runtime_store::open(h)
        .unwrap()
        .execute(
            "INSERT INTO native_jobs VALUES('job','alice','owl','{}')",
            [],
        )
        .unwrap();

    let made = duplicate(h, json!({"bot":"owl","name":"Night Owl"})).unwrap();
    let copy = &made["bot"];
    assert_eq!(copy["name"], "night-owl");
    assert_eq!(copy["display_name"], "Night Owl");
    for (key, value) in [
        ("title", json!("Researcher")),
        ("persona", json!("You are Night Owl. You read slowly.")),
        ("provider", json!("openai")),
        ("model", json!("gpt-x")),
        ("reasoning_effort", json!("high")),
        ("dream_enabled", json!(false)),
        ("tools", json!(["files", "scheduling"])),
        ("memory_char_limit", json!(900)),
        // Bypass is never copied.
        ("approval_mode", json!("inherit")),
        ("primary", json!(false)),
    ] {
        assert_eq!(copy[key], value, "{key}");
    }
    let skills = copy["skills"].as_array().unwrap();
    assert!(skills.iter().any(|s| s == "reading"), "{skills:?}");
    assert!(!skills.iter().any(|s| s == "off-for-owl"));
    // Its own copy: changing one leaves the other.
    let dir = h.join("profiles/night-owl");
    assert!(dir.join("skills/own/reading/SKILL.md").is_file());
    // Nothing in the new profile holds what the bot lived through.
    let mut left = vec![dir.clone()];
    while let Some(path) = left.pop() {
        for entry in fs::read_dir(path).unwrap() {
            let path = entry.unwrap().path();
            if path.is_dir() {
                left.push(path);
                continue;
            }
            let text = String::from_utf8_lossy(&fs::read(&path).unwrap()).into_owned();
            assert!(
                !text.contains("Alice's") && !text.contains("OWN_KEY"),
                "{path:?}"
            );
        }
    }
    assert_eq!(made["section"]["bot"], "night-owl");
    assert_eq!(copy["sections_total"], 1);
    let jobs: i64 = crate::runtime_store::open(h)
        .unwrap()
        .query_row(
            "SELECT COUNT(*) FROM native_jobs WHERE bot='night-owl'",
            [],
            |r| r.get(0),
        )
        .unwrap();
    assert_eq!(jobs, 0);

    // The same name again gets its own handle; someone else's bot is not found.
    let again = duplicate(h, json!({"bot":"owl","name":"Night Owl"})).unwrap();
    assert_eq!(again["bot"]["name"], "night-owl-2");
    assert_eq!(
        duplicate(h, json!({"bot":"fox","name":"Mine"}))
            .unwrap_err()
            .code,
        4302
    );
    assert!(duplicate(h, json!({"bot":"owl","name":"  "})).is_err());
    // Only a plain introduction is renamed.
    fs::write(owl.join("SOUL.md"), "You are Owl-only.").unwrap();
    let odd = duplicate(h, json!({"bot":"owl","name":"Odd"})).unwrap();
    assert_eq!(odd["bot"]["persona"], "You are Owl-only.");
    // An emptied soul is copied as it is.
    fs::write(owl.join("SOUL.md"), "").unwrap();
    crate::catalog::call(
        h,
        "alice",
        "hexbot.bots.update",
        &json!({"name":"owl","title":"T".repeat(400),"soul_char_limit":500}),
    )
    .unwrap()
    .unwrap();
    let plain = duplicate(h, json!({"bot":"owl","name":"貓頭鷹"})).unwrap();
    assert_eq!(plain["bot"]["name"], "bot");
    assert_eq!(plain["bot"]["persona"], "");
}

#[tokio::test]
async fn a_copy_reaches_accounts_only_when_asked() {
    let home = setup();
    let h = home.path();
    for server in ["files", "other"] {
        add_mcp(h, json!({"name":server,"command":"node"})).await;
    }
    call(
        h,
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"connector","id":"mcp:files","bots":["owl"]}),
    )
    .unwrap();
    // Saved in the daemon's config, so a new bot would start with it.
    common::update_config(h, |config| {
        config["tools"]["enabled_toolsets"] = json!(["file", "skills", "gmail"]);
        Ok(())
    })
    .unwrap();
    connectors::set_toolsets(h, "owl", "phone_calendar", true).unwrap();
    // Owl's own GitHub account, not the daemon's; and Notion is off for
    // everyone for now.
    common::atomic_write(
        &h.join(".env"),
        b"HEXBOT_GITHUB_TOKEN=mine\nNOTION_API_KEY=n\n",
    )
    .unwrap();
    common::atomic_write(&h.join("profiles/owl/.env"), b"HEXBOT_GITHUB_TOKEN=work\n").unwrap();
    for id in ["github", "notion"] {
        connectors::set_enabled(h, "owl", id, true).unwrap();
    }
    crate::skills::set_enabled(h, None, "notion", false).unwrap();
    // A server that signs in with that token would use the daemon's account.
    add_mcp(
        h,
        json!({"name":"work","command":"node","env":{"TOKEN":"${HEXBOT_GITHUB_TOKEN}"}}),
    )
    .await;
    connectors::set_enabled(h, "owl", "mcp:work", true).unwrap();

    // Given to every bot, later ones too, and owl keeps to the bots' computer.
    let mut package = github();
    package["mcp"]["env"]["GITHUB_TOKEN"] = json!("ghp_0123456789");
    call(h, "alice", "hexbot.plugins.install", package).unwrap();
    // Given to owl only.
    call(
        h,
        "alice",
        "hexbot.plugins.install",
        json!({"name":"writing","bots":["owl"],"skills":[{"name":"house-style","content":SKILL}]}),
    )
    .unwrap();
    call(
        h,
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["owl","cat"]}),
    )
    .unwrap();
    common::update_config(h, |config| {
        config["computers"] =
            json!({"defaults":{"host_terminal":true},"host":{"terminal":[]},"vm":{"terminal":["owl"]}});
        Ok(())
    })
    .unwrap();

    let shy = duplicate(h, json!({"bot":"owl","name":"Shy"})).unwrap();
    assert_eq!(shy["bot"]["name"], "shy");
    assert!(servers(h, "shy").is_empty());
    assert_eq!(skill_on(h, "shy", "github-issues"), Some(false));
    assert_eq!(skill_on(h, "shy", "house-style"), Some(true));
    assert!(!crate::machines::has(h, "shy", "host", "terminal").unwrap());
    for id in ["gmail", "phone_calendar", "notion", "github"] {
        assert!(!connectors::enabled(h, "shy", id).unwrap(), "{id}");
    }

    let twin = duplicate(h, json!({"bot":"owl","name":"Twin","plugins":true})).unwrap();
    assert_eq!(twin["bot"]["name"], "twin");
    assert_eq!(skill_on(h, "twin", "house-style"), Some(true));
    assert_eq!(servers(h, "twin"), ["files", "github"]);
    assert!(connectors::enabled(h, "twin", "gmail").unwrap());
    assert!(!connectors::enabled(h, "twin", "github").unwrap());
    crate::skills::set_enabled(h, None, "notion", true).unwrap();
    assert!(connectors::enabled(h, "twin", "notion").unwrap());
    assert!(!connectors::enabled(h, "shy", "notion").unwrap());
    // A device answers to the bot it was shared with.
    assert!(!connectors::enabled(h, "twin", "phone_calendar").unwrap());
    assert_eq!(servers(h, "owl"), ["files", "github", "work"]);

    // What a profile from an earlier build withholds stays withheld.
    for bot in ["owl", "cat"] {
        assert!(servers(h, bot).contains(&"github".into()));
        common::update_config(&h.join("profiles").join(bot), |config| {
            config["mcp_servers"] = json!({"github":{"disabled":true}});
            Ok(())
        })
        .unwrap();
        duplicate(h, json!({"bot":"owl","name":"Third","plugins":true})).unwrap();
        assert!(!servers(h, bot).contains(&"github".into()), "{bot}");
    }
    assert_eq!(servers(h, "third-2"), ["files"]);

    // Taking the package from another bot gives them no part they lack.
    call(
        h,
        "alice",
        "hexbot.plugins.set_bots",
        json!({"kind":"package","id":"github","bots":["owl","third-2"]}),
    )
    .unwrap();
    for bot in ["owl", "third-2"] {
        assert_eq!(skill_on(h, bot, "github-issues"), Some(true), "{bot}");
        assert!(!servers(h, bot).contains(&"github".into()), "{bot}");
    }
}

#[test]
fn the_primary_bot_has_no_copy() {
    let home = setup();
    db::open(home.path())
        .unwrap()
        .execute("UPDATE bots SET is_primary=1 WHERE name='owl'", [])
        .unwrap();
    let error = duplicate(home.path(), json!({"bot":"owl","name":"Second"})).unwrap_err();
    assert_eq!(error.code, 4214);
}

#[cfg(unix)]
#[test]
fn a_copy_that_fails_leaves_no_bot() {
    let home = setup();
    let h = home.path();
    // Never the default: that is the real ~/Hexbot.
    let (folder, elsewhere) = (tempfile::tempdir().unwrap(), tempfile::tempdir().unwrap());
    let workspace = folder.path();
    std::os::unix::fs::symlink(elsewhere.path(), workspace.join("Shared")).unwrap();
    db::open(h)
        .unwrap()
        .execute(
            "INSERT OR REPLACE INTO settings(key,value) VALUES('workspace_dir',?)",
            [json!(workspace).to_string()],
        )
        .unwrap();
    common::update_config(h, |config| {
        config["computers"] = json!({"defaults":{"host_terminal":true},"host":{"terminal":["owl"]},"vm":{"off":true}});
        Ok(())
    })
    .unwrap();
    let error = duplicate(h, json!({"bot":"owl","name":"Second"})).unwrap_err();
    assert!(error.message.contains("without links"), "{}", error.message);
    let left: i64 = db::open(h)
        .unwrap()
        .query_row("SELECT COUNT(*) FROM bots WHERE name='second'", [], |r| {
            r.get(0)
        })
        .unwrap();
    assert_eq!(left, 0);
}
