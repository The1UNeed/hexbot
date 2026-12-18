//! Session plans, history recall, and bot-owned skill files.
use crate::skills::{
    copy_tree, frontmatter, relative, safe_path, valid_skill_content, valid_skill_name, walk_files,
};
use crate::{Error, Result, catalog, common, connectors, db, runtime_store};
use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        Mutex,
        atomic::{AtomicU64, Ordering},
    },
};

fn text<'a>(p: &'a Value, key: &str) -> &'a str {
    p[key].as_str().unwrap_or("")
}
fn descriptor(name: &str, description: &str, properties: Value, required: &[&str]) -> Value {
    json!({"name":name,"description":description,"parameters":{"type":"object","properties":properties,"required":required}})
}
pub fn descriptors(home: &Path, bot: &str) -> Result<Vec<Value>> {
    let enabled = connectors::toolsets(home, bot)?;
    let mut tools = vec![];
    if enabled.iter().any(|s| s == "todo") {
        tools.push(descriptor(
            "todo_list",
            "Track multi-step work. Omit todos to read. Writes replace the list unless merge is true. Complete tasks only after verifying them.",
            json!({
                "todos": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "id": { "type": "string" },
                            "content": { "type": "string" },
                            "status": { "type": "string", "enum": ["pending", "in_progress", "completed", "cancelled"] },
                            "parent": { "type": "string" }
                        },
                        "required": ["id", "content", "status"]
                    }
                },
                "merge": { "type": "boolean" }
            }),
            &[],
        ));
    }
    if enabled.iter().any(|s| s == "session_search") {
        tools.push(descriptor(
            "session_search",
            "Recall earlier conversations. Query searches history; session_id reads it; add around_message_id to scroll. No arguments browses recent conversations. This does not search external sources.",
            json!({
                "query": { "type": "string" },
                "limit": { "type": "integer", "default": 3, "maximum": 10 },
                "sort": { "type": "string", "enum": ["newest", "oldest"] },
                "detail": { "type": "string", "enum": ["adaptive", "full"] },
                "session_id": { "type": "string" },
                "around_message_id": { "type": "integer" },
                "window": { "type": "integer", "default": 5, "maximum": 20 },
                "role_filter": { "type": "string" },
                "profile": { "type": "string" }
            }),
            &[],
        ));
    }
    tools.push(descriptor(
        "skills_list",
        "List available skill names and descriptions. Use skill_view to load a skill.",
        json!({"category":{"type":"string"}}),
        &[],
    ));
    tools.push(descriptor(
        "skill_view",
        "Read SKILL.md and list supporting files. Pass name for one skill or names for up to five in one call. To read one supporting file, use name and file_path.",
        json!({ "name": { "type": "string" }, "names": {"type":"array","items":{"type":"string"},"minItems":1,"maxItems":5}, "file_path": { "type": "string" } }),
        &[],
    ));
    if enabled.iter().any(|s| s == "skills") {
        tools.push(descriptor(
            "skill_manage",
            "Create, patch, or delete your own skills. Operations apply as one batch. A library skill is copied into your skills before editing; skills built into Hexbot can't be changed, and delete only turns them off for you. Read the skill-creator skill before writing one.",
            json!({
                "operations": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {
                            "name": { "type": "string" },
                            "action": {
                                "type": "string",
                                "enum": ["create", "patch", "delete", "write_file", "remove_file"]
                            },
                            "content": { "type": "string" },
                            "category": { "type": "string" },
                            "old_string": { "type": "string" },
                            "new_string": { "type": "string" },
                            "replace_all": { "type": "boolean" },
                            "file_path": { "type": "string" },
                            "file_content": { "type": "string" }
                        },
                        "required": ["name", "action"]
                    }
                }
            }),
            &["operations"],
        ));
    }
    Ok(tools)
}
fn ensure_session(home: &Path, owner: &str, bot: &str, session: &str) -> Result<()> {
    common::bot_owner(home, owner, bot)?;
    common::identifier(session)?;
    let conn = runtime_store::open(home)?;
    runtime_store::check_deleted(&conn, session)?;
    let actual: Option<(String, String)> = conn
        .query_row(
            "SELECT owner,bot FROM native_sessions WHERE stored_id=?",
            [session],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if actual
        .as_ref()
        .is_some_and(|(who, name)| who != owner || name != bot)
    {
        return Err(Error::new(4302, "not the session owner"));
    }
    let row: Option<(String, String)> = db::open(home)?
        .query_row(
            "SELECT owner_id,bot FROM sections WHERE id=?",
            [session],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .optional()?;
    if row
        .as_ref()
        .is_some_and(|(who, name)| who != owner || name != bot)
        || (actual.is_none() && row.is_none())
    {
        return Err(Error::new(4302, "not the session owner"));
    }
    Ok(())
}
fn todo_path(home: &Path, session: &str) -> Result<PathBuf> {
    common::identifier(session)?;
    let path = home
        .join("runtime/sessions")
        .join(session)
        .join("todo.json");
    safe_path(home, &path)?;
    Ok(path)
}
fn read_todos(home: &Path, session: &str) -> Result<Value> {
    let path = todo_path(home, session)?;
    if !path.try_exists()? {
        return Ok(json!({"todos":[],"revision":0}));
    }
    serde_json::from_slice(&common::read_regular(&path, 4 * 1024 * 1024)?)
        .map_err(|_| Error::new(5200, "invalid saved task list"))
}
fn normalize_item(p: &Value) -> Value {
    let id = text(p, "id").trim();
    let description = text(p, "content").trim();
    let status = text(p, "status").trim().to_lowercase();
    let mut content = description.chars().take(4000).collect::<String>();
    if description.chars().count() > 4000 {
        content = description.chars().take(3987).collect::<String>() + "… [truncated]";
    }
    let mut out = json!({
        "id": if id.is_empty() { "?" } else { id },
        "content": if content.is_empty() {
            "(no description)"
        } else {
            &content
        },
        "status": if matches!(
            status.as_str(),
            "pending" | "in_progress" | "completed" | "cancelled"
        ) {
            &status
        } else {
            "pending"
        }
    });
    let parent = text(p, "parent").trim();
    if !parent.is_empty() && parent != id {
        out["parent"] = json!(parent)
    }
    out
}
fn sanitize_todos(items: &mut [Value]) {
    let parents = items
        .iter()
        .map(|p| (text(p, "id").to_owned(), text(p, "parent").to_owned()))
        .collect::<HashMap<_, _>>();
    for item in items {
        let mut seen = BTreeSet::from([text(item, "id").to_owned()]);
        let mut cursor = text(item, "parent").to_owned();
        while !cursor.is_empty() {
            if !parents.contains_key(&cursor) || !seen.insert(cursor.clone()) {
                item.as_object_mut().unwrap().remove("parent");
                break;
            }
            cursor = parents.get(&cursor).cloned().unwrap_or_default();
        }
    }
}
fn todo(home: &Path, session: &str, p: &Value) -> Result<Value> {
    static LOCK: Mutex<()> = Mutex::new(());
    let _lock = LOCK
        .lock()
        .map_err(|_| Error::new(5200, "task list lock unavailable"))?;
    let mut state = read_todos(home, session)?;
    let original = state["todos"].as_array().cloned().unwrap_or_default();
    let mut items = original.clone();
    if p.get("todos").is_some_and(|v| !v.is_null()) {
        let raw = if let Some(raw) = p["todos"].as_str() {
            serde_json::from_str(raw)
                .map_err(|_| Error::new(4200, "todos must be an array of objects"))?
        } else {
            p["todos"].clone()
        };
        let raw = raw
            .as_array()
            .ok_or_else(|| Error::new(4200, "todos must be an array of objects"))?;
        let mut last = HashMap::new();
        for (index, row) in raw.iter().enumerate() {
            last.insert(text(&normalize_item(row), "id").to_owned(), index);
        }
        if p["merge"] != true {
            items.clear();
        }
        for (index, row) in raw.iter().enumerate() {
            let normalized = normalize_item(row);
            let id = text(&normalized, "id");
            if last.get(id) != Some(&index) {
                continue;
            }
            if p["merge"] == true
                && let Some(existing) = items.iter_mut().find(|v| v["id"] == id)
            {
                for key in ["content", "status"] {
                    if row.get(key).is_some()
                        && !text(row, key).is_empty()
                        && (key != "status"
                            || matches!(
                                text(row, key).trim().to_lowercase().as_str(),
                                "pending" | "in_progress" | "completed" | "cancelled"
                            ))
                    {
                        existing[key] = normalized[key].clone()
                    }
                }
                if row.get("parent").is_some() {
                    if normalized.get("parent").is_some() {
                        existing["parent"] = normalized["parent"].clone()
                    } else {
                        existing.as_object_mut().unwrap().remove("parent");
                    }
                }
            } else if p["merge"] != true || !text(row, "id").trim().is_empty() {
                items.push(normalized);
            }
        }
        if !items.iter().any(|v| v.get("parent").is_some())
            && let Some(active) = items.iter().position(|v| v["status"] == "in_progress")
            && let Some(pending) = items[..active]
                .iter()
                .position(|v| v["status"] == "pending")
        {
            let item = items.remove(active);
            items.insert(pending, item);
        }
        items.truncate(256);
        sanitize_todos(&mut items);
        if items != original {
            state["revision"] = json!(state["revision"].as_u64().unwrap_or(0) + 1);
            state["todos"] = json!(items);
            common::atomic_write(&todo_path(home, session)?, state.to_string().as_bytes())?;
        }
    }
    let mut summary = json!({"total":items.len()});
    for status in ["pending", "in_progress", "completed", "cancelled"] {
        summary[status] = json!(items.iter().filter(|v| v["status"] == status).count());
    }
    state["summary"] = summary;
    Ok(state)
}
pub fn todo_context(home: &Path, session: &str) -> Result<Option<String>> {
    let state = read_todos(home, session)?;
    let items = state["todos"].as_array().cloned().unwrap_or_default();
    let by_id = items
        .iter()
        .map(|v| (text(v, "id"), v))
        .collect::<HashMap<_, _>>();
    let mut keep = BTreeSet::new();
    for item in &items {
        if matches!(text(item, "status"), "pending" | "in_progress") {
            let mut id = text(item, "id");
            while !id.is_empty() && keep.insert(id) {
                id = by_id.get(id).map(|v| text(v, "parent")).unwrap_or("");
            }
        }
    }
    if keep.is_empty() {
        return Ok(None);
    }
    let mut output =
        String::from("[Your active task list was preserved across context compression]\n");
    for item in &items {
        if keep.contains(text(item, "id")) {
            output.push_str(&format!(
                "- {}. {} ({})\n",
                text(item, "id"),
                text(item, "content"),
                text(item, "status")
            ));
        }
    }
    Ok(Some(output))
}

fn skill_rows(home: &Path, bot: &str) -> Result<Vec<Value>> {
    catalog::enabled_skills(home, bot)
}
fn list_skills(home: &Path, bot: &str, p: &Value) -> Result<Value> {
    let category = text(p, "category");
    let mut skills = skill_rows(home, bot)?
        .into_iter()
        .filter(|s| category.is_empty() || s["category"] == category)
        .map(|mut s| {
            let object = s.as_object_mut().unwrap();
            object.remove("path");
            s
        })
        .collect::<Vec<_>>();
    skills.sort_by_key(|s| (text(s, "category").to_owned(), text(s, "name").to_owned()));
    let categories = skills
        .iter()
        .filter_map(|s| s["category"].as_str())
        .collect::<BTreeSet<_>>();
    Ok(
        json!({"success":true,"skills":skills,"categories":categories,"count":skills.len(),"hint":"Use skill_view(name) to see full content and linked files."}),
    )
}
fn view_skill(home: &Path, bot: &str, p: &Value) -> Result<Value> {
    let _guard = crate::skills::read_lock()?;
    if p.get("names").is_some() {
        let names = common::string_list(p, "names")?;
        if names.len() > 5 || !p["name"].is_null() || !p["file_path"].is_null() {
            return Err(Error::new(
                4202,
                "Use names alone for up to five skills, or name with an optional file_path.",
            ));
        }
        let available = crate::skills::resolve_unlocked(home, Some(bot))?;
        let mut skills = vec![];
        let mut bytes = 0;
        for name in names {
            let row = available
                .iter()
                .find(|s| s.name == name && s.enabled)
                .ok_or_else(|| Error::new(4302, format!("skill unavailable: {name}")))?;
            let skill = read_skill(home, bot, &json!(row), "")?;
            bytes += text(&skill, "content").len();
            if bytes > 2 * 1024 * 1024 {
                return Err(Error::new(
                    4202,
                    "Skills exceed 2 MiB together. Read fewer at once.",
                ));
            }
            skills.push(skill);
        }
        return Ok(json!({"success":true,"skills":skills}));
    }
    let row = crate::skills::find_enabled_unlocked(home, bot, common::required(p, "name")?)?;
    read_skill(home, bot, &json!(row), text(p, "file_path"))
}
fn read_skill(home: &Path, bot: &str, row: &Value, requested: &str) -> Result<Value> {
    let main = PathBuf::from(text(row, "path"));
    let dir = main
        .parent()
        .ok_or_else(|| Error::new(4202, "invalid skill directory"))?;
    let path = if requested.is_empty() {
        main.clone()
    } else {
        dir.join(relative(requested)?)
    };
    safe_path(dir, &path)?;
    let metadata = fs::metadata(&path)?;
    if !metadata.is_file() {
        return Err(Error::new(4202, "skill path is not a regular file"));
    }
    if metadata.len() > 2 * 1024 * 1024 {
        return Err(Error::new(4202, "skill file exceeds 2 MiB"));
    }
    let content = common::read_regular_text(&path, 2 * 1024 * 1024)?;
    if !requested.is_empty() {
        return Ok(
            json!({"success":true,"name":row["name"],"file_path":requested,"content":content,"path":path}),
        );
    }
    let mut files = vec![];
    walk_files(dir, dir, &mut files)?;
    let mut linked = json!({});
    for file in files {
        let rel = file
            .strip_prefix(dir)
            .unwrap()
            .to_string_lossy()
            .to_string();
        if rel == "SKILL.md" {
            continue;
        }
        let category = rel.split('/').next().unwrap_or("files");
        if !linked[category].is_array() {
            linked[category] = json!([])
        }
        linked[category].as_array_mut().unwrap().push(json!(rel));
    }
    let (meta, _) = frontmatter(&content);
    let mut required = BTreeSet::new();
    for list in [
        &meta["required_environment_variables"],
        &meta["metadata"]["hermes"]["requires"]["env"],
    ] {
        if let Some(values) = list.as_array() {
            for v in values {
                if let Some(name) = v.as_str().or_else(|| v["name"].as_str()) {
                    required.insert(name.to_owned());
                }
            }
        }
    }
    let env = connectors::credentials(home, bot)?;
    let missing = required
        .iter()
        .filter(|key| {
            !env.get(*key).is_some_and(|v| !v.is_empty())
                && std::env::var(key).unwrap_or_default().is_empty()
        })
        .cloned()
        .collect::<Vec<_>>();
    Ok(json!({
        "success": true,
        "name": row["name"],
        "description": row["description"],
        "content": content,
        "path": main,
        "skill_dir": dir,
        "tags": meta["tags"],
        "related_skills": meta["related_skills"],
        "linked_files": linked,
        "required_environment_variables": required,
        "missing_required_environment_variables": missing,
        "required_commands": [],
        "missing_required_commands": [],
        "setup_needed": !missing.is_empty(),
        "setup_skipped": false,
        "readiness_status": if missing.is_empty() {
            "available"
        } else {
            "setup_needed"
        }
    }))
}
fn manage_skills(home: &Path, bot: &str, p: &Value) -> Result<Value> {
    let _guard = crate::skills::LOCK
        .write()
        .map_err(|_| Error::new(5200, "skills lock unavailable"))?;
    let ops = if let Some(ops) = p["operations"].as_array() {
        ops.clone()
    } else if p.get("action").is_some() {
        vec![p.clone()]
    } else {
        return Err(Error::new(4200, "operations is required"));
    };
    if ops.is_empty() || ops.len() > 100 {
        return Err(Error::new(4200, "operations must contain 1 to 100 edits"));
    }
    if ops.len() > 1 && ops.iter().any(|op| op["action"] == "delete") {
        return Err(Error::new(4200, "delete must be the only operation"));
    }
    if ops.len() == 1 && ops[0]["action"] == "delete" {
        let name = common::required(&ops[0], "name")?;
        let skill = crate::skills::find_enabled_unlocked(home, bot, name)?;
        if skill.source != "bot" {
            crate::skills::set_enabled(home, Some(bot), name, false)?;
            return Ok(json!({"success":true,"operations_applied":1,
                "results":[{"name":name,"action":"delete","file_path":null,"success":true}]}));
        }
    }
    let profile = catalog::profile(home, bot)?;
    fs::create_dir_all(&profile)?;
    let stage = tempfile::tempdir_in(&profile)?;
    let mut touched: BTreeMap<String, (PathBuf, PathBuf, bool)> = BTreeMap::new();
    let mut results = vec![];
    for (index, op) in ops.iter().enumerate() {
        let name = common::required(op, "name")?;
        valid_skill_name(name)?;
        let action = common::required(op, "action")?;
        if !touched.contains_key(name) {
            let existing = crate::skills::resolve_unlocked(home, Some(bot))?
                .into_iter()
                .find(|s| s.name == name);
            // Built-in skills stay as Hexbot ships them: no private copy.
            if existing.as_ref().is_some_and(|s| s.source == "bundled") {
                return Err(crate::skills::built_in(name));
            }
            if existing.as_ref().is_some_and(|s| !s.enabled) {
                return Err(Error::new(4302, format!("skill is disabled: {name}")));
            }
            let existing = existing.map(|s| json!(s));
            let destination = if let Some(row) = &existing {
                let path = PathBuf::from(text(row, "path"));
                if path.starts_with(profile.join("skills")) {
                    path.parent().unwrap().to_path_buf()
                } else {
                    crate::skills::destination(
                        &profile.join("skills"),
                        name,
                        row["category"].as_str(),
                    )?
                }
            } else {
                crate::skills::destination(&profile.join("skills"), name, op["category"].as_str())?
            };
            safe_path(home, &destination)?;
            crate::skills::validate_destination(&profile.join("skills"), &destination)?;
            if touched.values().any(|(other, _, _)| {
                destination.starts_with(other) || other.starts_with(&destination)
            }) {
                return Err(Error::new(4202, "skills must not contain other skills"));
            }
            if action == "create" && existing.is_some() {
                return Err(Error::new(
                    4200,
                    format!("operations[{index}]: skill already exists: {name}"),
                ));
            }
            if action != "create" && existing.is_none() {
                return Err(Error::new(
                    4205,
                    format!("operations[{index}]: skill not found: {name}"),
                ));
            }
            let work = stage.path().join(format!("work-{name}"));
            if let Some(row) = existing {
                copy_tree(Path::new(text(&row, "path")).parent().unwrap(), &work)?
            } else {
                fs::create_dir_all(&work)?;
            }
            touched.insert(name.to_owned(), (destination, work, false));
        }
        let (_, work, deleted) = touched.get_mut(name).unwrap();
        if *deleted {
            return Err(Error::new(4200, "cannot edit a deleted skill"));
        }
        let result = (|| -> Result<()> {
            match action {
                "create" => {
                    let content = common::required(op, "content")?;
                    valid_skill_content(content)?;
                    if work.join("SKILL.md").exists() {
                        return Err(Error::new(4200, "skill already exists"));
                    }
                    fs::write(work.join("SKILL.md"), content)?;
                }
                "patch" => {
                    let file = if text(op, "file_path").is_empty() {
                        PathBuf::from("SKILL.md")
                    } else {
                        relative(text(op, "file_path"))?
                    };
                    let path = work.join(file);
                    let current = common::read_regular_text(&path, 2 * 1024 * 1024)?;
                    let content = if let Some(full) = op["content"].as_str() {
                        full.to_owned()
                    } else {
                        let old = common::required(op, "old_string")?;
                        let new = op["new_string"]
                            .as_str()
                            .ok_or_else(|| Error::new(4200, "new_string is required"))?;
                        let matches = current.matches(old).count();
                        if matches == 0 || (matches > 1 && op["replace_all"] != true) {
                            return Err(Error::new(
                                4200,
                                if matches == 0 {
                                    "old_string was not found"
                                } else {
                                    "old_string matches more than once; set replace_all"
                                },
                            ));
                        }
                        if op["replace_all"] == true {
                            current.replace(old, new)
                        } else {
                            current.replacen(old, new, 1)
                        }
                    };
                    if path.file_name().is_some_and(|s| s == "SKILL.md") {
                        valid_skill_content(&content)?;
                    }
                    fs::write(path, content)?;
                }
                "write_file" | "remove_file" => {
                    let relative = relative(common::required(op, "file_path")?)?;
                    let first = relative
                        .components()
                        .next()
                        .unwrap()
                        .as_os_str()
                        .to_string_lossy();
                    if !matches!(
                        first.as_ref(),
                        "references" | "templates" | "scripts" | "assets"
                    ) {
                        return Err(Error::new(
                            4202,
                            "supporting files must be under references, templates, scripts, or assets",
                        ));
                    }
                    let path = work.join(relative);
                    if action == "write_file" {
                        let content = op["file_content"]
                            .as_str()
                            .ok_or_else(|| Error::new(4200, "file_content is required"))?;
                        if content.len() > 8 * 1024 * 1024 {
                            return Err(Error::new(4202, "skill file exceeds 8 MiB"));
                        }
                        fs::create_dir_all(path.parent().unwrap())?;
                        fs::write(path, content)?;
                    } else {
                        fs::remove_file(path)?;
                    }
                }
                "delete" => *deleted = true,
                _ => return Err(Error::new(4200, "unknown skill operation")),
            }
            Ok(())
        })();
        if let Err(error) = result {
            return Ok(
                json!({"success":false,"failed_index":index,"completed_before_failure":index,"error":error.message}),
            );
        }
        results
            .push(json!({"name":name,"action":action,"file_path":op["file_path"],"success":true}));
    }
    // Supporting-file edits must not smuggle another SKILL.md into a skill.
    for (_, work, deleted) in touched.values() {
        if !deleted {
            crate::skills::validate_destination(stage.path(), work)?;
        }
    }
    let mut committed: Vec<(PathBuf, Option<PathBuf>)> = vec![];
    let result = (|| -> Result<()> {
        for (name, (destination, work, deleted)) in &touched {
            safe_path(home, destination)?;
            fs::create_dir_all(destination.parent().unwrap())?;
            let backup = if destination.exists() {
                let backup = stage.path().join(format!("backup-{name}"));
                fs::rename(destination, &backup)?;
                Some(backup)
            } else {
                None
            };
            committed.push((destination.clone(), backup));
            if !deleted {
                fs::rename(work, destination)?;
            }
        }
        Ok(())
    })();
    if let Err(error) = result {
        let mut failures = vec![];
        for (destination, backup) in committed.into_iter().rev() {
            if destination.exists()
                && let Err(e) = fs::remove_dir_all(&destination)
            {
                failures.push(e.to_string());
            }
            if let Some(backup) = backup
                && let Err(e) = fs::rename(backup, destination)
            {
                failures.push(e.to_string());
            }
        }
        if !failures.is_empty() {
            let backup = stage.keep();
            return Err(Error::new(
                5200,
                format!(
                    "{}; rollback failed. Recovery files: {}",
                    error.message,
                    backup.display()
                ),
            ));
        }
        return Err(error);
    }
    Ok(json!({"success":true,"operations_applied":results.len(),"results":results}))
}

/// A section as history search sees it, with the row values and history version
/// it was read at, so a refresh can tell whether it needs reading again. `bytes`
/// estimates the retained JSON and object overhead; SQLite pages count separately.
struct RecallSession {
    id: String,
    title: String,
    started: f64,
    updated: f64,
    archived: Option<f64>,
    version: i64,
    messages: Vec<Value>,
    // Inclusive FTS rowid range: the title followed by eligible messages.
    rowids: (i64, i64),
    bytes: usize,
}
impl RecallSession {
    fn unchanged(&self, section: &Value, version: i64) -> bool {
        self.version == version
            && self.title == text(section, "title")
            && self.started == section["created_at"].as_f64().unwrap_or(0.0)
            && self.updated == section["updated_at"].as_f64().unwrap_or(0.0)
            && self.archived == section["archived_at"].as_f64()
    }
}
/// What a bot's searches share: its sections for one owner, newest first, and an
/// FTS5 table over their titles and messages for one role filter. The section
/// asking is left out at answer time, so every section of the bot uses the same
/// index. Kept in `INDEXES` between searches and refreshed section by section, so
/// a query after a quiet stretch costs a lookup instead of a rebuild of every message.
struct RecallIndex {
    sessions: Vec<RecallSession>,
    /// The older store's stamp, and whether this index could read it.
    legacy: Option<(Vec<(std::time::SystemTime, u64)>, bool)>,
    index: Connection,
}
#[derive(PartialEq)]
struct RecallKey {
    home: PathBuf,
    owner: String,
    bot: String,
    roles: String,
}
/// Least recently used first. An index is taken out while a search refreshes and
/// uses it, so two searches for the same key at once each build their own; the
/// last one put back replaces any earlier entry for that key. Each search
/// checks database versions independently.
static INDEXES: Mutex<Vec<(RecallKey, RecallIndex)>> = Mutex::new(Vec::new());
const INDEX_LIMIT: usize = 8;
/// Budget for retained JSON, object overhead, and allocated SQLite pages.
/// In-flight searches and transient query allocations are outside this budget.
const INDEX_BYTES: usize = 256 << 20;
/// Estimated object and list overhead beyond each message's serialized JSON.
const MESSAGE_BYTES: usize = 512;

static SECTIONS_READ: AtomicU64 = AtomicU64::new(0);
/// Sections read into a history index since the daemon started. Tests use it to
/// check that a refresh reads only what changed.
pub fn sections_read() -> u64 {
    SECTIONS_READ.load(Ordering::Relaxed)
}
/// Drops every history index, so the next search rebuilds from the database.
pub fn forget_history_indexes() {
    INDEXES.lock().unwrap_or_else(|e| e.into_inner()).clear();
}
fn take_index(key: &RecallKey) -> Option<RecallIndex> {
    let mut cache = INDEXES.lock().unwrap_or_else(|e| e.into_inner());
    let at = cache.iter().position(|(k, _)| k == key)?;
    Some(cache.remove(at).1)
}
impl RecallIndex {
    fn estimated_bytes(&self) -> Result<usize> {
        let pages: usize = self
            .index
            .query_row("PRAGMA page_count", [], |r| r.get(0))?;
        let page_size: usize = self.index.query_row("PRAGMA page_size", [], |r| r.get(0))?;
        Ok(pages * page_size + self.sessions.iter().map(|s| s.bytes).sum::<usize>())
    }
}
fn store_index(key: RecallKey, index: RecallIndex) -> Result<()> {
    // A single oversized index must not evict other bots' useful entries.
    if index.estimated_bytes()? > INDEX_BYTES {
        return Ok(());
    }
    let mut cache = INDEXES.lock().unwrap_or_else(|e| e.into_inner());
    cache.retain(|(k, _)| k != &key);
    cache.push((key, index));
    while cache.len() > INDEX_LIMIT
        || cache.iter().try_fold(0, |bytes, (_, index)| {
            index.estimated_bytes().map(|size| bytes + size)
        })? > INDEX_BYTES
    {
        cache.remove(0);
    }
    Ok(())
}
/// The legacy database and its WAL, which only a purge touches; any change rebuilds.
fn legacy_stamp(path: &Path) -> Result<Option<Vec<(std::time::SystemTime, u64)>>> {
    if !path.exists() {
        return Ok(None);
    }
    let mut stamp = vec![];
    for path in [path.to_path_buf(), path.with_extension("db-wal")] {
        if let Ok(meta) = fs::metadata(path) {
            stamp.push((meta.modified()?, meta.len()));
        }
    }
    Ok(Some(stamp))
}
fn read_session(
    conn: &Connection,
    legacy: Option<&Connection>,
    reports: &HashSet<String>,
    section: &Value,
    version: i64,
) -> Result<RecallSession> {
    let id = text(section, "id");
    SECTIONS_READ.fetch_add(1, Ordering::Relaxed);
    let native = common::rows(
        conn,
        "SELECT m.seq,m.message_json FROM native_messages m LEFT JOIN native_pi_journal p ON p.session_id=m.session_id AND p.projection_seq=m.seq WHERE m.session_id=? AND (p.active IS NULL OR p.active=1) ORDER BY m.seq",
        &[&id],
    )?;
    let mut messages = vec![];
    for row in native {
        let m: Value = serde_json::from_str(text(&row, "message_json"))
            .map_err(|_| Error::new(5200, "invalid stored message"))?;
        // A dream report is shown in the chat, not said in it.
        if m["dream"] == true {
            continue;
        }
        let body = m["text"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| runtime_store::text(&m["content"]));
        messages.push(json!({"id":row["seq"],"role":m["role"],"content":body,"timestamp":m["timestamp"],"tool_name":m["tool_name"],"tool_calls":m["tool_calls"],"tool_call_id":m["tool_call_id"]}));
    }
    let has_native: bool = conn.query_row(
        "SELECT EXISTS(SELECT 1 FROM native_messages WHERE session_id=? AND json_extract(message_json,'$.dream') IS NOT 1)",
        [id],
        |r| r.get(0),
    )?;
    if messages.is_empty()
        && !has_native
        && let Some(legacy) = legacy
    {
        let legacy_id: Option<String> = legacy
            .query_row(
                "SELECT id FROM sessions WHERE session_key=?1 OR id=?1 ORDER BY CASE WHEN session_key=?1 THEN 0 ELSE 1 END LIMIT 1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        if let Some(legacy_id) = legacy_id {
            for row in common::rows(
                legacy,
                "SELECT * FROM messages WHERE session_id=? ORDER BY id",
                &[&legacy_id],
            )? {
                // A dream report an earlier build posted is not the bot speaking.
                // Judged on the stored row: a reply with tool calls or other
                // content can share a report's text once flattened.
                if runtime_store::dream_report_text(&row)
                    .is_some_and(|text| reports.contains(&text))
                {
                    continue;
                }
                let content = row["content"].as_str().unwrap_or("");
                let content = serde_json::from_str::<Value>(content)
                    .ok()
                    .filter(Value::is_array)
                    .map(|v| runtime_store::text(&v))
                    .unwrap_or_else(|| content.to_owned());
                messages.push(json!({
                    "id": row["id"],
                    "role": row["role"],
                    "content": content,
                    "timestamp": row["timestamp"],
                    "tool_name": row["tool_name"],
                    "tool_calls": row["tool_calls"],
                    "tool_call_id": row["tool_call_id"]
                }));
            }
        }
    }
    let title = text(section, "title").to_owned();
    let bytes = id.len()
        + title.len()
        + std::mem::size_of::<RecallSession>()
        + messages
            .iter()
            .map(|m| m.to_string().len() + MESSAGE_BYTES)
            .sum::<usize>();
    Ok(RecallSession {
        id: id.to_owned(),
        title,
        started: section["created_at"].as_f64().unwrap_or(0.0),
        updated: section["updated_at"].as_f64().unwrap_or(0.0),
        archived: section["archived_at"].as_f64(),
        version,
        messages,
        rowids: (0, 0),
        bytes,
    })
}
fn index_session(
    index: &Connection,
    session: &mut RecallSession,
    roles: &BTreeSet<&str>,
) -> Result<()> {
    let mut insert = index.prepare_cached(
        "INSERT INTO recall(content,session_id,message_index,time) VALUES(?,?,?,?)",
    )?;
    insert.execute(params![session.title, session.id, -1i64, session.updated])?;
    let first = index.last_insert_rowid();
    for (midx, message) in session.messages.iter().enumerate() {
        let role = if message["role"] == "toolResult" {
            "tool"
        } else {
            text(message, "role")
        };
        if roles.contains(role) {
            insert.execute(params![
                text(message, "content"),
                session.id,
                midx as i64,
                session.updated
            ])?;
        }
    }
    session.rowids = (first, index.last_insert_rowid());
    Ok(())
}
fn delete_session(index: &Connection, session: &RecallSession) -> Result<()> {
    index.execute(
        "DELETE FROM recall WHERE rowid BETWEEN ? AND ?",
        params![session.rowids.0, session.rowids.1],
    )?;
    Ok(())
}
/// The index for `key`, brought up to date. Every section's row and history
/// version are compared on each call; only sections that changed, appeared, or
/// went away touch the FTS5 table. The asking section keeps its old rows and
/// version until another section searches; answer removes it before ranking.
/// A deleted section loses its row in `sections` in the same transaction that
/// removes it, so its messages stop being searchable at the next query.
fn recall(
    home: &Path,
    key: &RecallKey,
    roles: &BTreeSet<&str>,
    excluded: &str,
) -> Result<RecallIndex> {
    let sections = common::rows(
        &db::open(home)?,
        "SELECT * FROM sections WHERE owner_id=? AND bot=? ORDER BY updated_at DESC,id ASC",
        &[&key.owner, &key.bot],
    )?;
    let legacy_path = catalog::profile(home, &key.bot)?.join("state.db");
    safe_path(home, &legacy_path)?;
    let legacy = legacy_stamp(&legacy_path)?;
    // A store that cannot be read leaves the sections' newer history to search.
    let legacy_db = if legacy.is_some() {
        Connection::open_with_flags(&legacy_path, rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY)
            .and_then(|conn| {
                conn.query_row("SELECT COUNT(*) FROM sqlite_master", [], |_| Ok(()))?;
                Ok(conn)
            })
            .map_err(|error| catalog::unreadable_store(&key.bot, &error.into()))
            .ok()
    } else {
        None
    };
    // Repairing or losing access changes neither time nor length, so the
    // kept index is reused only while the store reads as it did.
    let legacy = legacy.map(|stamp| (stamp, legacy_db.is_some()));
    let mut index = match take_index(key).filter(|index| index.legacy == legacy) {
        Some(index) => index,
        None => {
            let index = Connection::open_in_memory()?;
            index.execute_batch(
                "CREATE VIRTUAL TABLE recall USING fts5(content,session_id UNINDEXED,message_index UNINDEXED,time UNINDEXED)",
            )?;
            RecallIndex {
                sessions: vec![],
                legacy,
                index,
            }
        }
    };
    let mut kept = index
        .sessions
        .drain(..)
        .map(|s| (s.id.clone(), s))
        .collect::<HashMap<_, _>>();
    let conn = runtime_store::open(home)?;
    let tx = index.index.transaction()?;
    for section in &sections {
        let id = text(section, "id");
        if id == excluded {
            if let Some(session) = kept.remove(id) {
                index.sessions.push(session);
            }
            continue;
        }
        let version = runtime_store::history_version(&conn, id)?;
        match kept.remove(id) {
            Some(session) if session.unchanged(section, version) => {
                index.sessions.push(session);
                continue;
            }
            Some(session) => delete_session(&tx, &session)?,
            None => (),
        };
        let reports = if legacy_db.is_some() {
            runtime_store::legacy_reports(home, &key.bot, id)?
        } else {
            HashSet::new()
        };
        let mut session = read_session(&conn, legacy_db.as_ref(), &reports, section, version)?;
        index_session(&tx, &mut session, roles)?;
        index.sessions.push(session);
    }
    for session in kept.values() {
        delete_session(&tx, session)?;
    }
    tx.commit()?;
    Ok(index)
}
fn shaped(message: &Value, anchor: Option<&Value>) -> Value {
    let mut message = message.clone();
    let content = text(&message, "content");
    if content.chars().count() > 8000 {
        let len = content.chars().count();
        message["content"] = json!(content.chars().take(8000).collect::<String>());
        message["content_truncated"] = json!(true);
        message["original_content_chars"] = json!(len);
    }
    if anchor.is_some_and(|id| message["id"] == *id) {
        message["anchor"] = json!(true)
    }
    message
        .as_object_mut()
        .unwrap()
        .retain(|key, value| key == "content" || !value.is_null());
    message
}
fn search_sessions(home: &Path, owner: &str, bot: &str, current: &str, p: &Value) -> Result<Value> {
    let target = p["profile"]
        .as_str()
        .filter(|s| !s.is_empty())
        .unwrap_or(bot);
    if target != bot {
        common::bot_owner(home, owner, target)?;
    }
    let roles = p["role_filter"]
        .as_str()
        .unwrap_or("user,assistant")
        .split(',')
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .collect::<BTreeSet<_>>();
    let key = RecallKey {
        home: home.to_path_buf(),
        owner: owner.to_owned(),
        bot: target.to_owned(),
        roles: roles.iter().copied().collect::<Vec<_>>().join(","),
    };
    let excluded = if target == bot { current } else { "" };
    // A bot's chat never ends, so what it summarised away is history to search;
    // only what came after its latest summary is left out as already in view.
    let summarised = if excluded.is_empty() {
        None
    } else {
        runtime_store::summarised_before(home, excluded)?
    };
    let mut index = recall(
        home,
        &key,
        &roles,
        if summarised.is_some() { "" } else { excluded },
    )?;
    let result = answer(&mut index, target, p, excluded, summarised);
    // The cache is best effort: a failure to keep the index never replaces
    // the answer; the next search rebuilds it.
    let _ = store_index(key, index);
    result
}
/// The answer for one asking section: the index minus `excluded`, the section
/// whose history is already in the asking bot's context. Read from the same
/// kept rows every section of the bot shares, it is what a rebuild without
/// that section would give. A section `summarised` before a row keeps the
/// messages ahead of that row, which its context holds only as a summary.
fn answer(
    index: &mut RecallIndex,
    target: &str,
    p: &Value,
    excluded: &str,
    summarised: Option<i64>,
) -> Result<Value> {
    // How many of the asking section's messages came before its latest summary.
    let earlier = summarised.and_then(|kept| {
        let session = index.sessions.iter().find(|s| s.id == excluded)?;
        Some(
            session
                .messages
                .iter()
                .position(|m| m["id"].as_i64().is_none_or(|seq| seq >= kept))
                .unwrap_or(session.messages.len()),
        )
    });
    let before = index
        .sessions
        .iter()
        .find(|s| s.id == excluded)
        .zip(earlier)
        .map(|(s, count)| RecallSession {
            id: s.id.clone(),
            title: s.title.clone(),
            started: s.started,
            updated: s.updated,
            archived: s.archived,
            version: s.version,
            messages: s.messages[..count].to_vec(),
            rowids: s.rowids,
            bytes: 0,
        });
    let sessions = index
        .sessions
        .iter()
        .filter_map(|s| {
            if s.id == excluded {
                before.as_ref()
            } else {
                Some(s)
            }
        })
        .collect::<Vec<_>>();
    let limit = p["limit"].as_u64().unwrap_or(3).clamp(1, 10) as usize;
    let window = p["window"].as_u64().unwrap_or(5).clamp(1, 20) as usize;
    let requested = text(p, "session_id");
    if !requested.is_empty() {
        let session = sessions.iter().find(|s| s.id == requested).ok_or_else(|| {
            Error::new(4205, "session not found or already in the active context")
        })?;
        let meta = json!({"when":session.started,"source":"hexbot","title":session.title});
        if let Some(anchor) = p.get("around_message_id") {
            let index = session
                .messages
                .iter()
                .position(|m| m["id"] == *anchor)
                .ok_or_else(|| Error::new(4205, "anchor message was not found in this session"))?;
            let start = index.saturating_sub(window);
            let end = (index + window + 1).min(session.messages.len());
            return Ok(json!({
                "success": true,
                "mode": "scroll",
                "session_id": session.id,
                "around_message_id": anchor,
                "session_meta": meta,
                "window": window,
                "messages": session.messages[start..end]
                    .iter()
                    .map(|m| shaped(m, Some(anchor)))
                    .collect::<Vec<_>>(),
                "messages_before": start,
                "messages_after": session.messages.len() - end
            }));
        }
        let truncated = session.messages.len() > 60;
        let messages = if truncated {
            session.messages[..30]
                .iter()
                .chain(session.messages[session.messages.len() - 30..].iter())
                .collect::<Vec<_>>()
        } else {
            session.messages.iter().collect()
        };
        return Ok(json!({
            "success": true,
            "mode": "read",
            "session_id": session.id,
            "link": format!("@session:{target}/{}", session.id),
            "session_meta": meta,
            "message_count": session.messages.len(),
            "truncated": truncated,
            "messages": messages
                .into_iter()
                .map(|m| shaped(m, None))
                .collect::<Vec<_>>()
        }));
    }
    let query = text(p, "query").trim();
    if query.is_empty() {
        let results = sessions
            .iter()
            .take(limit)
            .map(|s| {
                json!({
                    "session_id": s.id,
                    "link": format!("@session:{target}/{}", s.id),
                    "title": s.title,
                    "source": "hexbot",
                    "started_at": s.started,
                    "last_active": s.updated,
                    "message_count": s.messages.len(),
                    "preview": s
                        .messages
                        .iter()
                        .rev()
                        .find(|m| m["role"] == "user")
                        .map(|m| text(m, "content").chars().take(180).collect::<String>())
                        .unwrap_or_default()
                })
            })
            .collect::<Vec<_>>();
        return Ok(json!({"success":true,"mode":"browse","count":results.len(),"results":results}));
    }
    // Removing the asking section from FTS also removes its BM25 corpus counts.
    // finish rolls back and releases the savepoint even when MATCH fails.
    let savepoint = index.index.savepoint()?;
    let result = (|| {
        if let Some(count) = earlier {
            savepoint.execute(
                "DELETE FROM recall WHERE session_id=? AND CAST(message_index AS INTEGER)>=?",
                params![excluded, count as i64],
            )?;
        } else if let Some(session) = index.sessions.iter().find(|s| s.id == excluded) {
            delete_session(&savepoint, session)?;
        }
        answer_matches(&savepoint, &sessions, target, p, query, limit, window)
    })();
    savepoint.finish()?;
    result
}
fn answer_matches(
    connection: &Connection,
    sessions: &[&RecallSession],
    target: &str,
    p: &Value,
    query: &str,
    limit: usize,
    window: usize,
) -> Result<Value> {
    // Ties end in the order a rebuild inserts: newest section first, then its
    // messages, so a refreshed index and a fresh one rank alike.
    let order = match text(p, "sort") {
        "newest" => "CAST(time AS REAL) DESC,bm25(recall),session_id,message_index",
        "oldest" => "CAST(time AS REAL) ASC,bm25(recall),session_id,message_index",
        _ => "bm25(recall),CAST(time AS REAL) DESC,session_id,message_index",
    };
    let by_id = sessions
        .iter()
        .map(|s| (s.id.as_str(), s))
        .collect::<HashMap<_, _>>();
    let mut stmt = connection.prepare(&format!(
        "SELECT session_id,message_index FROM recall WHERE recall MATCH ? ORDER BY {order}"
    ))?;
    let rows = stmt
        .query_map([query], |r| {
            Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
        })
        .map_err(|_| Error::new(4200, "invalid history search expression"))?;
    let mut results = vec![];
    let mut seen = BTreeSet::new();
    for row in rows {
        let (sid, midx) = row.map_err(|_| Error::new(4200, "invalid history search expression"))?;
        let Some(session) = by_id.get(sid.as_str()) else {
            continue;
        };
        if !seen.insert(sid) {
            continue;
        }
        let anchor = midx.max(0) as usize;
        let full = results.is_empty() || p["detail"] == "full";
        let start = if full {
            anchor.saturating_sub(window)
        } else {
            anchor
        };
        let end = if full {
            (anchor + window + 1).min(session.messages.len())
        } else {
            (anchor + 1).min(session.messages.len())
        };
        let anchor_id = session.messages.get(anchor).map(|m| &m["id"]);
        results.push(json!({
            "session_id": session.id,
            "link": format!("@session:{target}/{}", session.id),
            "title": session.title,
            "source": "hexbot",
            "when": session.started,
            "match_message_id": anchor_id,
            "matched_role": if midx < 0 {
                "session_title"
            } else {
                session
                    .messages
                    .get(anchor)
                    .map(|m| text(m, "role"))
                    .unwrap_or("")
            },
            "snippet": if midx < 0 {
                session.title.clone()
            } else {
                session
                    .messages
                    .get(anchor)
                    .map(|m| text(m, "content").chars().take(300).collect::<String>())
                    .unwrap_or_default()
            },
            "messages": session.messages[start.min(end)..end]
                .iter()
                .map(|m| shaped(m, anchor_id))
                .collect::<Vec<_>>(),
            "bookend_start": if full {
                session
                    .messages
                    .iter()
                    .take(3)
                    .map(|m| shaped(m, None))
                    .collect::<Vec<_>>()
            } else {
                vec![]
            },
            "bookend_end": if full {
                session
                    .messages
                    .iter()
                    .skip(session.messages.len().saturating_sub(3))
                    .map(|m| shaped(m, None))
                    .collect::<Vec<_>>()
            } else {
                vec![]
            },
            "messages_before": start,
            "messages_after": session.messages.len() - end,
            "detail": if full { "full" } else { "anchor" }
        }));
        if results.len() >= limit {
            break;
        }
    }
    Ok(
        json!({"success":true,"mode":"discover","query":query,"detail":p["detail"].as_str().unwrap_or("adaptive"),"count":results.len(),"results":results}),
    )
}
pub async fn call(
    home: &Path,
    owner: &str,
    bot: &str,
    session: &str,
    name: &str,
    args: &Value,
) -> Option<Result<Value>> {
    let family = match name {
        "todo" | "todo_list" => "todo",
        "session_search" => "session_search",
        "skills_list" | "skill_view" | "skill_manage" => "skills",
        _ => return None,
    };
    let home = home.to_path_buf();
    let owner = owner.to_owned();
    let bot = bot.to_owned();
    let session = session.to_owned();
    let name = name.to_owned();
    let args = args.clone();
    Some(
        tokio::task::spawn_blocking(move || {
            runtime_store::with_product_tool(&home, || {
                let (home, owner, bot, session, name, args) = (
                    home.as_path(),
                    owner.as_str(),
                    bot.as_str(),
                    session.as_str(),
                    name.as_str(),
                    &args,
                );
                ensure_session(home, owner, bot, session)?;
                if !matches!(name, "skills_list" | "skill_view")
                    && !connectors::toolsets(home, bot)?.iter().any(|s| s == family)
                {
                    return Err(Error::new(4302, format!("tool is disabled: {name}")));
                }
                #[cfg(test)]
                deletion_tests::admitted(home);
                #[cfg(test)]
                let _finished = deletion_tests::Finished(home);
                match name {
                    "todo" | "todo_list" => todo(home, session, args),
                    "session_search" => search_sessions(home, owner, bot, session, args),
                    "skills_list" => list_skills(home, bot, args),
                    "skill_view" => view_skill(home, bot, args),
                    "skill_manage" => manage_skills(home, bot, args),
                    _ => unreachable!(),
                }
            })
        })
        .await
        .unwrap_or_else(|error| {
            Err(Error::new(
                5200,
                format!("product tool task failed: {error}"),
            ))
        }),
    )
}

#[cfg(test)]
#[path = "product_tool_deletion_tests.rs"]
pub(crate) mod deletion_tests;

#[cfg(test)]
mod history_index_tests {
    use super::*;

    fn session(id: &str, contents: &[&str]) -> RecallSession {
        RecallSession {
            id: id.to_owned(),
            title: id.to_owned(),
            started: 1.0,
            updated: 2.0,
            archived: None,
            version: 1,
            messages: contents
                .iter()
                .enumerate()
                .map(|(i, content)| json!({"id":i,"role":"user","content":content}))
                .collect(),
            rowids: (0, 0),
            bytes: 0,
        }
    }
    fn build(mut sessions: Vec<RecallSession>) -> RecallIndex {
        let index = Connection::open_in_memory().unwrap();
        index.execute_batch("CREATE VIRTUAL TABLE recall USING fts5(content,session_id UNINDEXED,message_index UNINDEXED,time UNINDEXED)").unwrap();
        for session in &mut sessions {
            index_session(&index, session, &BTreeSet::from(["user"])).unwrap();
        }
        RecallIndex {
            sessions,
            legacy: None,
            index,
        }
    }
    fn scores(index: &Connection) -> Vec<(String, f64)> {
        index.prepare("SELECT session_id,bm25(recall) FROM recall WHERE recall MATCH 'alpha OR beta' ORDER BY bm25(recall),session_id,message_index")
            .unwrap().query_map([], |row| Ok((row.get(0)?, row.get(1)?)))
            .unwrap().collect::<rusqlite::Result<_>>().unwrap()
    }

    #[test]
    fn excluded_section_has_exact_rebuild_ranking_and_scores() {
        // One long alpha document and twenty short ones both flip A/B ranking
        // if the asking section contributes to BM25 corpus statistics.
        let repeated = "alpha ".repeat(20);
        for active in [vec![repeated.as_str()], vec!["alpha"; 20]] {
            let mut cached = build(vec![
                session("A", &["alpha alpha"]),
                session("B", &["beta"]),
                session("current", &active),
            ]);
            // This oracle never inserts the asking section, or uses exclusion.
            let fresh = build(vec![
                session("A", &["alpha alpha"]),
                session("B", &["beta"]),
            ]);
            let expected = scores(&fresh.index);
            assert_eq!(
                expected
                    .iter()
                    .map(|(id, _)| id.as_str())
                    .collect::<Vec<_>>(),
                vec!["A", "B"]
            );
            let before = scores(&cached.index);
            assert_eq!(
                before
                    .iter()
                    .filter(|(id, _)| id != "current")
                    .map(|(id, _)| id.as_str())
                    .collect::<Vec<_>>(),
                vec!["B", "A"]
            );
            for sort in ["", "newest", "oldest"] {
                let args = json!({"query":"alpha OR beta","sort":sort,"detail":"full"});
                let sessions = fresh.sessions.iter().collect::<Vec<_>>();
                let oracle =
                    answer_matches(&fresh.index, &sessions, "owl", &args, "alpha OR beta", 3, 5)
                        .unwrap();
                assert_eq!(
                    answer(&mut cached, "owl", &args, "current", None).unwrap(),
                    oracle
                );
                assert!(cached.index.is_autocommit());
                assert_eq!(scores(&cached.index), before);
            }
            let range = cached.sessions[2].rowids;
            let savepoint = cached.index.savepoint().unwrap();
            savepoint
                .execute(
                    "DELETE FROM recall WHERE rowid BETWEEN ? AND ?",
                    params![range.0, range.1],
                )
                .unwrap();
            assert_eq!(scores(&savepoint), expected);
            savepoint.finish().unwrap();
            assert_eq!(scores(&cached.index), before);
            assert_eq!(
                answer(
                    &mut cached,
                    "owl",
                    &json!({"query":"\"unterminated"}),
                    "current",
                    None
                )
                .unwrap_err()
                .code,
                4200
            );
            assert!(cached.index.is_autocommit());
            assert_eq!(scores(&cached.index), before);
        }
    }
    #[test]
    fn a_summarised_chat_searches_what_came_before_its_summary() {
        let chat = session("chat", &["alpha early", "alpha later", "alpha now"]);
        let mut cached = build(vec![session("room", &["beta"]), chat]);
        let args = json!({"query":"alpha","detail":"full","window":0});
        let found = |result: Value| {
            result["results"]
                .as_array()
                .unwrap()
                .iter()
                .flat_map(|r| r["messages"].as_array().unwrap().clone())
                .map(|m| m["content"].as_str().unwrap().to_owned())
                .collect::<Vec<_>>()
        };
        // The summary kept the third: the first two are only a summary in context now.
        let result = answer(&mut cached, "owl", &args, "chat", Some(2)).unwrap();
        assert_eq!(result["count"], 1);
        assert!(!found(result.clone()).contains(&"alpha now".to_owned()));
        let read = answer(
            &mut cached,
            "owl",
            &json!({"session_id":"chat"}),
            "chat",
            Some(2),
        )
        .unwrap();
        assert_eq!(read["message_count"], 2);
        // Never summarised: the whole chat is in context and left out.
        let result = answer(&mut cached, "owl", &args, "chat", None).unwrap();
        assert_eq!(result["count"], 0);
        assert!(cached.index.is_autocommit());
    }

    #[test]
    fn retained_native_and_legacy_tool_calls_count_toward_budget() {
        let home = tempfile::tempdir().unwrap();
        let conn = runtime_store::open(home.path()).unwrap();
        let calls = json!([{"name":"write","arguments":{"text":"x".repeat(8 << 20)}}]);
        runtime_store::append(
            home.path(),
            "native",
            json!({"role":"assistant","tool_calls":calls}),
        )
        .unwrap();
        runtime_store::append(
            home.path(),
            "native",
            json!({"role":"assistant","text":"Last night I learned","dream":true}),
        )
        .unwrap();
        let section = json!({"id":"native","title":"Native"});
        let native = read_session(&conn, None, &HashSet::new(), &section, 1).unwrap();
        assert_eq!(shaped(&native.messages[0], None)["tool_calls"], calls);
        // Dream reports stay out of history search.
        assert_eq!(native.messages.len(), 1);
        assert!(native.bytes > (8 << 20) + MESSAGE_BYTES);
        let legacy = Connection::open_in_memory().unwrap();
        legacy.execute_batch("CREATE TABLE sessions(id TEXT,session_key TEXT); CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,tool_calls TEXT); INSERT INTO sessions VALUES('legacy','legacy');").unwrap();
        legacy
            .execute(
                "INSERT INTO messages VALUES(1,'legacy','assistant','',?)",
                [calls.to_string()],
            )
            .unwrap();
        let legacy = read_session(
            &conn,
            Some(&legacy),
            &HashSet::new(),
            &json!({"id":"legacy"}),
            0,
        )
        .unwrap();
        assert!(legacy.bytes > (8 << 20) + MESSAGE_BYTES);
    }

    #[test]
    fn reports_in_an_unopened_dream_log_are_not_the_bot_speaking() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0);
                 INSERT INTO bots(name,owner_id) VALUES('owl','alice');
                 INSERT INTO sections(id,bot,owner_id,title) VALUES('log','owl','alice','Dreams'),('chat','owl','alice','Chat');
                 INSERT INTO dreams(id,bot,started_at,status,summary) VALUES('d1','owl',1,'complete','Owl learned');
                 INSERT INTO settings(key,value) VALUES('dream_logs','[\"log\"]');",
            )
            .unwrap();
        let owl = home.path().join("profiles/owl");
        fs::create_dir_all(&owl).unwrap();
        Connection::open(owl.join("state.db"))
            .unwrap()
            .execute_batch(
                "CREATE TABLE sessions(id TEXT,session_key TEXT);
                 CREATE TABLE messages(id INTEGER,session_id TEXT,role TEXT,content TEXT,timestamp REAL);
                 INSERT INTO sessions VALUES('log','log'),('chat','chat');
                 INSERT INTO messages VALUES(1,'log','assistant','Owl learned',1),(2,'log','user','Why?',2),(3,'chat','user','Say it',3),(4,'chat','assistant','Owl learned',4);",
            )
            .unwrap();
        let key = RecallKey {
            home: home.path().to_owned(),
            owner: "alice".to_owned(),
            bot: "owl".to_owned(),
            roles: String::new(),
        };
        let index = recall(
            home.path(),
            &key,
            &BTreeSet::from(["user", "assistant"]),
            "",
        )
        .unwrap();
        let said = |id: &str| {
            index
                .sessions
                .iter()
                .find(|s| s.id == id)
                .unwrap()
                .messages
                .iter()
                .map(|m| text(m, "content").to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(said("log"), ["Why?"]);
        // The same words in a chat are the bot's.
        assert_eq!(said("chat"), ["Say it", "Owl learned"]);
    }

    #[test]
    fn a_damaged_older_store_leaves_newer_history_searchable() {
        let home = tempfile::tempdir().unwrap();
        db::migrate(home.path()).unwrap();
        db::open(home.path())
            .unwrap()
            .execute_batch(
                "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0);
                 INSERT INTO bots(name,owner_id) VALUES('owl','alice');
                 INSERT INTO sections(id,bot,owner_id,title) VALUES('chat','owl','alice','Chat'),('old','owl','alice','Old');",
            )
            .unwrap();
        let owl = home.path().join("profiles/owl");
        fs::create_dir_all(&owl).unwrap();
        fs::write(owl.join("state.db"), "not a database").unwrap();
        runtime_store::append(
            home.path(),
            "chat",
            json!({"role":"user","text":"Plans for Friday","timestamp":1}),
        )
        .unwrap();
        let key = RecallKey {
            home: home.path().to_owned(),
            owner: "alice".to_owned(),
            bot: "owl".to_owned(),
            roles: String::new(),
        };
        let index = recall(
            home.path(),
            &key,
            &BTreeSet::from(["user", "assistant"]),
            "",
        )
        .unwrap();
        let said = |id: &str| {
            index
                .sessions
                .iter()
                .find(|s| s.id == id)
                .unwrap()
                .messages
                .iter()
                .map(|m| text(m, "content").to_owned())
                .collect::<Vec<_>>()
        };
        assert_eq!(said("chat"), ["Plans for Friday"]);
        assert!(said("old").is_empty());
    }

    #[test]
    fn allocated_sqlite_pages_count_after_history_is_deleted() {
        let content = "large searchable history ".repeat(350_000);
        let mut index = build(vec![
            session("large", &[&content]),
            session("small", &["survivor"]),
        ]);
        let large = index.sessions.remove(0);
        assert_eq!(large.rowids, (1, 2));
        assert_eq!(index.sessions[0].rowids, (3, 4));
        delete_session(&index.index, &large).unwrap();
        assert_eq!(
            index
                .index
                .query_row("SELECT count(*) FROM recall", [], |r| r.get::<_, usize>(0))
                .unwrap(),
            2
        );
        let allocated = index.estimated_bytes().unwrap();
        let fresh = build(vec![session("small", &["survivor"])]);
        assert!(allocated > 8 << 20);
        assert!(allocated > fresh.estimated_bytes().unwrap());
        let pages: usize = index
            .index
            .query_row("PRAGMA page_count", [], |r| r.get(0))
            .unwrap();
        let page_size: usize = index
            .index
            .query_row("PRAGMA page_size", [], |r| r.get(0))
            .unwrap();
        assert_eq!(allocated, pages * page_size);
    }

    #[test]
    fn cache_replaces_duplicate_keys_and_preserves_other_entries_on_oversize() {
        fn key(bot: &str) -> RecallKey {
            RecallKey {
                home: PathBuf::from("cache-test"),
                owner: "local".to_owned(),
                bot: bot.to_owned(),
                roles: "user".to_owned(),
            }
        }
        forget_history_indexes();
        store_index(key("owl"), build(vec![session("old", &["alpha"])])).unwrap();
        store_index(key("fox"), build(vec![session("other", &["beta"])])).unwrap();
        // Two concurrent misses can return independently; the last replaces old.
        store_index(key("owl"), build(vec![session("new", &["alpha"])])).unwrap();
        {
            let cache = INDEXES.lock().unwrap();
            assert_eq!(cache.len(), 2);
            assert_eq!(cache[0].0.bot, "fox");
            assert_eq!(cache[1].1.sessions[0].id, "new");
        }
        let mut oversized = build(vec![session("huge", &["alpha"])]);
        oversized.sessions[0].bytes = INDEX_BYTES;
        store_index(key("owl"), oversized).unwrap();
        let retained = take_index(&key("owl")).unwrap();
        assert_eq!(retained.sessions[0].id, "new");
        assert!(take_index(&key("fox")).is_some());
        assert!(INDEXES.lock().unwrap().is_empty());
    }
}
