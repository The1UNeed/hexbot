//! Shared skill discovery, grants, library writes and migration.
use crate::{Error, Result, catalog, common, db};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeMap, HashMap},
    fs,
    path::{Component, Path, PathBuf},
    sync::{Mutex, OnceLock, RwLock},
};

pub(crate) static LOCK: RwLock<()> = RwLock::new(());

pub(crate) fn relative(value: &str) -> Result<PathBuf> {
    let path = Path::new(value);
    if value.is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|c| !matches!(c, Component::Normal(_)))
        || value.contains('\\')
    {
        return Err(Error::new(
            4202,
            "path must stay inside the skill directory",
        ));
    }
    Ok(path.to_path_buf())
}
/// `root` is trusted and may itself be a symlink (a linked `HEXBOT_HOME`).
pub(crate) fn safe_path(root: &Path, path: &Path) -> Result<()> {
    let relative = path
        .strip_prefix(root)
        .map_err(|_| Error::new(4202, "path is outside the bot directory"))?;
    let mut cursor = root.to_path_buf();
    for part in relative.components() {
        if !matches!(part, Component::Normal(_)) {
            return Err(Error::new(4202, "invalid skill path"));
        }
        cursor.push(part);
        if fs::symlink_metadata(&cursor).is_ok_and(|m| m.file_type().is_symlink()) {
            return Err(Error::new(4202, "skill paths must not contain symlinks"));
        }
    }
    Ok(())
}
pub(crate) fn frontmatter(content: &str) -> (Value, String) {
    let normalized = content.replace("\r\n", "\n");
    let source = normalized.trim_start_matches('\u{feff}');
    if let Some(rest) = source.strip_prefix("---\n")
        && let Some((yaml, body)) = rest.split_once("\n---")
    {
        return (
            serde_yaml::from_str(yaml).unwrap_or_else(|_| json!({})),
            body.trim_start().to_owned(),
        );
    }
    (json!({}), source.to_owned())
}
pub(crate) fn walk_files(root: &Path, path: &Path, out: &mut Vec<PathBuf>) -> Result<()> {
    // Here `root` is a skill directory, never the home, so it must be real.
    if fs::symlink_metadata(root).is_ok_and(|m| m.file_type().is_symlink()) {
        return Err(Error::new(4202, "skill paths must not contain symlinks"));
    }
    safe_path(root, path)?;
    if !path.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(path)? {
        let entry = entry?;
        let kind = entry.file_type()?;
        if kind.is_symlink() {
            return Err(Error::new(4202, "skill paths must not contain symlinks"));
        }
        if kind.is_dir() {
            walk_files(root, &entry.path(), out)?
        } else if kind.is_file() {
            out.push(entry.path());
            if out.len() > 2000 {
                return Err(Error::new(4202, "skill contains too many files"));
            }
        }
    }
    Ok(())
}
pub(crate) fn copy_tree(source: &Path, dest: &Path) -> Result<()> {
    let mut files = vec![];
    walk_files(source, source, &mut files)?;
    fs::create_dir_all(dest)?;
    for path in files {
        if fs::metadata(&path)?.len() > 8 * 1024 * 1024 {
            return Err(Error::new(4202, "skill file exceeds 8 MiB"));
        }
        let target = dest.join(path.strip_prefix(source).unwrap());
        fs::create_dir_all(target.parent().unwrap())?;
        fs::copy(path, target)?;
    }
    Ok(())
}
pub(crate) fn valid_skill_name(name: &str) -> Result<()> {
    if name.is_empty()
        || name.len() > 64
        || !name
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-' || c == '_')
    {
        return Err(Error::new(
            4202,
            "skill name must use lowercase letters, digits, hyphens or underscores, up to 64 characters",
        ));
    }
    Ok(())
}
pub(crate) fn valid_skill_content(content: &str) -> Result<()> {
    if content.len() > 2 * 1024 * 1024 {
        return Err(Error::new(4202, "skill content exceeds 2 MiB"));
    }
    let (meta, body) = frontmatter(content);
    if meta["description"].as_str().unwrap_or("").trim().is_empty() || body.trim().is_empty() {
        return Err(Error::new(
            4200,
            "SKILL.md needs YAML frontmatter with a description and a Markdown body",
        ));
    }
    Ok(())
}
#[derive(Clone, Debug, Serialize)]
pub struct Skill {
    pub name: String,
    pub description: String,
    pub category: Option<String>,
    pub source: String,
    /// The plugin package the skill came with, if any (`plugins.rs`).
    pub plugin: Option<String>,
    /// The connectors a bundled skill comes with (`skills` in
    /// `connectors.json`). A bot has it only while it has one of them.
    pub connectors: Vec<String>,
    pub path: PathBuf,
    pub enabled_for_bot: bool,
    pub disabled_globally: bool,
    /// Whether everything the skill declares it needs is on this computer.
    pub ready: bool,
    /// What is missing, in the order the skill declares it.
    pub missing: Vec<Requirement>,
    /// Switched on and ready: what bots see. Also read by the web client.
    pub enabled: bool,
    #[serde(skip)]
    needs: Vec<Requirement>,
}

/// Something a skill's frontmatter says it needs: `platforms`, and
/// `prerequisites` `commands` and `env_vars`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(tag = "kind", content = "name", rename_all = "snake_case")]
pub enum Requirement {
    Platform(Vec<String>),
    Command(String),
    Env(String),
    /// One of these connectors on for the bot, by name: the skill comes with them.
    Connector(Vec<String>),
}

fn requirements(meta: &Value) -> Vec<Requirement> {
    let list = |value: &Value| -> Vec<String> {
        match value {
            Value::String(s) => vec![s.clone()],
            Value::Array(items) => items
                .iter()
                .filter_map(|v| v.as_str().or_else(|| v["name"].as_str()))
                .map(str::to_owned)
                .collect(),
            _ => vec![],
        }
    };
    let mut needs = vec![];
    let platforms = list(&meta["platforms"]);
    if !platforms.is_empty() {
        needs.push(Requirement::Platform(platforms));
    }
    needs.extend(
        list(&meta["prerequisites"]["commands"])
            .into_iter()
            .map(Requirement::Command),
    );
    needs.extend(
        list(&meta["prerequisites"]["env_vars"])
            .into_iter()
            .map(Requirement::Env),
    );
    needs
}

/// The platform names skills use for this computer.
fn this_platform() -> &'static str {
    match std::env::consts::OS {
        "macos" => "macos",
        "windows" => "windows",
        _ => "linux",
    }
}

fn met(need: &Requirement, env: &BTreeMap<String, String>) -> bool {
    match need {
        Requirement::Platform(names) => names.iter().any(|n| n == this_platform()),
        Requirement::Command(name) => crate::native_tools::on_path(name).is_some(),
        Requirement::Env(name) => {
            env.get(name).is_some_and(|v| !v.is_empty())
                || std::env::var(name).is_ok_and(|v| !v.is_empty())
        }
        // Checked per bot in `resolve_discovered`, never declared.
        Requirement::Connector(_) => true,
    }
}

/// Each bundled skill a connector comes with, and those connectors as
/// `(id, name)`, from `skills` in `connectors.json`.
fn bindings() -> &'static BTreeMap<String, Vec<(String, String)>> {
    static BINDINGS: OnceLock<BTreeMap<String, Vec<(String, String)>>> = OnceLock::new();
    BINDINGS.get_or_init(|| {
        let mut out: BTreeMap<String, Vec<(String, String)>> = BTreeMap::new();
        for spec in crate::connectors::catalog() {
            for skill in spec["skills"].as_array().into_iter().flatten() {
                out.entry(skill.as_str().unwrap_or("").to_owned())
                    .or_default()
                    .push((
                        spec["id"].as_str().unwrap_or("").to_owned(),
                        spec["name"].as_str().unwrap_or("").to_owned(),
                    ));
            }
        }
        out
    })
}

/// The bundled skills a connector's catalog entry comes with: its `skills`,
/// or the skill a skill-backed connector such as Notion is.
pub(crate) fn of_connector(spec: &Value) -> Vec<String> {
    spec["skills"]
        .as_array()
        .into_iter()
        .flatten()
        .chain(spec.get("skill"))
        .filter_map(Value::as_str)
        .map(str::to_owned)
        .collect()
}

/// The names of the skills that come with Hexbot. Nobody adds a skill under
/// one of them: not the user, a bot, nor a package.
pub(crate) fn bundled_names() -> Result<std::collections::BTreeSet<String>> {
    let root = bundled_root();
    let mut found = BTreeMap::new();
    discover(&root, &root, "bundled", &mut found)?;
    Ok(found.into_keys().collect())
}

/// Private skills also reserve a name when installing a shared package.
/// The caller holds the skills lock.
pub(crate) fn private_names_unlocked(home: &Path) -> Result<std::collections::BTreeSet<String>> {
    let mut found = BTreeMap::new();
    for bot in crate::connectors::names(home)? {
        let root = catalog::profile(home, &bot)?.join("skills");
        safe_path(home, &root)?;
        discover(&root, &root, "bot", &mut found)?;
    }
    Ok(found.into_keys().collect())
}

/// Why a skill can't be added under a bundled skill's name.
pub(crate) fn built_in(name: &str) -> Error {
    Error::new(
        4208,
        format!("{name} is a skill built into Hexbot. Use another name."),
    )
}

/// Why a skill that is not ready can't be given to a bot: the connector it
/// comes with, or what it needs on this computer.
pub(crate) fn not_ready(skill: &Skill) -> Error {
    match skill.missing.iter().find_map(|need| match need {
        Requirement::Connector(names) => Some(names),
        _ => None,
    }) {
        Some(names) => Error::new(
            4209,
            format!(
                "{} comes with {}. Turn that on for the bot instead.",
                skill.name,
                names.join(" or ")
            ),
        ),
        None => crate::connectors::not_set_up(&skill.name),
    }
}

fn bundled_root() -> PathBuf {
    let path = std::env::var_os("HEXBOT_BUNDLED_SKILLS")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../skills"));
    path.canonicalize().unwrap_or(path)
}

/// A skill file's description and needs, as of its size and modified time.
type Described = (u64, Option<std::time::SystemTime>, String, Vec<Requirement>);

/// What a SKILL.md says it does and needs. Each file is read and parsed again
/// only once its size or modified time changes; every bot list and prompt
/// otherwise reparsed all of them. Discovery still walks the folders, so a
/// skill added or removed shows at once.
fn described(main: &Path) -> Result<(String, Vec<Requirement>)> {
    static DESCRIBED: OnceLock<Mutex<HashMap<PathBuf, Described>>> = OnceLock::new();
    let cache = DESCRIBED.get_or_init(Default::default);
    let stamp = fs::symlink_metadata(main)
        .ok()
        .filter(|meta| meta.is_file())
        .map(|meta| (meta.len(), meta.modified().ok()));
    if let Some((len, modified)) = stamp
        && let Some((_, _, description, needs)) = cache
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(main)
            .filter(|held| (held.0, held.1) == (len, modified))
    {
        return Ok((description.clone(), needs.clone()));
    }
    // Refuses anything but a regular file, as before.
    let content = common::read_regular_text(main, 2 * 1024 * 1024)?;
    let (meta, body) = frontmatter(&content);
    let description = meta["description"]
        .as_str()
        .or_else(|| {
            body.lines()
                .find(|s| !s.trim().is_empty() && !s.trim_start().starts_with('#'))
        })
        .unwrap_or("")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(1000)
        .collect::<String>();
    let needs = requirements(&meta);
    // As Git does with racy files: a file changed in the last moments could
    // change again within its timestamp's resolution, so it is not kept.
    let settled = |modified: Option<std::time::SystemTime>| {
        modified
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|age| age >= std::time::Duration::from_secs(2))
    };
    if let Some((len, modified)) = stamp.filter(|(_, modified)| settled(*modified)) {
        cache.lock().unwrap_or_else(|e| e.into_inner()).insert(
            main.to_path_buf(),
            (len, modified, description.clone(), needs.clone()),
        );
    }
    Ok((description, needs))
}

fn discover(
    root: &Path,
    path: &Path,
    source: &str,
    out: &mut BTreeMap<String, Skill>,
) -> Result<()> {
    safe_path(root, path)?;
    if !path.exists() {
        return Ok(());
    }
    let main = path.join("SKILL.md");
    safe_path(root, &main)?;
    if main.is_file() && path != root {
        let name = path.file_name().unwrap().to_string_lossy().into_owned();
        let (description, needs) = described(&main)?;
        let category = path
            .parent()
            .unwrap()
            .strip_prefix(root)
            .unwrap()
            .to_string_lossy();
        out.insert(
            name.clone(),
            Skill {
                name,
                description,
                category: (!category.is_empty()).then(|| category.into_owned()),
                source: source.into(),
                plugin: None,
                connectors: vec![],
                path: main,
                enabled_for_bot: true,
                disabled_globally: false,
                ready: true,
                missing: vec![],
                enabled: true,
                needs,
            },
        );
        return Ok(());
    }
    let mut entries = fs::read_dir(path)?.collect::<std::io::Result<Vec<_>>>()?;
    entries.sort_by_key(|e| e.file_name());
    for entry in entries {
        if entry.file_name().to_string_lossy().starts_with('.') {
            continue;
        }
        // Never follow a symlink into another bot or outside the library.
        if entry.file_type()?.is_dir() {
            discover(root, &entry.path(), source, out)?;
        }
    }
    Ok(())
}

fn is_disabled(config: &Value, name: &str) -> bool {
    config["skills"]["disabled"]
        .as_array()
        .into_iter()
        .flatten()
        .any(|v| v.as_str().is_some_and(|v| v.eq_ignore_ascii_case(name)))
}

/// Whether a bundled skill is on for `bot`: neither the bot nor the daemon
/// switched it off. What `resolve` decides for a bundled skill, without
/// walking every skill folder, for paths that run on every tool list.
pub(crate) fn bundled_on(home: &Path, bot: &str, name: &str) -> Result<bool> {
    let profile = catalog::profile(home, bot)?;
    Ok(!is_disabled(&common::read_config_cached(&profile)?, name)
        && !is_disabled(&common::read_config_cached(home)?, name))
}

pub(crate) fn read_lock() -> Result<std::sync::RwLockReadGuard<'static, ()>> {
    LOCK.read()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))
}

pub fn resolve(home: &Path, bot: Option<&str>) -> Result<Vec<Skill>> {
    let _guard = read_lock()?;
    resolve_unlocked(home, bot)
}

/// A roster shares discovery only for this read; grants and private skills
/// are still resolved separately for every bot.
pub(crate) fn resolve_for_bots<'a>(
    home: &Path,
    bots: impl IntoIterator<Item = &'a str>,
) -> Result<Vec<Vec<Skill>>> {
    let mut bots = bots.into_iter().peekable();
    if bots.peek().is_none() {
        return Ok(vec![]);
    }
    let _guard = read_lock()?;
    let shared = discover_shared(home, &bundled_root())?;
    bots.map(|bot| resolve_discovered(home, Some(bot), shared.clone()))
        .collect()
}

// Caller holds either side of LOCK through discovery and any body reads.
pub(crate) fn resolve_unlocked(home: &Path, bot: Option<&str>) -> Result<Vec<Skill>> {
    resolve_with(home, bot, &bundled_root())
}
fn resolve_with(home: &Path, bot: Option<&str>, bundled: &Path) -> Result<Vec<Skill>> {
    resolve_discovered(home, bot, discover_shared(home, bundled)?)
}
fn discover_shared(home: &Path, bundled: &Path) -> Result<BTreeMap<String, Skill>> {
    let mut found = BTreeMap::new();
    discover(bundled, bundled, "bundled", &mut found)?;
    for skill in found.values_mut() {
        if let Some(connectors) = bindings().get(&skill.name) {
            skill.connectors = connectors.iter().map(|(id, _)| id.clone()).collect();
        }
    }
    // A package's skills sit under its name, like a category of their own.
    for plugin in crate::plugins::package_names(home)? {
        let root = crate::plugins::packages_root(home)
            .join(&plugin)
            .join("skills");
        safe_path(home, &root)?;
        let mut packaged = BTreeMap::new();
        discover(&root, &root, "plugin", &mut packaged)?;
        for mut skill in packaged.into_values() {
            skill.category = Some(plugin.clone());
            skill.plugin = Some(plugin.clone());
            put_over(&mut found, skill);
        }
    }
    let library = home.join("skills");
    safe_path(home, &library)?;
    discover_over(&library, "library", &mut found)?;
    Ok(found)
}
/// Discovers `root` over what is found already: its skills replace earlier
/// ones of the same name, except a bundled skill, which nothing replaces.
fn discover_over(root: &Path, source: &str, found: &mut BTreeMap<String, Skill>) -> Result<()> {
    let mut more = BTreeMap::new();
    discover(root, root, source, &mut more)?;
    for skill in more.into_values() {
        put_over(found, skill);
    }
    Ok(())
}
fn put_over(found: &mut BTreeMap<String, Skill>, skill: Skill) {
    // Copies from before names were reserved were renamed by `migrate`; one
    // made since by hand is left out rather than hiding Hexbot's own.
    if found.get(&skill.name).is_none_or(|s| s.source != "bundled") {
        found.insert(skill.name.clone(), skill);
    }
}
fn resolve_discovered(
    home: &Path,
    bot: Option<&str>,
    mut found: BTreeMap<String, Skill>,
) -> Result<Vec<Skill>> {
    // The connectors the bot has, for the skills that come with them.
    let given = match bot {
        Some(bot) if found.values().any(|s| !s.connectors.is_empty()) => {
            Some(crate::connectors::with_skills(home, bot)?)
        }
        _ => None,
    };
    let (config, env) = if let Some(bot) = bot {
        let profile = catalog::profile(home, bot)?;
        let root = profile.join("skills");
        safe_path(home, &root)?;
        discover_over(&root, "bot", &mut found)?;
        safe_path(home, &profile.join("config.yaml"))?;
        (
            common::read_config(&profile)?,
            crate::connectors::profile_credentials(home, &profile)?,
        )
    } else {
        (
            json!({}),
            crate::connectors::profile_credentials(home, home)?,
        )
    };
    safe_path(home, &home.join("config.yaml"))?;
    let global = common::read_config(home)?;
    for skill in found.values_mut() {
        skill.disabled_globally = is_disabled(&global, &skill.name);
        skill.enabled_for_bot = !is_disabled(&config, &skill.name);
        skill.missing = skill
            .needs
            .iter()
            .filter(|need| !met(need, &env))
            .cloned()
            .collect();
        // A connector's skill waits for the bot to have that connector.
        if let Some(given) = &given
            && !skill.connectors.is_empty()
            && !skill.connectors.iter().any(|id| given.contains(id))
        {
            let names = bindings()
                .get(&skill.name)
                .into_iter()
                .flatten()
                .map(|(_, name)| name.clone())
                .collect();
            skill.missing.insert(0, Requirement::Connector(names));
        }
        // A package's skills explain its server, so they wait for the values
        // the server was added without.
        if let Some(plugin) = &skill.plugin
            && global["mcp_servers"][plugin]["plugin"] == plugin.as_str()
        {
            skill.missing.extend(
                crate::connectors::missing_values(&global["mcp_servers"][plugin])
                    .into_iter()
                    .map(Requirement::Env),
            );
            if crate::mcp_oauth::needed(home, plugin, &global["mcp_servers"][plugin]) {
                skill
                    .missing
                    .push(Requirement::Connector(vec![plugin.clone()]));
            }
        }
        skill.ready = skill.missing.is_empty();
        skill.enabled = skill.enabled_for_bot && !skill.disabled_globally && skill.ready;
    }
    Ok(found.into_values().collect())
}

pub fn find(home: &Path, bot: Option<&str>, name: &str) -> Result<Skill> {
    let _guard = read_lock()?;
    find_unlocked(home, bot, name)
}
pub(crate) fn find_unlocked(home: &Path, bot: Option<&str>, name: &str) -> Result<Skill> {
    valid_skill_name(name)?;
    resolve_unlocked(home, bot)?
        .into_iter()
        .find(|s| s.name == name)
        .ok_or_else(|| Error::new(4205, format!("skill not found: {name}")))
}
pub fn find_enabled(home: &Path, bot: &str, name: &str) -> Result<Skill> {
    let _guard = read_lock()?;
    find_enabled_unlocked(home, bot, name)
}
pub(crate) fn find_enabled_unlocked(home: &Path, bot: &str, name: &str) -> Result<Skill> {
    let skill = find_unlocked(home, Some(bot), name)?;
    if !skill.enabled {
        return Err(Error::new(4302, format!("skill is disabled: {name}")));
    }
    Ok(skill)
}

pub fn read_body(home: &Path, bot: &str, name: &str) -> Result<String> {
    let _guard = read_lock()?;
    let skill = find_enabled_unlocked(home, bot, name)?;
    common::read_regular_text(&skill.path, 2 * 1024 * 1024)
}

pub fn set_enabled(home: &Path, bot: Option<&str>, name: &str, enabled: bool) -> Result<()> {
    set_many(home, bot, &[name.to_owned()], enabled)
}

/// A collection changes all its skills in one config write per bot.
pub(crate) fn set_many(
    home: &Path,
    bot: Option<&str>,
    names: &[String],
    enabled: bool,
) -> Result<()> {
    if names.is_empty() {
        return Ok(());
    }
    let root = bot
        .map(|bot| catalog::profile(home, bot))
        .transpose()?
        .unwrap_or_else(|| home.to_path_buf());
    safe_path(home, &root.join("config.yaml"))?;
    let writer = common::config_writer()?;
    let mut config = common::read_config(&root)?;
    let mut disabled = config["skills"]["disabled"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    disabled.retain(|v| {
        !v.as_str()
            .is_some_and(|v| names.iter().any(|n| v.eq_ignore_ascii_case(n)))
    });
    if !enabled {
        disabled.extend(names.iter().map(|name| json!(name)));
    }
    if !config["skills"].is_object() {
        config["skills"] = json!({});
    }
    config["skills"]["disabled"] = json!(disabled);
    writer.write(&root, &config)
}

/// All human writes to the shared library pass this boundary.
fn library_writer(home: &Path, caller: &str) -> Result<()> {
    common::user(home, caller).map(drop)
}

fn skill_content(skill: &Skill) -> Result<Value> {
    let dir = skill.path.parent().unwrap();
    let mut files = vec![];
    walk_files(dir, dir, &mut files)?;
    let mut files = files
        .into_iter()
        .map(|p| p.strip_prefix(dir).unwrap().to_string_lossy().into_owned())
        .collect::<Vec<_>>();
    files.sort();
    Ok(
        json!({"name":skill.name,"source":skill.source,"category":skill.category,
        "content":common::read_regular_text(&skill.path, 2 * 1024 * 1024)?,"files":files}),
    )
}

pub(crate) fn destination(root: &Path, name: &str, category: Option<&str>) -> Result<PathBuf> {
    let dir = if let Some(category) = category.filter(|v| !v.is_empty()) {
        let category = relative(category)?;
        if category
            .components()
            .any(|part| part.as_os_str().to_string_lossy().starts_with('.'))
        {
            return Err(Error::new(4202, "skill categories must not be hidden"));
        }
        root.join(category).join(name)
    } else {
        root.join(name)
    };
    validate_destination(root, &dir)?;
    Ok(dir)
}

pub(crate) fn validate_destination(root: &Path, dir: &Path) -> Result<()> {
    safe_path(root, dir)?;
    // A skill cannot contain another skill, or replace a category containing skills.
    let mut parent = dir.parent();
    while let Some(path) = parent {
        if path == root {
            break;
        }
        if path.join("SKILL.md").exists() {
            return Err(Error::new(4202, "category is inside another skill"));
        }
        parent = path.parent();
    }
    if dir.exists() && !dir.join("SKILL.md").is_file() {
        return Err(Error::new(4202, "skill path is an existing category"));
    }
    if dir.exists() {
        let mut files = vec![];
        walk_files(root, dir, &mut files)?;
        if files.iter().any(|path| {
            path.file_name().is_some_and(|n| n == "SKILL.md") && path.parent() != Some(dir)
        }) {
            return Err(Error::new(4202, "skills must not contain other skills"));
        }
    }
    Ok(())
}

fn save(home: &Path, bot: Option<&str>, p: &Value) -> Result<Skill> {
    let name = common::required(p, "name")?;
    valid_skill_name(name)?;
    let content = common::required(p, "content")?;
    valid_skill_content(content)?;
    let existing = resolve_unlocked(home, bot)?
        .into_iter()
        .find(|s| s.name == name);
    // A library copy would replace the packaged skill, and the package would
    // no longer give or remove it.
    if bot.is_none()
        && let Some(plugin) = existing.as_ref().and_then(|s| s.plugin.as_ref())
    {
        return Err(Error::new(
            4208,
            format!("The skill {name} comes with the plugin {plugin}. Use another name."),
        ));
    }
    let root = bot
        .map(|b| catalog::profile(home, b))
        .transpose()?
        .unwrap_or_else(|| home.to_path_buf())
        .join("skills");
    safe_path(home, &root)?;
    if existing.as_ref().is_some_and(|s| s.source == "bundled") {
        return Err(built_in(name));
    }
    // Adding a skill never replaces one: only an edit does.
    if p["create"] == true && existing.is_some() {
        return Err(Error::new(
            4208,
            format!("A skill named {name} already exists. Use another name."),
        ));
    }
    let category = match p.get("category") {
        Some(v) => Some(
            v.as_str()
                .ok_or_else(|| Error::new(4202, "category must be a string"))?,
        ),
        None => existing.as_ref().and_then(|s| s.category.as_deref()),
    };
    let dest = destination(&root, name, category)?;
    fs::create_dir_all(&root)?;
    let stage = tempfile::tempdir_in(&root)?;
    let work = stage.path().join("work");
    if let Some(skill) = &existing {
        copy_tree(skill.path.parent().unwrap(), &work)?;
    } else {
        fs::create_dir(&work)?;
    }
    fs::write(work.join("SKILL.md"), content)?;
    validate_destination(stage.path(), &work)?;
    let old = existing
        .as_ref()
        .filter(|s| s.path.starts_with(&root))
        .map(|s| s.path.parent().unwrap());
    let backup = stage.path().join("backup");
    fs::create_dir_all(dest.parent().unwrap())?;
    if let Some(old) = old {
        fs::rename(old, &backup)?;
    }
    if let Err(error) = fs::rename(&work, &dest) {
        if let Some(old) = old {
            fs::rename(&backup, old)?;
        }
        return Err(error.into());
    }
    find_unlocked(home, bot, name)
}

fn share(home: &Path, bot: &str, name: &str, replace: bool) -> Result<Skill> {
    let skill = find_unlocked(home, Some(bot), name)?;
    if skill.source != "bot" {
        return Err(Error::new(4202, "only a private skill can be shared"));
    }
    let library = resolve_unlocked(home, None)?
        .into_iter()
        .find(|s| s.name == name);
    // Like a save, a share can't take a packaged skill's name.
    if let Some(plugin) = library.as_ref().and_then(|s| s.plugin.as_ref()) {
        return Err(Error::new(
            4208,
            format!("The skill {name} comes with the plugin {plugin}. Use another name."),
        ));
    }
    if library.as_ref().is_some_and(|s| s.source == "bundled") {
        return Err(built_in(name));
    }
    if library.is_some() && !replace {
        return Err(Error::new(
            4208,
            "skill already exists in the library; use replace to overwrite it",
        ));
    }
    let root = home.join("skills");
    let dest = match library.as_ref().filter(|s| s.source == "library") {
        Some(skill) => skill.path.parent().unwrap().to_path_buf(),
        None => destination(&root, name, skill.category.as_deref())?,
    };
    safe_path(home, &dest)?;
    let source = skill.path.parent().unwrap();
    let mut files = vec![];
    walk_files(source, source, &mut files)?;
    fs::create_dir_all(&root)?;
    let stage = tempfile::tempdir_in(&root)?;
    let backup = stage.path().join("backup");
    fs::create_dir_all(dest.parent().unwrap())?;
    let had_dest = dest.exists();
    if had_dest {
        fs::rename(&dest, &backup)?;
    }
    if let Err(error) = fs::rename(source, &dest) {
        if had_dest {
            fs::rename(&backup, &dest)?;
        }
        return Err(error.into());
    }
    find_unlocked(home, None, name)
}

pub fn call(home: &Path, caller: &str, method: &str, p: &Value) -> Result<Value> {
    common::user(home, caller)?;
    let bot = match p.get("bot") {
        Some(value) => Some(
            value
                .as_str()
                .filter(|s| !s.is_empty())
                .ok_or_else(|| Error::new(4202, "bot must be a name"))?,
        ),
        None => None,
    };
    if method == "hexbot.skills.share" {
        library_writer(home, caller)?;
        common::bot_owner(home, caller, common::required(p, "bot")?)?;
    } else if let Some(bot) = bot {
        common::bot_owner(home, caller, bot)?;
    }
    if matches!(method, "skills.list" | "hexbot.skills.list") {
        return Ok(json!({"skills":resolve(home, bot)?}));
    }
    let name = common::required(p, "name")?;
    valid_skill_name(name)?;
    if method == "hexbot.skills.get" {
        let _guard = read_lock()?;
        return skill_content(&find_unlocked(home, bot, name)?);
    }
    let _guard = LOCK
        .write()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
    match method {
        "hexbot.skills.save" => {
            if bot.is_none() {
                library_writer(home, caller)?;
            }
            let bots_disabled = match p.get("bots_disabled") {
                Some(v) => {
                    if bot.is_some() {
                        return Err(Error::new(
                            4202,
                            "bots_disabled is only valid for library saves",
                        ));
                    }
                    let values = v.as_array().ok_or_else(|| {
                        Error::new(4202, "bots_disabled must be a list of bot names")
                    })?;
                    let mut bots = vec![];
                    for value in values {
                        let b = value.as_str().ok_or_else(|| {
                            Error::new(4202, "bots_disabled must contain bot names")
                        })?;
                        common::bot_owner(home, caller, b)?;
                        let root = catalog::profile(home, b)?;
                        safe_path(home, &root.join("config.yaml"))?;
                        common::read_config(&root)?;
                        bots.push(b);
                    }
                    bots
                }
                None => vec![],
            };
            // Off for a bot is kept by name, so it would turn off that bot's
            // own skill of this name too.
            if !bots_disabled.is_empty() {
                let shared = discover_shared(home, &bundled_root())?;
                for b in &bots_disabled {
                    if resolve_discovered(home, Some(b), shared.clone())?
                        .iter()
                        // Off for a bot ignores case, so the names are compared the same way.
                        .any(|s| s.name.eq_ignore_ascii_case(name) && s.source == "bot")
                    {
                        return Err(Error::new(
                            4208,
                            format!(
                                "{b} already has a skill of its own named {name}. Use another name."
                            ),
                        ));
                    }
                }
            }
            let skill = save(home, bot, p)?;
            for bot in bots_disabled {
                set_enabled(home, Some(bot), name, false)?;
            }
            Ok(json!({"skill":skill}))
        }
        "hexbot.skills.delete" => {
            if bot.is_none() {
                library_writer(home, caller)?;
            }
            let skill = find_unlocked(home, bot, name)?;
            if bot.is_some() && skill.source != "bot" {
                return Err(Error::new(
                    4202,
                    "only a private skill can be deleted for a bot; use set_for_bot to turn off a library skill",
                ));
            }
            if skill.source == "bundled" {
                return Err(Error::new(
                    4202,
                    "Bundled skills can be turned off, not deleted.",
                ));
            }
            if let Some(plugin) = &skill.plugin {
                return Err(Error::new(
                    4202,
                    format!(
                        "This skill comes with the plugin {plugin}. Remove the plugin instead."
                    ),
                ));
            }
            let dir = skill.path.parent().unwrap();
            safe_path(home, dir)?;
            fs::remove_dir_all(dir)?;
            Ok(json!({"deleted":true}))
        }
        "hexbot.skills.share" => {
            let bot = common::required(p, "bot")?;
            let replace = match p.get("replace") {
                Some(v) => v
                    .as_bool()
                    .ok_or_else(|| Error::new(4202, "replace must be a boolean"))?,
                None => false,
            };
            Ok(json!({"skill":share(home, bot, name, replace)?}))
        }
        "hexbot.skills.set_global" | "hexbot.skills.set_for_bot" => {
            let target = if method == "hexbot.skills.set_global" {
                library_writer(home, caller)?;
                if bot.is_some() {
                    return Err(Error::new(4202, "set_global does not accept bot"));
                }
                None
            } else {
                Some(common::required(p, "bot")?)
            };
            let enabled = p["enabled"]
                .as_bool()
                .ok_or_else(|| Error::new(4202, "enabled must be a boolean"))?;
            let skill = find_unlocked(home, target, name)?;
            // Giving a skill to a bot waits for what it needs; taking it away does not.
            if target.is_some() && enabled && !skill.ready {
                return Err(not_ready(&skill));
            }
            set_enabled(home, target, name, enabled)?;
            Ok(json!({"skill":find_unlocked(home, target, name)?}))
        }
        _ => Err(Error::new(-32601, "method not found")),
    }
}

// Same framing as scripts/desktop/skill-history.mjs. Non-dot symlinks and
// special files are never deduplicated; empty directories do not affect hashes.
fn fingerprint(dir: &Path) -> Result<Option<String>> {
    fn collect(dir: &Path, files: &mut Vec<PathBuf>) -> Result<bool> {
        for entry in fs::read_dir(dir)? {
            let entry = entry?;
            if entry.file_name().to_string_lossy().starts_with('.') {
                continue;
            }
            let kind = entry.file_type()?;
            if kind.is_dir() {
                if !collect(&entry.path(), files)? {
                    return Ok(false);
                }
            } else if kind.is_file() {
                files.push(entry.path());
            } else {
                return Ok(false);
            }
        }
        Ok(true)
    }
    let mut files = vec![];
    if !collect(dir, &mut files)? {
        return Ok(None);
    }
    let mut paths = vec![];
    for file in files {
        let Some(parts) = file
            .strip_prefix(dir)
            .unwrap()
            .components()
            .map(|part| part.as_os_str().to_str())
            .collect::<Option<Vec<_>>>()
        else {
            return Ok(None);
        };
        paths.push((parts.join("/"), file));
    }
    // PathBuf orders components, which differs from path bytes for a.txt vs a/b.
    paths.sort_by(|a, b| a.0.cmp(&b.0));
    let mut hash = Sha256::new();
    for (path, file) in paths {
        #[cfg(unix)]
        let executable = {
            use std::os::unix::fs::PermissionsExt;
            fs::metadata(&file)?.permissions().mode() & 0o111 != 0
        };
        #[cfg(not(unix))]
        let executable = false;
        let bytes = fs::read(&file)?;
        hash.update(format!(
            "{path}\0{}\0{}\0",
            u8::from(executable),
            bytes.len()
        ));
        hash.update(bytes);
    }
    Ok(Some(format!("{:x}", hash.finalize())))
}

// Seeding never copied dotfiles, so one inside a copy was written by the user
// or a bot, and the copy is kept.
fn has_hidden(dir: &Path) -> Result<bool> {
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if entry.file_name().to_string_lossy().starts_with('.')
            || (entry.file_type()?.is_dir() && has_hidden(&entry.path())?)
        {
            return Ok(true);
        }
    }
    Ok(false)
}

fn deduplicate(
    dir: &Path,
    bundled_dir: &Path,
    history: &BTreeMap<String, Vec<String>>,
) -> Result<()> {
    let metadata = match fs::symlink_metadata(dir) {
        Ok(metadata) => metadata,
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(error) => return Err(error.into()),
    };
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Ok(());
    }
    if dir.join("SKILL.md").exists() {
        if let Some(hashes) = dir
            .file_name()
            .and_then(|n| n.to_str())
            .and_then(|n| history.get(n))
            && let Some(hash) = fingerprint(dir)?
            && hashes.contains(&hash)
            && !has_hidden(dir)?
        {
            fs::remove_dir_all(dir)?;
        }
        return Ok(());
    }
    for entry in fs::read_dir(dir)? {
        let entry = entry?;
        if !entry.file_name().to_string_lossy().starts_with('.') {
            deduplicate(&entry.path(), &bundled_dir.join(entry.file_name()), history)?;
        }
    }
    let entries = fs::read_dir(dir)?.collect::<std::io::Result<Vec<_>>>()?;
    if entries.len() == 1
        && entries[0].file_name() == "DESCRIPTION.md"
        && entries[0].file_type()?.is_file()
    {
        let bundled = bundled_dir.join("DESCRIPTION.md");
        if fs::symlink_metadata(&bundled).is_ok_and(|m| m.file_type().is_file())
            && fs::read(entries[0].path())? == fs::read(bundled)?
        {
            fs::remove_file(entries[0].path())?;
        }
    }
    if fs::read_dir(dir)?.next().is_none() {
        fs::remove_dir(dir)?;
    }
    Ok(())
}

/// Called under the database migration lock. Mark only a completed pass; a
/// crash can safely rerun it because only known bundled copies are removed.
pub(crate) fn migrate(home: &Path) -> Result<()> {
    migrate_with(home, &bundled_root())
}
fn migrate_with(home: &Path, bundled: &Path) -> Result<()> {
    let _guard = LOCK
        .write()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
    let conn = db::open(home)?;
    // Profile copies went first. Installs from before the native daemon also
    // seeded every bundled skill into the library, where an unchanged copy
    // hides each newer bundled version, so the library has its own pass.
    let (profiles_key, library_key) = ("migration:shared-skills-v1", "migration:library-skills-v1");
    // Bundled names became reserved: a copy under one would be hidden. Bump
    // the key when a release bundles a new name (v2: github), so a skill an
    // install already has under it is renamed too; names renamed before are
    // no longer bundled, so the pass is safe to run again.
    let names_key = "migration:bundled-names-v2";
    let done = |key: &str| -> Result<bool> {
        Ok(conn.query_row(
            "SELECT EXISTS(SELECT 1 FROM settings WHERE key=?)",
            [key],
            |r| r.get(0),
        )?)
    };
    let (profiles_done, library_done) = (done(profiles_key)?, done(library_key)?);
    let names_done = done(names_key)?;
    if (profiles_done && library_done && names_done) || !bundled.is_dir() {
        return Ok(());
    }
    let mut bundles = BTreeMap::new();
    discover(bundled, bundled, "bundled", &mut bundles)?;
    let mut history: BTreeMap<String, Vec<String>> = match fs::read(bundled.join(".history.json")) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| Error::new(5200, e.to_string()))?,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => BTreeMap::new(),
        Err(e) => return Err(e.into()),
    };
    for (name, skill) in &bundles {
        if let Some(hash) = fingerprint(skill.path.parent().unwrap())? {
            history.entry(name.clone()).or_default().push(hash);
        }
    }
    if !profiles_done {
        let profiles = home.join("profiles");
        safe_path(home, &profiles)?;
        if profiles.exists() {
            for profile in fs::read_dir(&profiles)? {
                let profile = profile?;
                if !profile.file_type()?.is_dir() {
                    continue;
                }
                let root = profile.path().join("skills");
                deduplicate(&root, bundled, &history)?;
            }
        }
        conn.execute(
            "INSERT INTO settings(key,value) VALUES (?, 'true')",
            [profiles_key],
        )?;
    }
    if !library_done {
        let library = home.join("skills");
        safe_path(home, &library)?;
        deduplicate(&library, bundled, &history)?;
        conn.execute(
            "INSERT INTO settings(key,value) VALUES (?, 'true')",
            [library_key],
        )?;
    }
    if !names_done {
        let mut profiles = vec![];
        let dir = home.join("profiles");
        if dir.is_dir() {
            for profile in fs::read_dir(&dir)? {
                let profile = profile?;
                if profile.file_type()?.is_dir() {
                    profiles.push(profile.path());
                }
            }
        }
        // A library or package skill's switches are in the daemon's config
        // and every bot's; a bot's own skill's, in the daemon's and that bot's.
        let mut every = vec![home.to_path_buf()];
        every.extend(profiles.iter().cloned());
        let mut owners = vec![(home.to_path_buf(), every.clone())];
        for plugin in crate::plugins::package_names(home)? {
            owners.push((
                crate::plugins::packages_root(home).join(plugin),
                every.clone(),
            ));
        }
        owners.extend(
            profiles
                .iter()
                .map(|profile| (profile.clone(), vec![home.to_path_buf(), profile.clone()])),
        );
        // A new name is free everywhere a skill could be found, and switched
        // off nowhere, so it never hides another skill or starts off.
        let mut taken = bundles
            .keys()
            .cloned()
            .collect::<std::collections::BTreeSet<_>>();
        for (owner, _) in &owners {
            let mut found = BTreeMap::new();
            let root = owner.join("skills");
            safe_path(home, &root)?;
            discover(&root, &root, "copy", &mut found)?;
            taken.extend(found.into_keys());
        }
        for config in &every {
            safe_path(home, &config.join("config.yaml"))?;
            taken.extend(
                common::read_config(config)?["skills"]["disabled"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|v| v.as_str().map(str::to_lowercase)),
            );
        }
        // A package keeps its renamed skills, so it still gives and takes
        // them away.
        // A bot's copy overrode the shared copy of its name, the library's
        // or else a package's; it takes that copy's new name, so it still does.
        let mut shared_names = BTreeMap::new();
        let none = BTreeMap::new();
        for (owner, configs) in &owners {
            let root = owner.join("skills");
            let bot = owner.starts_with(home.join("profiles"));
            let mapped = if bot { &shared_names } else { &none };
            let renamed = keep_under_own_names(home, &root, &bundles, &mut taken, mapped, configs)?;
            if !bot {
                // The library comes first, and its copy won over a package's.
                for (old, own) in renamed {
                    shared_names.entry(old).or_insert(own);
                }
            }
        }
        conn.execute(
            "INSERT INTO settings(key,value) VALUES (?, 'true')",
            [names_key],
        )?;
    }
    Ok(())
}

/// Renames each skill in `root` that has a bundled skill's name, which the
/// bundled one now always takes, to `<name>-own`, so the user's or bot's
/// edits stay reachable. The new name is switched off in `configs` wherever
/// the old one was, before the rename, so a stop part way never turns a skill
/// on: the next run picks the same name and finishes. Returns old to new.
fn keep_under_own_names(
    home: &Path,
    root: &Path,
    bundles: &BTreeMap<String, Skill>,
    taken: &mut std::collections::BTreeSet<String>,
    library: &BTreeMap<String, String>,
    configs: &[PathBuf],
) -> Result<BTreeMap<String, String>> {
    let mut renamed = BTreeMap::new();
    if !root.is_dir() {
        return Ok(renamed);
    }
    let mut found = BTreeMap::new();
    discover(root, root, "copy", &mut found)?;
    for (name, skill) in &found {
        if !bundles.contains_key(name) {
            continue;
        }
        let dir = skill.path.parent().unwrap();
        let own = match library.get(name).filter(|own| !found.contains_key(*own)) {
            Some(own) => own.clone(),
            None => {
                // Still a valid name: at most 64 characters with its suffix.
                let base: String = name.chars().take(54).collect();
                let mut own = format!("{base}-own");
                let mut n = 1;
                while taken.contains(&own) || dir.with_file_name(&own).exists() {
                    n += 1;
                    own = format!("{base}-own-{n}");
                }
                own
            }
        };
        for config in configs {
            keep_switched_off(home, config, name, &own)?;
        }
        fs::rename(dir, dir.with_file_name(&own))?;
        taken.insert(own.clone());
        renamed.insert(name.clone(), own);
    }
    Ok(renamed)
}

/// A renamed skill stays off wherever its old name was switched off, which
/// stays for the bundled skill of that name. For a connector's own skill
/// (Notion's, GitHub's) that keeps the connector off where the user had
/// switched the name off: the migration never turns anything on.
fn keep_switched_off(home: &Path, dir: &Path, old: &str, own: &str) -> Result<()> {
    safe_path(home, &dir.join("config.yaml"))?;
    let writer = common::config_writer()?;
    let mut config = common::read_config(dir)?;
    if !is_disabled(&config, old) || is_disabled(&config, own) {
        return Ok(());
    }
    let mut disabled = config["skills"]["disabled"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    disabled.push(json!(own));
    config["skills"]["disabled"] = json!(disabled);
    writer.write(dir, &config)
}

#[cfg(test)]
mod tests {
    use super::*;
    fn put(root: &Path, name: &str, body: &str) -> PathBuf {
        let dir = root.join(name);
        fs::create_dir_all(&dir).unwrap();
        fs::write(
            dir.join("SKILL.md"),
            format!("---\ndescription: {body}\n---\n{body}"),
        )
        .unwrap();
        dir
    }
    #[test]
    fn an_edited_skill_reads_again_even_at_the_same_size() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        let dir = put(&h.join("skills"), "work/edited", "first");
        let file = dir.join("SKILL.md");
        let age = |seconds| {
            fs::File::options()
                .write(true)
                .open(&file)
                .unwrap()
                .set_modified(
                    std::time::SystemTime::now() - std::time::Duration::from_secs(seconds),
                )
                .unwrap()
        };
        let description = || {
            resolve(h, None)
                .unwrap()
                .into_iter()
                .find(|skill| skill.name == "edited")
                .unwrap()
                .description
        };
        // Old enough to be kept, then read from what was kept.
        age(60);
        assert_eq!(description(), "first");
        assert_eq!(description(), "first");
        // The same length, a later time: read again.
        put(&h.join("skills"), "work/edited", "fixed");
        age(30);
        assert_eq!(description(), "fixed");
        // Changed just now, within a timestamp's resolution: never kept.
        put(&h.join("skills"), "work/edited", "newer");
        assert_eq!(description(), "newer");
        put(&h.join("skills"), "work/edited", "later");
        assert_eq!(description(), "later");
    }
    #[test]
    fn roster_discovery_matches_individual_reads_and_refreshes_between_calls() {
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        db::migrate(h).unwrap();
        let package = h.join("plugins/test-package");
        put(&package.join("skills"), "work/packaged", "packaged");
        put(&package.join("skills"), "work/overridden", "packaged");
        fs::write(package.join("plugin.json"), "{}").unwrap();
        put(&h.join("skills"), "work/overridden", "library");
        put(
            &h.join("profiles/owl/skills"),
            "private/overridden",
            "private",
        );
        put(
            &h.join("profiles/owl/skills"),
            "private/owl-only",
            "owl only",
        );
        let needs_env = put(&h.join("skills"), "work/needs-env", "needs env");
        fs::write(
            needs_env.join("SKILL.md"),
            "---\ndescription: Needs a profile credential.\nprerequisites:\n  env_vars: [HEXBOT_ROSTER_TEST_CREDENTIAL]\n---\nBody.\n",
        )
        .unwrap();
        fs::write(
            h.join("profiles/owl/.env"),
            "HEXBOT_ROSTER_TEST_CREDENTIAL=fixture\n",
        )
        .unwrap();
        set_enabled(h, Some("fox"), "packaged", false).unwrap();
        set_enabled(h, None, "owl-only", false).unwrap();
        let check = || {
            let roster = resolve_for_bots(h, ["owl", "fox"]).unwrap();
            for (bot, skills) in ["owl", "fox"].into_iter().zip(&roster) {
                assert_eq!(
                    serde_json::to_vec(skills).unwrap(),
                    serde_json::to_vec(&resolve(h, Some(bot)).unwrap()).unwrap(),
                    "{bot}"
                );
            }
            roster
        };
        let roster = check();
        let find =
            |index: usize, name: &str| roster[index].iter().find(|s| s.name == name).unwrap();
        assert_eq!(find(0, "overridden").source, "bot");
        assert_eq!(find(1, "overridden").source, "library");
        assert_eq!(find(0, "packaged").plugin.as_deref(), Some("test-package"));
        assert!(find(0, "packaged").enabled);
        assert!(!find(1, "packaged").enabled_for_bot);
        assert!(find(0, "owl-only").disabled_globally);
        assert!(!roster[1].iter().any(|s| s.name == "owl-only"));
        assert!(find(0, "needs-env").ready);
        assert!(!find(1, "needs-env").ready);
        assert!(roster[0].iter().any(|s| s.source == "bundled"));
        put(&h.join("skills"), "work/added-later", "new");
        set_enabled(h, Some("fox"), "packaged", true).unwrap();
        let refreshed = check();
        assert!(refreshed[1].iter().any(|s| s.name == "added-later"));
        assert!(
            refreshed[1]
                .iter()
                .find(|s| s.name == "packaged")
                .unwrap()
                .enabled
        );
    }

    #[test]
    fn precedence_grants_and_private_visibility() {
        let home = tempfile::tempdir().unwrap();
        let bundled = tempfile::tempdir().unwrap();
        put(bundled.path(), "work/guide", "bundled");
        put(&home.path().join("skills"), "writing/notes", "library");
        let private = put(
            &home.path().join("profiles/owl/skills"),
            "personal/notes",
            "private",
        );
        let read_named = |bot, name: &str| {
            resolve_with(home.path(), bot, bundled.path())
                .unwrap()
                .into_iter()
                .find(|s| s.name == name)
                .unwrap()
        };
        let read = |bot| read_named(bot, "notes");
        assert_eq!(read(None).source, "library");
        assert_eq!(read(Some("fox")).description, "library");
        let skill = read(Some("owl"));
        assert_eq!(skill.source, "bot");
        assert_eq!(skill.description, "private");
        assert_eq!(skill.category.as_deref(), Some("personal"));
        set_enabled(home.path(), Some("owl"), "notes", false).unwrap();
        assert!(!read(Some("owl")).enabled_for_bot);
        assert!(read(Some("fox")).enabled_for_bot);
        set_enabled(home.path(), None, "notes", false).unwrap();
        set_enabled(home.path(), Some("owl"), "notes", true).unwrap();
        assert!(read(Some("owl")).disabled_globally);
        assert!(read(Some("owl")).enabled_for_bot);
        assert!(!read(Some("owl")).enabled);
        assert!(!read(None).enabled);
        set_enabled(home.path(), None, "notes", true).unwrap();
        assert!(read(Some("owl")).enabled_for_bot);
        fs::remove_dir_all(private).unwrap();
        assert_eq!(read(Some("owl")).source, "library");
        // Nothing replaces a bundled skill, not a copy made by hand.
        put(&home.path().join("skills"), "writing/guide", "library");
        put(
            &home.path().join("profiles/owl/skills"),
            "personal/guide",
            "private",
        );
        assert_eq!(read_named(None, "guide").source, "bundled");
        assert_eq!(read_named(Some("owl"), "guide").description, "bundled");
    }
    #[test]
    fn migration_removes_only_identical_directories_once() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        db::open(home.path())
            .unwrap()
            .execute(
                "DELETE FROM settings WHERE key='migration:shared-skills-v1'",
                [],
            )
            .unwrap();
        let bundled = tempfile::tempdir().unwrap();
        let private = home.path().join("profiles/owl/skills");
        for name in ["same", "body", "support", "extra"] {
            let bundle = put(bundled.path(), &format!("work/{name}"), "original");
            fs::create_dir(bundle.join("scripts")).unwrap();
            fs::write(bundle.join("scripts/run.py"), "print(1)").unwrap();
            copy_tree(&bundle, &private.join("work").join(name)).unwrap();
        }
        fs::write(private.join("work/body/SKILL.md"), "changed").unwrap();
        fs::write(private.join("work/support/scripts/run.py"), "print(2)").unwrap();
        fs::write(private.join("work/extra/.note"), "keep").unwrap();
        set_enabled(home.path(), Some("owl"), "same", false).unwrap();
        let config = fs::read(home.path().join("profiles/owl/config.yaml")).unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(!private.join("work/same").exists());
        assert!(private.join("work/extra/.note").is_file());
        for name in ["body", "support", "extra"] {
            assert!(private.join("work").join(name).is_dir());
        }
        assert_eq!(
            config,
            fs::read(home.path().join("profiles/owl/config.yaml")).unwrap()
        );
        assert!(
            !resolve_with(home.path(), Some("owl"), bundled.path())
                .unwrap()
                .into_iter()
                .find(|s| s.name == "same")
                .unwrap()
                .enabled
        );
        copy_tree(
            &bundled.path().join("work/same"),
            &private.join("work/same"),
        )
        .unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(
            private.join("work/same").exists(),
            "completed migration is not rerun"
        );
    }
    #[cfg(unix)]
    #[test]
    fn a_symlinked_home_migrates_and_resolves() {
        let dir = tempfile::tempdir().unwrap();
        fs::create_dir(dir.path().join("real")).unwrap();
        let home = dir.path().join("home");
        std::os::unix::fs::symlink(dir.path().join("real"), &home).unwrap();
        let bundled = tempfile::tempdir().unwrap();
        put(bundled.path(), "work/same", "body");
        db::migrate(&home).unwrap();
        migrate_with(&home, bundled.path()).unwrap();
        assert!(
            resolve_with(&home, None, bundled.path())
                .unwrap()
                .iter()
                .any(|s| s.name == "same")
        );
    }
    #[test]
    fn fingerprints_match_manifest_and_ignore_only_dotfiles_and_non_exec_permissions() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("SKILL.md"), "body").unwrap();
        assert_eq!(
            fingerprint(dir.path()).unwrap().unwrap(),
            "58689cdc43326993f597c831b4497c78b5af37e37d42f59796bcba1a489d91e4"
        );
        fs::write(dir.path().join("a.txt"), "sibling").unwrap();
        fs::create_dir(dir.path().join("a")).unwrap();
        fs::write(dir.path().join("a/b"), "nested").unwrap();
        assert_eq!(
            fingerprint(dir.path()).unwrap().unwrap(),
            "9ffb1ec9d346ae7a634e29f97b901607127543b617ea843d9e3623dafa919f8e"
        );
        let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../skills");
        let history: BTreeMap<String, Vec<String>> =
            serde_json::from_slice(&fs::read(root.join(".history.json")).unwrap()).unwrap();
        let mut found = BTreeMap::new();
        discover(&root, &root, "bundled", &mut found).unwrap();
        assert!(!found.contains_key(".history.json"));
        for (name, skill) in found {
            assert!(
                history[&name]
                    .contains(&fingerprint(skill.path.parent().unwrap()).unwrap().unwrap()),
                "regenerate history for {name}"
            );
        }
    }

    #[test]
    fn library_copies_seeded_before_the_native_daemon_stop_hiding_bundled_skills() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        // The profile pass ran on an earlier version; the library pass is new.
        db::open(home.path())
            .unwrap()
            .execute(
                "DELETE FROM settings WHERE key IN ('migration:library-skills-v1','migration:bundled-names-v2')",
                [],
            )
            .unwrap();
        let bundled = tempfile::tempdir().unwrap();
        let library = home.path().join("skills");
        let old = put(bundled.path(), "desk/computer-use", "old version");
        let old_hash = fingerprint(&old).unwrap().unwrap();
        copy_tree(&old, &library.join("desk/computer-use")).unwrap();
        put(bundled.path(), "desk/computer-use", "new version");
        put(bundled.path(), "desk/notion", "new version");
        put(&library, "desk/notion", "user edited");
        put(&library, "mine/own", "written by the user");
        fs::write(library.join(".bundled_manifest"), "computer-use:0").unwrap();
        fs::write(
            bundled.path().join(".history.json"),
            json!({"computer-use":[old_hash]}).to_string(),
        )
        .unwrap();
        // A bot's edited copy of a bundled skill is kept under its own name too.
        let private = put(
            &home.path().join("profiles/owl/skills"),
            "desk/notion",
            "bot edited",
        );
        // Switched off before, the copies stay off under their new names.
        set_enabled(home.path(), None, "notion", false).unwrap();
        set_enabled(home.path(), Some("fox"), "notion", false).unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        let disabled =
            |dir: &Path, name: &str| is_disabled(&common::read_config(dir).unwrap(), name);
        assert!(disabled(home.path(), "notion") && disabled(home.path(), "notion-own"));
        let fox = home.path().join("profiles/fox");
        assert!(disabled(&fox, "notion") && disabled(&fox, "notion-own"));
        assert!(!disabled(&home.path().join("profiles/owl"), "notion-own"));
        assert!(!library.join("desk/computer-use").exists());
        assert!(!library.join("desk/notion").exists());
        assert!(library.join("desk/notion-own/SKILL.md").is_file());
        assert!(!private.exists());
        assert!(
            home.path()
                .join("profiles/owl/skills/desk/notion-own/SKILL.md")
                .is_file()
        );
        assert!(library.join("mine/own/SKILL.md").is_file());
        let skills = resolve_with(home.path(), None, bundled.path()).unwrap();
        let source = |name: &str| {
            skills
                .iter()
                .find(|s| s.name == name)
                .unwrap()
                .source
                .clone()
        };
        assert_eq!(source("computer-use"), "bundled");
        assert_eq!(source("notion"), "bundled");
        assert_eq!(source("notion-own"), "library");
        assert_eq!(source("own"), "library");
        copy_tree(&old, &library.join("desk/computer-use")).unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(
            library.join("desk/computer-use").exists(),
            "completed migration is not rerun"
        );
    }
    #[test]
    fn a_newly_bundled_name_renames_the_skill_an_install_already_has() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        // Upgraded from a release whose bundle had no github: v1 ran then.
        let conn = db::open(home.path()).unwrap();
        conn.execute(
            "DELETE FROM settings WHERE key='migration:bundled-names-v2'",
            [],
        )
        .unwrap();
        conn.execute(
            "INSERT OR IGNORE INTO settings(key,value) VALUES ('migration:bundled-names-v1','true')",
            [],
        )
        .unwrap();
        let bundled = tempfile::tempdir().unwrap();
        put(bundled.path(), "connectors/github", "bundled");
        let library = home.path().join("skills");
        put(&library, "mine/github", "the user's own");
        put(
            &home.path().join("profiles/owl/skills"),
            "mine/github",
            "owl's own",
        );
        // Switched off before: the user's skill stays off under its new name.
        set_enabled(home.path(), None, "github", false).unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(library.join("mine/github-own/SKILL.md").is_file());
        assert!(
            home.path()
                .join("profiles/owl/skills/mine/github-own/SKILL.md")
                .is_file()
        );
        // Nothing is turned on: GitHub's skill is its connector's switch, and
        // the user had the name switched off.
        let config = common::read_config(home.path()).unwrap();
        assert!(is_disabled(&config, "github-own") && is_disabled(&config, "github"));
        let skills = resolve_with(home.path(), Some("owl"), bundled.path()).unwrap();
        let source = |name: &str| {
            skills
                .iter()
                .find(|s| s.name == name)
                .map(|s| s.source.clone())
        };
        assert_eq!(source("github").as_deref(), Some("bundled"));
        assert_eq!(source("github-own").as_deref(), Some("bot"));
    }
    #[test]
    fn renamed_copies_take_names_free_everywhere_and_keep_overriding() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        db::open(home.path())
            .unwrap()
            .execute(
                "DELETE FROM settings WHERE key='migration:bundled-names-v2'",
                [],
            )
            .unwrap();
        let bundled = tempfile::tempdir().unwrap();
        put(bundled.path(), "docs/pdf", "bundled");
        let library = home.path().join("skills");
        put(&library, "mine/pdf", "library edit");
        // An unrelated skill already has the obvious new name, in a bot.
        put(
            &home.path().join("profiles/fox/skills"),
            "mine/pdf-own",
            "fox's own",
        );
        put(
            &home.path().join("profiles/owl/skills"),
            "mine/pdf",
            "owl edit",
        );
        // Switched off for owl before: its copy stays off, fox's skill does not.
        set_enabled(home.path(), Some("owl"), "pdf", false).unwrap();
        // A deleted skill's "off" stays behind: no copy takes that name.
        set_enabled(home.path(), None, "pdf-own-3", false).unwrap();
        // A package's skill keeps its package under a new name.
        let package = home.path().join("plugins/my-mail");
        put(&package.join("skills"), "pdf", "package");
        put(bundled.path(), "mail/email", "bundled");
        put(&package.join("skills"), "email", "package email");
        put(
            &home.path().join("profiles/owl/skills"),
            "mine/email",
            "owl's email",
        );
        fs::write(package.join("plugin.json"), "{}").unwrap();
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(package.join("skills/pdf-own-4/SKILL.md").is_file());
        assert!(library.join("mine/pdf-own-2/SKILL.md").is_file());
        assert!(
            home.path()
                .join("profiles/owl/skills/mine/pdf-own-2/SKILL.md")
                .is_file()
        );
        assert!(
            home.path()
                .join("profiles/fox/skills/mine/pdf-own/SKILL.md")
                .is_file()
        );
        let read = |bot, name: &str| {
            resolve_with(home.path(), bot, bundled.path())
                .unwrap()
                .into_iter()
                .find(|s| s.name == name)
                .unwrap()
        };
        assert_eq!(read(Some("owl"), "pdf-own-2").description, "owl edit");
        assert!(!read(Some("owl"), "pdf-own-2").enabled_for_bot);
        assert_eq!(read(Some("fox"), "pdf-own-2").description, "library edit");
        assert_eq!(read(Some("fox"), "pdf-own").description, "fox's own");
        assert!(read(Some("fox"), "pdf-own").enabled);
        assert_eq!(read(Some("owl"), "pdf").source, "bundled");
        let packaged = read(None, "pdf-own-4");
        assert_eq!(packaged.plugin.as_deref(), Some("my-mail"));
        assert!(packaged.enabled);
        // A bot's edit of a package's skill still overrides it under the new name.
        assert!(package.join("skills/email-own/SKILL.md").is_file());
        assert_eq!(read(Some("owl"), "email-own").description, "owl's email");
        assert_eq!(
            read(Some("fox"), "email-own").plugin.as_deref(),
            Some("my-mail")
        );
    }
    #[test]
    fn migration_removes_old_versions_and_category_remnants_but_keeps_edits() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        db::open(home.path())
            .unwrap()
            .execute(
                "DELETE FROM settings WHERE key='migration:shared-skills-v1'",
                [],
            )
            .unwrap();
        let bundled = tempfile::tempdir().unwrap();
        let private = home.path().join("profiles/owl/skills");
        let old = put(bundled.path(), "work/old", "old version");
        let old_hash = fingerprint(&old).unwrap().unwrap();
        copy_tree(&old, &private.join("work/old")).unwrap();
        copy_tree(&old, &private.join("work/noted")).unwrap();
        fs::create_dir(private.join("work/noted/.hidden")).unwrap();
        fs::write(private.join("work/noted/.hidden/data"), "user data").unwrap();
        put(bundled.path(), "work/old", "new version");
        put(bundled.path(), "work/modified", "new version");
        put(&private, "work/modified", "user edited");
        let same = put(bundled.path(), "clean/same", "unchanged");
        copy_tree(&same, &private.join("clean/same")).unwrap();
        for root in [bundled.path(), private.as_path()] {
            fs::write(root.join("clean/DESCRIPTION.md"), "category").unwrap();
        }
        fs::create_dir_all(private.join("empty/nested")).unwrap();
        fs::write(
            bundled.path().join(".history.json"),
            json!({"old":[old_hash],"noted":[old_hash]}).to_string(),
        )
        .unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            fs::set_permissions(
                private.join("work/old/SKILL.md"),
                fs::Permissions::from_mode(0o600),
            )
            .unwrap();
            let executable = put(bundled.path(), "work/executable", "body");
            copy_tree(&executable, &private.join("work/executable")).unwrap();
            fs::set_permissions(
                private.join("work/executable/SKILL.md"),
                fs::Permissions::from_mode(0o700),
            )
            .unwrap();
            let linked = put(bundled.path(), "work/linked", "body");
            fs::create_dir_all(private.join("work/linked")).unwrap();
            symlink(
                linked.join("SKILL.md"),
                private.join("work/linked/SKILL.md"),
            )
            .unwrap();
        }
        migrate_with(home.path(), bundled.path()).unwrap();
        assert!(!private.join("work/old").exists());
        assert!(private.join("work/noted/.hidden/data").is_file());
        assert!(!private.join("clean").exists());
        assert!(!private.join("empty").exists());
        assert!(private.join("work/modified/SKILL.md").exists());
        #[cfg(unix)]
        {
            assert!(private.join("work/executable/SKILL.md").exists());
            assert!(
                fs::symlink_metadata(private.join("work/linked/SKILL.md"))
                    .unwrap()
                    .file_type()
                    .is_symlink()
            );
        }
    }
}
