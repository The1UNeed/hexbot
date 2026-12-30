//! What a job that waits for an event looks at: new mail, events about to
//! start and new GitHub issues and pull requests, in the connectors its bot
//! has on, or one page, connector read or plugin tool the bot chose. Reading
//! only, with the functions the bot's own tools use. When to look and what to
//! do with it is `job_triggers.rs`.
use super::*;
use crate::{caldav, calendar, imap, mail, search};
use chrono::{DateTime, Local, NaiveDateTime, TimeZone, Utc};

/// One thing that happened, as a poll found it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Found {
    /// The same thing has the same key at the next poll.
    pub key: String,
    /// When it happened, in Unix seconds.
    pub at: f64,
    /// Its place in a mailbox that numbers its messages, which holds even
    /// when the sender's clock is wrong.
    pub number: Option<(String, u32)>,
    pub data: Value,
}

/// How many of the newest a poll reads, the most a mailbox search gives.
const NEWEST: usize = 20;
/// The most a calendar answer gives: what runs already or all day is in it too.
const EVENTS: usize = 100;
/// The same for issues, whose answer holds the whole text of each.
const ISSUES: usize = 30;
const ISSUES_CAP: usize = 8 * 1024 * 1024;

/// What a job is told when all `count` things a look could read came after the
/// last look at `after`: after a sleep or a burst there may be more.
fn gap(source: &str, count: usize, most: usize, oldest: f64, after: f64) -> Option<Found> {
    (count >= most && oldest > after).then(|| Found {
        key: format!("more:{source}:{after}"),
        at: crate::common::now(),
        number: None,
        data: json!({"note":format!(
            "More may have arrived in {source} than Hexbot listed here. Look for the rest yourself, from {} on.",
            calendar::instant_text(Utc.timestamp_opt(after as i64, 0).single().unwrap_or_default())
        )}),
    })
}
fn oldest(found: impl Iterator<Item = Found>) -> f64 {
    found.map(|item| item.at).fold(f64::INFINITY, f64::min)
}

/// Everything `schedule` could start on now; the last look was at `after`. An
/// account that can't be read is an error only when no other could be: the
/// second value then says so.
pub(crate) async fn poll(
    home: &Path,
    bot: &str,
    schedule: &Value,
    after: f64,
) -> Result<(Vec<Found>, Option<Error>)> {
    let filter = schedule["filter"].as_str().unwrap_or("");
    let letters = |account: &str, rows: Vec<Value>| -> Vec<Found> {
        let oldest = oldest(rows.iter().filter_map(|row| letter(account, row, "")));
        rows.iter()
            .filter_map(|row| letter(account, row, filter))
            .chain(gap(account, rows.len(), NEWEST, oldest, after))
            .collect()
    };
    let mut found = vec![];
    let mut failed = None;
    let mut read = 0;
    let mut add = |result: Result<Vec<Found>>| match result {
        Ok(items) => {
            read += 1;
            found.extend(items);
        }
        Err(error) => failed = Some(error),
    };
    match schedule["source"].as_str() {
        Some("mail") => {
            // Gmail asks once more for each message it lists, so only for those
            // since the last look, with an hour for mail that shows up late.
            let recent = format!("in:inbox after:{}", (after - 3600.0).max(0.0) as i64);
            for svc in account_tool::on(home, bot, mail_tool::CONNECTORS)? {
                let query = if svc.google() { recent.as_str() } else { "" };
                add(mail::search(home, svc, query, NEWEST)
                    .await
                    .map(|rows| letters(svc.provider.id, rows)));
            }
            if imap::on(home, bot)? {
                let rows =
                    async { imap::search(&imap::config(home, Some(bot))?, "", NEWEST).await }.await;
                add(rows.map(|rows| letters(imap::ID, rows)));
            }
        }
        Some("calendar") => {
            let now = Utc::now();
            let ahead = schedule["minutes"].as_i64().unwrap_or(15) + 1;
            let from = calendar::instant_text(now - chrono::Duration::minutes(2));
            let to = calendar::instant_text(now + chrono::Duration::minutes(ahead));
            let (from, to) = (Some(from.as_str()), Some(to.as_str()));
            for svc in account_tool::on(home, bot, CALENDARS)? {
                // Outlook's own zone names say nothing here, so it answers in UTC.
                add(
                    calendar::list_in(home, svc, from, to, "", None, EVENTS, None)
                        .await
                        .map(|answer| starting(&answer, now, ahead, filter)),
                );
            }
            if caldav_on(home, bot)? {
                let answer = async {
                    caldav::list(
                        &caldav::config(home, Some(bot))?,
                        from,
                        to,
                        "",
                        None,
                        EVENTS,
                    )
                    .await
                }
                .await;
                add(answer.map(|answer| starting(&answer, now, ahead, filter)));
            }
        }
        Some("change") => {
            let shown = snapshot(home, bot, &schedule["watch"]).await?;
            return Ok((
                vec![Found {
                    key: String::new(),
                    at: 0.0,
                    number: None,
                    data: shown,
                }],
                None,
            ));
        }
        Some("github") => {
            let repo = required(schedule, "repo")?;
            let args = json!({
                "connector":"github","method":"GET",
                "path":format!("/repos/{repo}/issues?state=all&sort=created&direction=desc&per_page={ISSUES}"),
            });
            add(
                connector_tool::request_up_to(home, bot, &args, false, ISSUES_CAP)
                    .await
                    .and_then(|answer| {
                        let all = opened(&answer, repo, None, "")?;
                        let mut found = opened(&answer, repo, schedule["only"].as_str(), filter)?;
                        let count = all.len();
                        found.extend(gap(repo, count, ISSUES, oldest(all.into_iter()), after));
                        Ok(found)
                    }),
            );
        }
        _ => return Err(Error::new(4202, "invalid event source")),
    }
    if read == 0 {
        return Err(match failed {
            Some(error) => error,
            None => missing(schedule),
        });
    }
    Ok((found, failed))
}

const CALENDARS: &[(&str, &str)] = &[
    (crate::accounts::GOOGLE, "google_calendar"),
    (crate::accounts::MICROSOFT, "outlook_calendar"),
];
fn caldav_on(home: &Path, bot: &str) -> Result<bool> {
    Ok(crate::connectors::enabled(home, bot, caldav::ID)?
        && crate::connectors::set_up(home, Some(bot), caldav::ID)?)
}

fn missing(schedule: &Value) -> Error {
    Error::new(
        4210,
        match schedule["source"].as_str() {
            Some("mail") => {
                "This bot has no mail to watch. Turn on Gmail, Outlook or IMAP mail for it in Settings, Plugins."
            }
            Some("calendar") => {
                "This bot has no calendar to watch. Turn on Google Calendar, Outlook Calendar or a CalDAV calendar for it in Settings, Plugins."
            }
            _ => {
                "This bot can't read GitHub. Turn it on for the bot and add a token in Settings, Plugins."
            }
        },
    )
}

/// Refuses an event job its bot has no connector for, when it is made.
pub(crate) fn check(home: &Path, bot: &str, schedule: &Value) -> Result<()> {
    let ready = match schedule["source"].as_str() {
        Some("mail") => {
            !account_tool::on(home, bot, mail_tool::CONNECTORS)?.is_empty() || imap::on(home, bot)?
        }
        Some("calendar") => {
            !account_tool::on(home, bot, CALENDARS)?.is_empty() || caldav_on(home, bot)?
        }
        _ => {
            crate::connectors::enabled(home, bot, "github")?
                && crate::connectors::credentials(home, bot)?
                    .get("HEXBOT_GITHUB_TOKEN")
                    .is_some_and(|key| !key.is_empty())
        }
    };
    if ready {
        Ok(())
    } else {
        Err(missing(schedule))
    }
}

/// Every word of `filter` is in the item; `from:` and `subject:` look only there.
fn wanted(filter: &str, all: &str, fields: &[(&str, &str)]) -> bool {
    search::terms(filter).iter().all(|term| {
        for (name, text) in fields {
            if let Some(word) = term.strip_prefix(&format!("{name}:")) {
                return search::matches(text, &[word.to_owned()]);
            }
        }
        search::matches(all, std::slice::from_ref(term))
    })
}

fn moment(text: &str) -> Option<f64> {
    DateTime::parse_from_rfc3339(text)
        .or_else(|_| DateTime::parse_from_rfc2822(text))
        .ok()
        .map(|at| at.timestamp() as f64)
}

/// A message, from a row of `mail::search` or `imap::search`.
fn letter(account: &str, row: &Value, filter: &str) -> Option<Found> {
    let text = |key: &str| row[key].as_str().unwrap_or("").to_owned();
    let (from, subject, snippet) = (text("from"), text("subject"), text("snippet"));
    if !wanted(
        filter,
        &format!("{from} {subject} {snippet}"),
        &[("from", &from), ("subject", &subject)],
    ) {
        return None;
    }
    let id = row["id"].as_str()?;
    let received = row["received_at"].as_str().unwrap_or("");
    let date = text("date");
    Some(Found {
        key: format!("{account}:{id}"),
        at: moment(received).or_else(|| moment(&date)).unwrap_or(0.0),
        number: (account == imap::ID)
            .then(|| imap::number(id))
            .flatten()
            .map(|(mailbox, uid)| (format!("{account}:{mailbox}"), uid)),
        data: json!({"account":account,"id":id,"from":from,"subject":subject,"date":date,"snippet":snippet}),
    })
}

/// The events of a calendar answer that start by `ahead` minutes from now.
fn starting(answer: &Value, now: DateTime<Utc>, ahead: i64, filter: &str) -> Vec<Found> {
    let account = answer["account"].as_str().unwrap_or("");
    let mut found = vec![];
    for event in answer["events"].as_array().into_iter().flatten() {
        // CalDAV calendars may each have their own.
        let zone = event["time_zone"].as_str().or(answer["time_zone"].as_str());
        let zone = zone.unwrap_or("");
        // A day without a time doesn't start in fifteen minutes.
        let Some(local) = event["start"]
            .as_str()
            .and_then(|s| NaiveDateTime::parse_from_str(s, "%Y-%m-%dT%H:%M:%S").ok())
        else {
            continue;
        };
        // A zone with a name only its service knows is read as this computer's.
        let start = match zone.parse::<chrono_tz::Tz>() {
            Ok(zone) => zone
                .from_local_datetime(&local)
                .earliest()
                .map(|at| at.with_timezone(&Utc)),
            Err(_) => Local
                .from_local_datetime(&local)
                .earliest()
                .map(|at| at.with_timezone(&Utc)),
        };
        let Some(start) = start else { continue };
        let title = event["title"].as_str().unwrap_or("");
        let all = format!(
            "{title} {} {}",
            event["location"].as_str().unwrap_or(""),
            event["description"].as_str().unwrap_or("")
        );
        if start < now - chrono::Duration::minutes(2)
            || start > now + chrono::Duration::minutes(ahead)
            || !wanted(filter, &all, &[("title", title)])
        {
            continue;
        }
        let mut data = event.clone();
        data["account"] = json!(account);
        data["time_zone"] = json!(zone);
        if zone == "UTC" {
            // More likely the user's than UTC is.
            data["starts_at"] = json!(start.with_timezone(&Local).to_rfc3339());
        }
        found.push(Found {
            key: format!(
                "{account}:{}:{}",
                event["id"].as_str().unwrap_or(""),
                start.timestamp()
            ),
            at: start.timestamp() as f64,
            number: None,
            data,
        });
    }
    found
}

/// The issues and pull requests in GitHub's answer; it lists both as issues.
fn opened(answer: &Value, repo: &str, only: Option<&str>, filter: &str) -> Result<Vec<Found>> {
    let status = answer["status"].as_u64().unwrap_or(0);
    if status != 200 {
        return Err(Error::new(
            5240,
            match status {
                401 => "GitHub refused the token. Add a new one in Settings, Plugins.".to_owned(),
                403 if answer["body"]
                    .as_str()
                    .is_some_and(|body| body.contains("rate limit")) =>
                {
                    "GitHub asked Hexbot to slow down.".to_owned()
                }
                403 | 404 => format!("GitHub has no {repo} this token can read."),
                429 => "GitHub asked Hexbot to slow down.".to_owned(),
                _ => format!("GitHub answered with an error ({status})."),
            },
        ));
    }
    let rows: Vec<Value> = serde_json::from_str(answer["body"].as_str().unwrap_or(""))
        .map_err(|_| Error::new(5240, "GitHub's answer could not be read."))?;
    let mut found = vec![];
    for row in rows {
        let pull = row["pull_request"].is_object();
        if only.is_some_and(|only| (only == "pulls") != pull) {
            continue;
        }
        let text = |value: &Value| value.as_str().unwrap_or("").to_owned();
        let (title, body, author) = (
            text(&row["title"]),
            text(&row["body"]),
            text(&row["user"]["login"]),
        );
        if !wanted(
            filter,
            &format!("{title} {body} {author}"),
            &[("from", &author), ("title", &title)],
        ) {
            continue;
        }
        found.push(Found {
            key: format!("{repo}#{}", row["number"]),
            at: moment(row["created_at"].as_str().unwrap_or("")).unwrap_or(0.0),
            number: None,
            data: json!({
                "kind":if pull {"pull request"} else {"issue"},
                "repo":repo,"number":row["number"],"title":title,"author":author,
                "url":row["html_url"],"created_at":row["created_at"],
                "body":body.chars().take(4_000).collect::<String>(),
            }),
        });
    }
    Ok(found)
}

/// Longest answer a watched source may give: it is kept to compare with.
const SHOWN_CAP: usize = 256 * 1024;

/// A request's `watch`, with nothing in it the daemon won't use: what the job
/// is for, in words, and one thing to read.
pub(crate) fn watch(asked: &Value) -> Result<Value> {
    let what = required(asked, "what")?.trim();
    if what.is_empty() || what.chars().count() > 300 {
        return Err(Error::new(
            4202,
            "Say in watch.what, in a few words, what the job waits for.",
        ));
    }
    let keys: &[&str] = if asked["url"].is_string() {
        &["url"]
    } else if asked["connector"].is_string() {
        required(asked, "path")?;
        &["connector", "method", "path", "body"]
    } else if asked["server"].is_string() {
        required(asked, "tool")?;
        &["server", "tool", "args"]
    } else {
        return Err(Error::new(
            4202,
            "watch needs a url, a connector and path, or a server and tool.",
        ));
    };
    let mut watch = json!({"what":what});
    for key in keys {
        if !asked[*key].is_null() {
            watch[*key] = asked[*key].clone();
        }
    }
    Ok(watch)
}

/// What a watched source shows now: its JSON, or its lines of text.
pub(crate) async fn snapshot(home: &Path, bot: &str, watch: &Value) -> Result<Value> {
    let text = if let Some(url) = watch["url"].as_str() {
        let page = common::page(home, bot, url).await?;
        let page = page.trim_start_matches('\u{feff}');
        if page.trim_start().starts_with('<') {
            // Feeds wrap their titles in CDATA, which reads as one long tag.
            mail::html_text(&page.replace("<![CDATA[", "").replace("]]>", ""))
        } else {
            page.to_owned()
        }
    } else if watch["connector"].is_string() {
        let mut args = watch.clone();
        if args["method"].is_null() {
            args["method"] = json!("GET");
        }
        let answer = connector_tool::request(home, bot, &args, false).await?;
        let status = answer["status"].as_u64().unwrap_or(0);
        if !(200..300).contains(&status) {
            return Err(Error::new(
                5240,
                format!(
                    "{} answered with an error ({status}).",
                    watch["connector"].as_str().unwrap_or("")
                ),
            ));
        }
        answer["body"].as_str().unwrap_or("").to_owned()
    } else {
        let (server, tool) = (required(watch, "server")?, required(watch, "tool")?);
        let args = match &watch["args"] {
            Value::Null => json!({}),
            args => args.clone(),
        };
        let answer = crate::connectors::mcp_read(home, bot, server, tool, args).await?;
        let text = answer["content"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|part| part["text"].as_str())
            .collect::<Vec<_>>()
            .join("\n");
        if answer["isError"] == true {
            return Err(Error::new(
                5240,
                format!("{server}: {}", text.chars().take(300).collect::<String>()),
            ));
        }
        text
    };
    // A page drawn by scripts has no words here: its changes would never show.
    if text.trim().is_empty() {
        return Err(Error::new(
            5240,
            "Its answer is empty, so there is nothing to watch. Watch something else that shows it.",
        ));
    }
    if text.len() > SHOWN_CAP {
        return Err(Error::new(
            4202,
            "Its answer is too long to watch. Watch something narrower.",
        ));
    }
    Ok(match serde_json::from_str(&text) {
        Ok(shown @ (Value::Object(_) | Value::Array(_))) => shown,
        _ => text
            .lines()
            .map(str::trim)
            .filter(|line| !line.is_empty())
            .collect(),
    })
}

/// What is new or different in `now`, and what is gone from it; none when
/// only the order changed.
pub(crate) fn changes(before: &Value, now: &Value) -> Option<Value> {
    fn compare(before: &Value, now: &Value, new: &mut Vec<Value>, gone: &mut Vec<Value>) {
        match (before, now) {
            _ if before == now => {}
            (Value::Array(before), Value::Array(now)) => {
                // A whole item says more than the one field of it that changed.
                new.extend(beyond(now, before, Value::to_string));
                gone.extend(beyond(before, now, identity));
            }
            (Value::Object(before), Value::Object(now)) => {
                for (key, value) in now {
                    match before.get(key) {
                        Some(old) if old == value => {}
                        Some(old @ (Value::Object(_) | Value::Array(_)))
                            if value.is_object() || value.is_array() =>
                        {
                            compare(old, value, new, gone)
                        }
                        _ => new.push(json!({key:value})),
                    }
                }
                gone.extend(
                    before
                        .iter()
                        .filter(|(key, _)| !now.contains_key(*key))
                        .map(|(key, value)| json!({key:value})),
                );
            }
            _ => new.push(now.clone()),
        }
    }
    let (mut new, mut gone) = (vec![], vec![]);
    compare(before, now, &mut new, &mut gone);
    if new.is_empty() && gone.is_empty() {
        return None;
    }
    let mut changed = json!({"new_or_changed":new});
    if !gone.is_empty() {
        changed["gone"] = json!(gone);
    }
    Some(changed)
}
/// The items of `these` that `those` does not have, or not as often.
fn beyond(these: &[Value], those: &[Value], key: fn(&Value) -> String) -> Vec<Value> {
    let mut left = std::collections::HashMap::<String, usize>::new();
    for item in those {
        *left.entry(key(item)).or_default() += 1;
    }
    these
        .iter()
        .filter(|item| match left.get_mut(&key(item)) {
            Some(n) if *n > 0 => {
                *n -= 1;
                false
            }
            _ => true,
        })
        .cloned()
        .collect()
}
/// An item is the same one while its id is, or while nothing in it changed.
fn identity(item: &Value) -> String {
    match &item["id"] {
        Value::Null => item.to_string(),
        id => id.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mail_is_matched_by_its_words_and_dated_by_the_mailbox() {
        let row = json!({"id":"m1","from":"Ana Lima <ana@example.com>","subject":"Café invoice","date":"Mon, 01 Jan 2024 10:00:00 +0000","received_at":"2026-03-01T09:00:00+00:00","snippet":"Please pay"});
        let found = letter("google", &row, "from:ana invoice").unwrap();
        assert_eq!(found.key, "google:m1");
        assert_eq!(found.at, moment("2026-03-01T09:00:00Z").unwrap());
        assert_eq!(found.data["subject"], "Café invoice");
        assert!(letter("google", &row, "CAFE").is_some());
        assert!(letter("google", &row, "subject:ana").is_none());
        assert!(letter("google", &row, "from:bob").is_none());
    }

    #[test]
    fn only_events_about_to_start_are_found_in_their_own_zone() {
        let now = moment("2026-03-01T09:00:00Z").unwrap() as i64;
        let now = Utc.timestamp_opt(now, 0).unwrap();
        let event = |id: &str, start: &str| json!({"id":id,"title":"Standup","start":start});
        let answer = json!({"account":"google","time_zone":"Pacific/Auckland","events":[
            event("soon", "2026-03-01T22:10:00"),
            event("running", "2026-03-01T21:00:00"),
            event("later", "2026-03-01T23:00:00"),
            event("day", "2026-03-01"),
        ]});
        let found = starting(&answer, now, 17, "");
        assert_eq!(found.len(), 1);
        assert!(found[0].key.starts_with("google:soon:"));
        assert!(starting(&answer, now, 17, "retro").is_empty());
        // A calendar's own zone wins over the answer's.
        let mut there = event("there", "2026-03-01T04:10:00");
        there["time_zone"] = json!("America/New_York");
        let answer = json!({"account":"caldav","time_zone":"UTC","events":[
            there,
            event("here", "2026-03-01T09:10:00"),
        ]});
        let found = starting(&answer, now, 17, "");
        assert_eq!(found.len(), 2);
        assert_eq!(found[0].at, found[1].at);
    }

    #[test]
    fn a_change_is_the_items_that_are_new_different_or_gone() {
        let page = |id: u8, title: &str| json!({"id":id,"title":title});
        let before = json!({"count":2,"results":[page(1, "Plan"), page(2, "Budget")]});
        let same = json!({"results":[page(2, "Budget"), page(1, "Plan")],"count":2});
        assert_eq!(changes(&before, &same), None);
        let now = json!({"count":2,"results":[page(3, "Launch"), page(1, "Plan B")]});
        assert_eq!(
            changes(&before, &now).unwrap(),
            json!({"new_or_changed":[page(3, "Launch"), page(1, "Plan B")],"gone":[page(2, "Budget")]})
        );
        assert_eq!(
            changes(&json!(["Sold out", "€20"]), &json!(["In stock", "€20"])).unwrap(),
            json!({"new_or_changed":["In stock"],"gone":["Sold out"]})
        );
        // A second line like the first is a change too.
        assert_eq!(
            changes(&json!(["Order"]), &json!(["Order", "Order"])).unwrap(),
            json!({"new_or_changed":["Order"]})
        );
    }

    #[test]
    fn a_full_look_since_the_last_one_says_there_may_be_more() {
        assert!(gap("google", 20, 20, 100.0, 100.0).is_none());
        assert!(gap("google", 19, 20, 200.0, 100.0).is_none());
        let note = gap("google", 20, 20, 200.0, 100.0).unwrap().data["note"].to_string();
        assert!(note.contains("1970-01-01T00:01:40"), "{note}");
    }

    #[test]
    fn github_tells_issues_from_pull_requests() {
        let body = json!([
            {"number":8,"title":"Fix login","user":{"login":"ana"},"created_at":"2026-03-01T09:00:00Z","pull_request":{}},
            {"number":7,"title":"Login fails","user":{"login":"bob"},"created_at":"2026-03-01T08:00:00Z"},
        ]);
        let answer = json!({"status":200,"body":body.to_string()});
        let keys = |only, filter| {
            opened(&answer, "a/b", only, filter)
                .unwrap()
                .into_iter()
                .map(|f| f.key)
                .collect::<Vec<_>>()
        };
        assert_eq!(keys(None, ""), ["a/b#8", "a/b#7"]);
        assert_eq!(keys(Some("issues"), ""), ["a/b#7"]);
        assert_eq!(keys(Some("pulls"), ""), ["a/b#8"]);
        assert_eq!(keys(None, "from:bob login"), ["a/b#7"]);
        let refused = opened(&json!({"status":404,"body":""}), "a/b", None, "").unwrap_err();
        assert!(refused.message.contains("a/b"));
    }
}
