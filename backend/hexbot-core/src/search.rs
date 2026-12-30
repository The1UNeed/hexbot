//! `hexbot.search`: what was said in every chat and room, and the files and
//! visuals in them, for the search box over the list of bots. Search inside
//! one conversation happens in the apps, on the messages they hold.
//!
//! Matching is the apps' own (`apps/web/src/lib/search.ts`): every word must
//! appear, and case and accents do not matter.

use std::{
    collections::{BTreeMap, HashSet},
    path::Path,
};

use serde::Deserialize;
use serde_json::{Value, json};
use unicode_normalization::{UnicodeNormalization, char::is_combining_mark};

use crate::{Error, Result, common, db, runtime_store};

/// The tools that put a file or visual in the chat, for SQL.
macro_rules! showing_tools {
    () => {
        "('hexbot_share_file','hexbot_show_html','image_generate','text_to_speech','video_generate')"
    };
}
pub(crate) use showing_tools;

/// The rows of `native_messages` search reads: what you and the bot said, and
/// the tool rows that say whether a file or a visual reached the chat. The
/// index holds only these, so years of tool output cost nothing. A query
/// uses the index only while its words are exactly these.
macro_rules! searched {
    () => {
        concat!(
            "CASE WHEN json_valid(message_json) THEN json_extract(message_json,'$.role') IN ('user','assistant') OR json_extract(message_json,'$.name') IN ",
            showing_tools!(),
            " OR json_extract(message_json,'$.nested_calls') IS NOT NULL ELSE 0 END"
        )
    };
}
/// One chat's rows, newest first, without those a retry took back.
const CHAT: &str = concat!(
    "SELECT message_json FROM native_messages WHERE session_id=?1 AND ",
    searched!(),
    " AND NOT EXISTS(SELECT 1 FROM native_pi_journal p WHERE p.session_id=native_messages.session_id AND p.projection_seq=native_messages.seq AND p.active=0) ORDER BY seq DESC"
);
pub(crate) const INDEX: &str = concat!(
    "CREATE INDEX IF NOT EXISTS idx_native_messages_search ON native_messages(session_id,seq) WHERE ",
    searched!(),
    ";"
);

/// Results of each kind from one conversation, so a busy one cannot hide the rest.
const PER_CONVERSATION: usize = 20;
const LIMIT: usize = 50;
/// Characters of a message shown around the first match.
const SNIPPET: usize = 120;
const QUERY_LIMIT: usize = 200;
const ATTACHED: &str = "\n\nAttached files:\n";
/// The tools whose result names the file they made (`apps/web/src/lib/media.ts`).
const MEDIA_TOOLS: [&str; 3] = ["image_generate", "text_to_speech", "video_generate"];

fn fold_char(c: char, out: &mut String) {
    if c.is_ascii() {
        out.push(c.to_ascii_lowercase());
    } else if c == 'ς' {
        out.push('σ');
    } else {
        out.extend(c.to_lowercase().nfd().filter(|c| !is_combining_mark(*c)));
    }
}

/// Lower case without accents: "Café" finds "cafe".
fn fold(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    text.chars().for_each(|c| fold_char(c, &mut out));
    out
}

pub(crate) fn terms(query: &str) -> Vec<String> {
    fold(query).split_whitespace().map(str::to_owned).collect()
}

pub(crate) fn matches(text: &str, terms: &[String]) -> bool {
    let text = fold(text);
    terms.iter().all(|term| text.contains(term))
}

/// The text around the first match, or none when a word is missing.
fn snippet(text: &str, terms: &[String]) -> Option<String> {
    if !matches(text, terms) {
        return None;
    }
    let flat: Vec<char> = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect();
    let mut folded = String::new();
    // Where each character starts once folded, to find the match in `flat`.
    let starts: Vec<usize> = flat
        .iter()
        .map(|c| {
            let at = folded.len();
            fold_char(*c, &mut folded);
            at
        })
        .collect();
    let first = terms.iter().filter_map(|term| folded.find(term)).min()?;
    let first = starts.partition_point(|at| *at <= first).saturating_sub(1);
    let mut start = first.saturating_sub(SNIPPET / 3);
    // Begin at a word, not in the middle of one.
    if start > 0
        && let Some(space) = flat[start - 1..first].iter().position(|c| *c == ' ')
    {
        start += space;
    }
    let end = flat.len().min(start + SNIPPET);
    Some(format!(
        "{}{}{}",
        if start > 0 { "…" } else { "" },
        flat[start..end].iter().collect::<String>().trim(),
        if end < flat.len() { "…" } else { "" }
    ))
}

/// A page's words, as the apps read them (`visualText`).
fn page_text(html: &str) -> String {
    static NOISE: std::sync::LazyLock<regex::Regex> = std::sync::LazyLock::new(|| {
        regex::Regex::new(r"(?is)<script\b.*?</script>|<style\b.*?</style>|<[^>]+>").unwrap()
    });
    NOISE
        .replace_all(html, " ")
        .replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
}

/// The file's own name: what the daemon kept as `<32-hex id>-<name>`, or the
/// last part of the path.
fn file_name(path: &str) -> &str {
    let name = path.rsplit(['/', '\\']).next().unwrap_or(path);
    match name.split_at_checked(33) {
        Some((id, rest))
            if !rest.is_empty()
                && id.ends_with('-')
                && id[..32].bytes().all(|b| b.is_ascii_hexdigit()) =>
        {
            rest
        }
        _ => name,
    }
}

/// A file the daemon kept for a message, as the apps tell it from words.
fn kept(path: &str) -> bool {
    path.strip_suffix(file_name(path))
        .and_then(|rest| rest.len().checked_sub(33).and_then(|at| rest.get(..at)))
        .is_some_and(|dir| dir.ends_with("/attachments/") || dir.ends_with("\\attachments\\"))
}

#[derive(Deserialize)]
struct Row {
    #[serde(default)]
    role: Value,
    #[serde(default)]
    name: Value,
    #[serde(default)]
    text: Value,
    #[serde(default)]
    content: Value,
    #[serde(default)]
    display_kind: Value,
    #[serde(default)]
    custom_type: Value,
    #[serde(default)]
    dream: Value,
    #[serde(default)]
    row_id: Value,
    #[serde(default)]
    timestamp: Value,
    #[serde(default)]
    image_paths: Value,
    #[serde(default)]
    tool_calls: Value,
    #[serde(default)]
    tool_call_id: Value,
    #[serde(default)]
    occurrence_id: Value,
    #[serde(default)]
    is_error: Value,
    #[serde(default)]
    nested_calls: Value,
}

/// Each kind stops one past `PER_CONVERSATION`, which says there was more.
#[derive(Default)]
struct Found {
    messages: Vec<Value>,
    files: Vec<Value>,
    visuals: Vec<Value>,
}

impl Found {
    fn full(&self) -> bool {
        [&self.messages, &self.files, &self.visuals]
            .iter()
            .all(|hits| hits.len() > PER_CONVERSATION)
    }
    fn file(&mut self, place: &Value, path: &str, terms: &[String]) {
        if self.files.len() <= PER_CONVERSATION
            && matches(file_name(path), terms)
            // One known only by its name is another file in another message.
            && !self.files.iter().any(|hit| {
                hit["path"] == path && (hit["id"] == place["id"] || path != file_name(path))
            })
        {
            self.files
                .push(with(place, json!({"name":file_name(path),"path":path})));
        }
    }
    /// A file or visual a bot's tool put in the chat.
    fn call(&mut self, place: &Value, name: &str, args: &Value, terms: &[String]) {
        if name == "hexbot_share_file" {
            let paths = args["paths"].as_array().cloned();
            for path in paths.unwrap_or_else(|| vec![args["path"].clone()]) {
                if let Some(path) = path.as_str() {
                    self.file(place, path, terms);
                }
            }
        } else if name == "hexbot_show_html" && self.visuals.len() <= PER_CONVERSATION {
            let title = args["title"].as_str().unwrap_or("");
            let text = page_text(args["html"].as_str().unwrap_or(""));
            if matches(&format!("{title} {text}"), terms) {
                let snippet = snippet(&text, terms).unwrap_or_default();
                self.visuals
                    .push(with(place, json!({"title":title,"snippet":snippet})));
            }
        }
    }
}

fn with(place: &Value, more: Value) -> Value {
    let mut hit = place.clone();
    if let (Some(hit), Value::Object(more)) = (hit.as_object_mut(), more) {
        hit.extend(more);
    }
    hit
}

/// What a chat's tool rows say about the message that made the calls.
#[derive(Default)]
struct Calls {
    /// The ones that worked. A provider may use one id for several calls;
    /// the daemon's own id, on rows that have it, tells them apart.
    worked: HashSet<String>,
    /// Those that ran inside another call; their results are not kept.
    nested: Vec<Value>,
    /// The files they made.
    made: Vec<String>,
}

impl Calls {
    fn add(&mut self, row: &Row) {
        for call in row.nested_calls["calls"].as_array().into_iter().flatten() {
            if call["status"] != "error" {
                self.nested.push(call.clone());
            }
        }
        if row.is_error == true {
            return;
        }
        if MEDIA_TOOLS.iter().any(|tool| row.name == *tool) {
            let result = json!([row.text, row.content]);
            crate::runtime::media::generated(&result, &mut |path| self.made.push(path.to_owned()));
        }
        if let Some(id) = row.occurrence_id.as_str().or(row.tool_call_id.as_str()) {
            self.worked.insert(id.to_owned());
        }
    }
}

/// One chat, from its rows newest first.
fn chat(
    rows: impl Iterator<Item = Result<Row>>,
    section: &str,
    bot: &str,
    terms: &[String],
) -> Result<Found> {
    let mut found = Found::default();
    let mut calls = Calls::default();
    for row in rows {
        let row = row?;
        if row.role != "user" && row.role != "assistant" {
            calls.add(&row);
            continue;
        }
        let user = row.role == "user";
        // Tool rows follow the message that made the calls, so these are its
        // own; what was said meanwhile, as a job's report is, made none.
        let made_calls = row.tool_calls.as_array().is_some_and(|c| !c.is_empty());
        let calls = if user || !made_calls {
            Calls::default()
        } else {
            std::mem::take(&mut calls)
        };
        // A dream report is shown in the chat, not said in it.
        if row.display_kind == "hidden" || !row.custom_type.is_null() || row.dream == true {
            continue;
        }
        let place = json!({
            "bot":bot,"section_id":section,"id":row.row_id,"at":row.timestamp,
            "author":if user { Value::Null } else { json!(bot) },
        });
        let said = row
            .text
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| runtime_store::text(&row.content));
        let mut text = said.as_str();
        if user {
            // The daemon's list comes last; the user may have typed the same words.
            let attached = text
                .rsplit_once(ATTACHED)
                .or_else(|| Some(("", text.strip_prefix(&ATTACHED[2..])?)));
            if let Some((words, files)) = attached
                && !files.is_empty()
                && files.lines().all(kept)
            {
                text = words;
                for path in files.lines() {
                    found.file(&place, path, terms);
                }
            }
            for path in row
                .image_paths
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(Value::as_str)
            {
                found.file(&place, path, terms);
            }
        } else {
            for path in &calls.made {
                found.file(&place, path, terms);
            }
            for call in &calls.nested {
                found.call(
                    &place,
                    call["name"].as_str().unwrap_or(""),
                    &call["arguments"],
                    terms,
                );
            }
            for call in row.tool_calls.as_array().into_iter().flatten() {
                if ![&call["occurrence_id"], &call["id"]]
                    .iter()
                    .filter_map(|id| id.as_str())
                    .any(|id| calls.worked.contains(id))
                {
                    continue;
                }
                let function = &call["function"];
                let args = match function["arguments"].as_str() {
                    Some(args) => serde_json::from_str(args).unwrap_or_default(),
                    None => function["arguments"].clone(),
                };
                found.call(
                    &place,
                    function["name"].as_str().unwrap_or(""),
                    &args,
                    terms,
                );
            }
        }
        if found.messages.len() <= PER_CONVERSATION
            && let Some(snippet) = snippet(text, terms)
        {
            found
                .messages
                .push(with(&place, json!({"snippet":snippet})));
        }
        if found.full() {
            break;
        }
    }
    Ok(found)
}

fn opened(
    conn: &rusqlite::Connection,
    section: &str,
    bot: &str,
    terms: &[String],
) -> Result<Found> {
    let mut stmt = conn.prepare_cached(CHAT)?;
    let rows = stmt.query_map([section], |row| {
        // One damaged row must not end the search.
        Ok(serde_json::from_str(row.get_ref(0)?.as_str().unwrap_or("")).ok())
    })?;
    let rows = rows.filter_map(|row| row.map_err(Error::from).transpose());
    chat(rows, section, bot, terms)
}

/// A chat an earlier build kept and nobody opened since. A result carries the
/// id its row gets when the chat opens.
fn unopened(rows: Vec<Value>, section: &str, bot: &str, terms: &[String]) -> Result<Found> {
    let rows = rows.into_iter().rev().filter_map(|mut row| {
        let content = row["content"].as_str().unwrap_or("");
        let blocks = serde_json::from_str(content).ok().filter(Value::is_array);
        row["text"] = json!(blocks.map_or_else(|| content.to_owned(), |b| runtime_store::text(&b)));
        row["row_id"] = json!(format!("legacy-{}", row["id"]));
        row["name"] = row["tool_name"].take();
        row["tool_calls"] =
            serde_json::from_str(row["tool_calls"].as_str().unwrap_or("")).unwrap_or_default();
        serde_json::from_value(row).ok().map(Ok)
    });
    chat(rows, section, bot, terms)
}

fn room(conn: &rusqlite::Connection, room: &str, terms: &[String]) -> Result<Found> {
    let mut found = Found::default();
    let mut stmt = conn.prepare_cached(
        "SELECT seq,actor_kind,actor_id,payload_json,created_at FROM room_events WHERE room_id=? AND kind IN ('message.user','message.bot') ORDER BY seq DESC",
    )?;
    let mut rows = stmt.query([room])?;
    while let Some(row) = rows.next()? {
        let Ok(payload) = serde_json::from_str::<Value>(row.get_ref(3)?.as_str().unwrap_or(""))
        else {
            continue;
        };
        let mut place = json!({
            "room_id":room,
            "id":row.get::<_, i64>(0)?.to_string(),
            "at":row.get::<_, Option<f64>>(4)?,
            "author":row.get::<_, Option<String>>(2)?,
        });
        // Someone in a Discord channel is known only by what the message says.
        if row.get_ref(1)?.as_str().ok() == Some("discord") {
            place["author_name"] = payload["author"]["name"].clone();
        }
        for file in payload["attachments"].as_array().into_iter().flatten() {
            let path = file["path"].as_str().or(file["name"].as_str());
            if let Some(path) = path {
                found.file(&place, path, terms);
            }
        }
        if found.messages.len() <= PER_CONVERSATION
            && let Some(snippet) = snippet(payload["text"].as_str().unwrap_or(""), terms)
        {
            found
                .messages
                .push(with(&place, json!({"snippet":snippet})));
        }
    }
    Ok(found)
}

/// `{query}` in every chat and room of the caller: `messages`, `files` and
/// `visuals`, each newest first. `more` says a kind had results left out. A
/// hit names its `bot` and `section_id`, or its `room_id`, and the message's
/// `id` there: its `row_id` in a chat, its `seq` in a room.
pub fn call(home: &Path, caller: &str, p: &Value) -> Result<Value> {
    common::user(home, caller)?;
    let query = p["query"]
        .as_str()
        .ok_or_else(|| Error::new(4200, "missing parameter: query"))?;
    let query: String = query.chars().take(QUERY_LIMIT).collect();
    let terms = terms(&query);
    let mut all: BTreeMap<&str, Vec<Value>> = BTreeMap::new();
    let mut more = false;
    let mut add = |found: Found| {
        for (kind, mut hits) in [
            ("messages", found.messages),
            ("files", found.files),
            ("visuals", found.visuals),
        ] {
            more |= hits.len() > PER_CONVERSATION;
            hits.truncate(PER_CONVERSATION);
            all.entry(kind).or_default().extend(hits);
        }
    };
    if !terms.is_empty() {
        let conn = db::open(home)?;
        let native = runtime_store::open(home)?;
        for (section, bot) in crate::catalog::searchable_chats(home, &conn, &native, caller)? {
            add(opened(&native, &section, &bot, &terms)?);
            let rows = crate::catalog::unopened_chat(home, &bot, &section);
            add(unopened(rows, &section, &bot, &terms)?);
        }
        let rooms = conn
            .prepare("SELECT id FROM rooms WHERE owner_id=? AND archived_at IS NULL")?
            .query_map([caller], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for id in rooms {
            add(room(&conn, &id, &terms)?);
        }
    }
    let mut kind = |name: &str| {
        let mut hits = all.remove(name).unwrap_or_default();
        hits.sort_by(|a, b| {
            let at = |hit: &Value| hit["at"].as_f64().unwrap_or(0.0);
            at(b).total_cmp(&at(a))
        });
        more |= hits.len() > LIMIT;
        hits.truncate(LIMIT);
        hits
    };
    let (messages, files, visuals) = (kind("messages"), kind("files"), kind("visuals"));
    Ok(json!({"messages":messages,"files":files,"visuals":visuals,"more":more}))
}

#[cfg(test)]
#[path = "search_tests.rs"]
mod tests;
