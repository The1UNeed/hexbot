//! The CalDAV calendar connector: any calendar that speaks CalDAV, such as
//! iCloud, Fastmail, Nextcloud or a server of the user's own, behind the same
//! `hexbot_calendar` as Google Calendar and Outlook Calendar.
//!
//! The user saves a user name and an app password in Settings, Plugins, as
//! connector fields in `.env`, which no bot shell reads, plus the server's
//! address for a service Hexbot doesn't know. The daemon sends every request,
//! so the model never sees the password. Every request is HTTPS, except to a
//! server on the daemon's own computer.
//!
//! Events come back as the calendar's own local time with its zone named,
//! as the other calendars do: the server expands repeating events into
//! instants (`<C:expand>`), and the calendar's own zone, which it describes
//! in `calendar-timezone`, turns them back into local times. A calendar with
//! no zone of its own is shown in UTC. An event's id is its resource on the
//! server, so a change to a repeating event changes every occurrence.
use crate::{
    Error, Result,
    calendar::{self, Change, Span, When},
};
use chrono::{DateTime, Datelike, Duration, NaiveDate, NaiveDateTime, NaiveTime, Utc, Weekday};
use reqwest::{Method, StatusCode};
use serde_json::{Value, json};
use std::path::Path;

/// The connector's id, its toolset, and the account `hexbot_calendar` names.
pub(crate) const ID: &str = "caldav";
/// What the connector is called where no service name fits.
pub(crate) const NAME: &str = "CalDAV calendar";

const URL: &str = "CALDAV_URL";
const USERNAME: &str = "CALDAV_USERNAME";
const PASSWORD: &str = "CALDAV_PASSWORD";

const MAX_EVENTS: usize = 100;
/// Calendars read when a list names none.
const MAX_CALENDARS: usize = 12;
/// The most of one answer read: a year of a busy calendar fits well within.
const BODY_CAP: usize = 8 * 1024 * 1024;
const TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);

/// A service whose server Hexbot knows, by the domains of its addresses.
const KNOWN: &[(&str, &[&str], &str)] = &[
    (
        "iCloud Calendar",
        &["icloud.com", "me.com", "mac.com"],
        "https://caldav.icloud.com/",
    ),
    (
        "Fastmail",
        &["fastmail.com", "fastmail.fm"],
        "https://caldav.fastmail.com/",
    ),
    (
        "Yahoo Calendar",
        &["yahoo.com", "ymail.com"],
        "https://caldav.calendar.yahoo.com/",
    ),
];

/// The calendar as the user set it up.
#[derive(Clone)]
pub(crate) struct Config {
    pub username: String,
    password: String,
    pub url: url::Url,
    /// The service as people call it: "iCloud Calendar", or "CalDAV calendar".
    pub name: String,
}

impl std::fmt::Debug for Config {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Config")
            .field("username", &self.username)
            .field("url", &self.url.as_str())
            .field("name", &self.name)
            .finish_non_exhaustive()
    }
}

fn loopback(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]")
}

/// A server address the user typed, as a URL Hexbot will talk to.
pub(crate) fn server_url(text: &str) -> Result<url::Url> {
    let text = text.trim();
    let bad = || {
        Error::new(
            4202,
            "The CalDAV server must be an address such as https://cloud.example.com/remote.php/dav.",
        )
    };
    let with_scheme = if text.contains("://") {
        text.to_owned()
    } else {
        format!("https://{text}")
    };
    let url = url::Url::parse(&with_scheme).map_err(|_| bad())?;
    let host = url.host_str().ok_or_else(bad)?;
    match url.scheme() {
        "https" => Ok(url),
        "http" if loopback(host) => Ok(url),
        "http" => Err(Error::new(
            4202,
            "The CalDAV server must use https://, except on this computer.",
        )),
        _ => Err(bad()),
    }
}

/// The calendar from its fields, for `bot` (its own values first) or the daemon.
pub(crate) fn config(home: &Path, bot: Option<&str>) -> Result<Config> {
    let get = |key| crate::connectors::value(home, bot, key);
    let not_set_up = || {
        Error::new(
            4210,
            format!(
                "{NAME} isn't set up. Add your user name and app password in Settings, Plugins."
            ),
        )
    };
    let username = get(USERNAME)?.ok_or_else(not_set_up)?.trim().to_owned();
    let password = get(PASSWORD)?.ok_or_else(not_set_up)?;
    let domain = username
        .rsplit_once('@')
        .map(|(_, d)| d.to_ascii_lowercase())
        .unwrap_or_default();
    let known = KNOWN.iter().find(|k| k.1.contains(&domain.as_str()));
    let (url, name) = match get(URL)?.filter(|u| !u.trim().is_empty()) {
        Some(text) => {
            let url = server_url(&text)?;
            let name = KNOWN
                .iter()
                .find(|k| {
                    url::Url::parse(k.2)
                        .ok()
                        .and_then(|u| u.host_str().map(str::to_owned))
                        == url.host_str().map(str::to_owned)
                })
                .map_or(NAME, |k| k.0);
            (url, name)
        }
        None => match known {
            Some(k) => (url::Url::parse(k.2).expect("known server"), k.0),
            None => {
                return Err(Error::new(
                    4202,
                    "Hexbot doesn't know the CalDAV server for that address. Add it under Show advanced in Settings, Plugins.",
                ));
            }
        },
    };
    Ok(Config {
        username,
        password,
        url,
        name: name.to_owned(),
    })
}

// --- XML ------------------------------------------------------------------
// WebDAV answers are small, regular XML. Names keep only their local part:
// every name read here means one thing whichever namespace it is in.

#[derive(Debug, Default, Clone)]
pub(crate) struct Node {
    pub name: String,
    pub attrs: Vec<(String, String)>,
    pub text: String,
    pub children: Vec<Node>,
}

impl Node {
    fn child(&self, name: &str) -> Option<&Node> {
        self.children.iter().find(|c| c.name == name)
    }
    fn children<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Node> + 'a {
        self.children.iter().filter(move |c| c.name == name)
    }
    /// Every node called `name` below this one, at any depth.
    fn find_all<'a>(&'a self, name: &str, out: &mut Vec<&'a Node>) {
        for c in &self.children {
            if c.name == name {
                out.push(c);
            }
            c.find_all(name, out);
        }
    }
    fn find(&self, name: &str) -> Option<&Node> {
        let mut out = vec![];
        self.find_all(name, &mut out);
        out.into_iter().next()
    }
    fn attr(&self, name: &str) -> Option<&str> {
        self.attrs
            .iter()
            .find(|(k, _)| k == name)
            .map(|(_, v)| v.as_str())
    }
}

fn local(name: &str) -> String {
    name.rsplit(':').next().unwrap_or(name).to_ascii_lowercase()
}

fn unescape(text: &str) -> String {
    if !text.contains('&') {
        return text.to_owned();
    }
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find('&') {
        out.push_str(&rest[..at]);
        rest = &rest[at..];
        let Some(end) = rest.find(';').filter(|e| *e <= 10) else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let entity = &rest[1..end];
        let ch = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|h| u32::from_str_radix(h, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|d| d.parse().ok()))
                .and_then(char::from_u32),
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out
}

/// Parses an XML document into its root node. Comments, processing
/// instructions and doctypes are skipped; CDATA is text.
pub(crate) fn parse_xml(text: &str) -> Result<Node> {
    let bad = || {
        Error::new(
            5240,
            "The CalDAV server sent an answer Hexbot couldn't read.",
        )
    };
    let mut stack: Vec<Node> = vec![Node::default()];
    let mut rest = text;
    while !rest.is_empty() {
        let Some(at) = rest.find('<') else {
            if let Some(top) = stack.last_mut() {
                top.text.push_str(&unescape(rest));
            }
            break;
        };
        if at > 0 {
            let top = stack.last_mut().ok_or_else(bad)?;
            top.text.push_str(&unescape(&rest[..at]));
        }
        rest = &rest[at..];
        if let Some(after) = rest.strip_prefix("<![CDATA[") {
            let end = after.find("]]>").ok_or_else(bad)?;
            stack
                .last_mut()
                .ok_or_else(bad)?
                .text
                .push_str(&after[..end]);
            rest = &after[end + 3..];
            continue;
        }
        if let Some(after) = rest.strip_prefix("<!--") {
            let end = after.find("-->").ok_or_else(bad)?;
            rest = &after[end + 3..];
            continue;
        }
        if rest.starts_with("<?") || rest.starts_with("<!") {
            let end = rest.find('>').ok_or_else(bad)?;
            rest = &rest[end + 1..];
            continue;
        }
        // A tag: find its end outside quoted attribute values.
        let mut quote = None;
        let mut end = None;
        for (i, c) in rest.char_indices().skip(1) {
            match (quote, c) {
                (None, '"' | '\'') => quote = Some(c),
                (Some(q), c) if c == q => quote = None,
                (None, '>') => {
                    end = Some(i);
                    break;
                }
                _ => {}
            }
        }
        let end = end.ok_or_else(bad)?;
        let inner = &rest[1..end];
        rest = &rest[end + 1..];
        if let Some(name) = inner.strip_prefix('/') {
            let node = stack.pop().ok_or_else(bad)?;
            if node.name != local(name.trim()) || stack.is_empty() {
                return Err(bad());
            }
            stack.last_mut().ok_or_else(bad)?.children.push(node);
            continue;
        }
        let closed = inner.ends_with('/');
        let inner = inner.trim_end_matches('/');
        let (name, attrs) = inner
            .split_once(|c: char| c.is_whitespace())
            .unwrap_or((inner, ""));
        let mut node = Node {
            name: local(name),
            ..Default::default()
        };
        let mut attrs = attrs.trim();
        while let Some(eq) = attrs.find('=') {
            let key = local(attrs[..eq].trim());
            let value = attrs[eq + 1..].trim_start();
            let Some(q) = value.chars().next().filter(|q| *q == '"' || *q == '\'') else {
                break;
            };
            let Some(close) = value[1..].find(q) else {
                break;
            };
            node.attrs.push((key, unescape(&value[1..1 + close])));
            attrs = value[close + 2..].trim_start();
        }
        if closed {
            stack.last_mut().ok_or_else(bad)?.children.push(node);
        } else {
            stack.push(node);
        }
    }
    if stack.len() != 1 {
        return Err(bad());
    }
    let mut root = stack.pop().ok_or_else(bad)?;
    root.children.pop().ok_or_else(bad)
}

// --- iCalendar --------------------------------------------------------------

/// One property line: its name, parameters and raw value.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Prop {
    pub name: String,
    pub params: Vec<(String, String)>,
    pub value: String,
}

impl Prop {
    fn param(&self, name: &str) -> Option<&str> {
        self.params
            .iter()
            .find(|(k, _)| k.eq_ignore_ascii_case(name))
            .map(|(_, v)| v.as_str())
    }
}

/// One component and what it holds.
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct Component {
    pub name: String,
    pub props: Vec<Prop>,
    pub children: Vec<Component>,
}

impl Component {
    fn prop(&self, name: &str) -> Option<&Prop> {
        self.props.iter().find(|p| p.name == name)
    }
    fn value(&self, name: &str) -> Option<&str> {
        self.prop(name).map(|p| p.value.as_str())
    }
    fn all<'a>(&'a self, name: &'a str) -> impl Iterator<Item = &'a Component> + 'a {
        self.children.iter().filter(move |c| c.name == name)
    }
}

fn unfold(text: &str) -> Vec<String> {
    let mut lines: Vec<String> = vec![];
    for raw in text.split('\n') {
        let line = raw.strip_suffix('\r').unwrap_or(raw);
        if (line.starts_with(' ') || line.starts_with('\t')) && !lines.is_empty() {
            lines.last_mut().unwrap().push_str(&line[1..]);
        } else if !line.is_empty() {
            lines.push(line.to_owned());
        }
    }
    lines
}

fn prop_line(line: &str) -> Option<Prop> {
    // The value starts at the first colon outside a quoted parameter.
    let mut quoted = false;
    let colon = line.char_indices().find(|(_, c)| {
        if *c == '"' {
            quoted = !quoted;
        }
        *c == ':' && !quoted
    })?;
    let (head, value) = (&line[..colon.0], &line[colon.0 + 1..]);
    // Parameters split at semicolons outside quotes too, so a quoted name
    // such as CN="Doe; Jane" is written back whole.
    let mut quoted = false;
    let mut parts = head.split(|c| {
        if c == '"' {
            quoted = !quoted;
        }
        c == ';' && !quoted
    });
    let name = parts.next()?.trim().to_ascii_uppercase();
    let params = parts
        .filter_map(|p| p.split_once('='))
        .map(|(k, v)| (k.to_ascii_uppercase(), v.trim_matches('"').to_owned()))
        .collect();
    Some(Prop {
        name,
        params,
        value: value.to_owned(),
    })
}

/// Parses iCalendar text into its top component (VCALENDAR).
pub(crate) fn parse_ics(text: &str) -> Result<Component> {
    let mut stack = vec![Component::default()];
    for line in unfold(text) {
        let Some(prop) = prop_line(&line) else {
            continue;
        };
        match prop.name.as_str() {
            "BEGIN" => stack.push(Component {
                name: prop.value.trim().to_ascii_uppercase(),
                ..Default::default()
            }),
            "END" => {
                if stack.len() < 2 {
                    break;
                }
                let done = stack.pop().unwrap();
                stack.last_mut().unwrap().children.push(done);
            }
            _ => stack.last_mut().unwrap().props.push(prop),
        }
    }
    while stack.len() > 1 {
        let done = stack.pop().unwrap();
        stack.last_mut().unwrap().children.push(done);
    }
    stack
        .pop()
        .and_then(|root| root.children.into_iter().find(|c| c.name == "VCALENDAR"))
        .ok_or_else(|| {
            Error::new(
                5240,
                "The CalDAV server sent an event Hexbot couldn't read.",
            )
        })
}

fn text_value(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut chars = value.chars();
    while let Some(c) = chars.next() {
        if c == '\\' {
            match chars.next() {
                Some('n' | 'N') => out.push('\n'),
                Some(other) => out.push(other),
                None => {}
            }
        } else {
            out.push(c);
        }
    }
    out
}

fn escape_text(value: &str) -> String {
    value
        .replace('\\', "\\\\")
        .replace(';', "\\;")
        .replace(',', "\\,")
        .replace("\r\n", "\\n")
        .replace(['\r', '\n'], "\\n")
}

/// Folds a content line at 75 octets, as iCalendar asks.
fn fold(line: &str) -> String {
    let mut out = String::new();
    let mut width = 0;
    for c in line.chars() {
        let len = c.len_utf8();
        if width + len > 75 {
            out.push_str("\r\n ");
            width = 1;
        }
        out.push(c);
        width += len;
    }
    out.push_str("\r\n");
    out
}

fn write_prop(out: &mut String, prop: &Prop) {
    let mut line = prop.name.clone();
    for (k, v) in &prop.params {
        if v.contains([':', ';', ',']) {
            line.push_str(&format!(";{k}=\"{v}\""));
        } else {
            line.push_str(&format!(";{k}={v}"));
        }
    }
    line.push(':');
    line.push_str(&prop.value);
    out.push_str(&fold(&line));
}

pub(crate) fn write_ics(c: &Component) -> String {
    let mut out = String::new();
    write_component(&mut out, c);
    out
}

fn write_component(out: &mut String, c: &Component) {
    out.push_str(&format!("BEGIN:{}\r\n", c.name));
    for p in &c.props {
        write_prop(out, p);
    }
    for child in &c.children {
        write_component(out, child);
    }
    out.push_str(&format!("END:{}\r\n", c.name));
}

// --- Time zones ---------------------------------------------------------------
// The daemon has no time zone database. A calendar describes its own zone
// as a VTIMEZONE: offsets that change on a yearly rule, such as the last
// Sunday of September. That is enough to turn its instants into local times.

#[derive(Debug, Clone)]
struct Onset {
    /// When it starts, as local time before it (in `from`).
    start: NaiveDateTime,
    from: i32,
    to: i32,
    /// The yearly rule, when it repeats: month, and the nth weekday (n < 0
    /// counts from the end), or the first weekday on or after a day.
    rule: Option<(u32, Day, Weekday)>,
    until: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone)]
pub(crate) struct Zone {
    pub name: String,
    onsets: Vec<Onset>,
}

fn offset(text: &str) -> Option<i32> {
    let text = text.trim();
    let (sign, digits) = match text.as_bytes().first()? {
        b'+' => (1, &text[1..]),
        b'-' => (-1, &text[1..]),
        _ => (1, text),
    };
    if digits.len() < 4 || !digits.chars().all(|c| c.is_ascii_digit()) {
        return None;
    }
    let hours: i32 = digits[..2].parse().ok()?;
    let minutes: i32 = digits[2..4].parse().ok()?;
    let seconds: i32 = digits.get(4..6).and_then(|s| s.parse().ok()).unwrap_or(0);
    Some(sign * (hours * 3600 + minutes * 60 + seconds))
}

fn weekday(code: &str) -> Option<Weekday> {
    Some(match code {
        "MO" => Weekday::Mon,
        "TU" => Weekday::Tue,
        "WE" => Weekday::Wed,
        "TH" => Weekday::Thu,
        "FR" => Weekday::Fri,
        "SA" => Weekday::Sat,
        "SU" => Weekday::Sun,
        _ => return None,
    })
}

/// Which weekday of the month a yearly rule names.
#[derive(Clone, Copy, Debug, PartialEq)]
enum Day {
    /// The nth (n < 0 counts from the month's end).
    Nth(i32),
    /// The first on or after this day of the month.
    From(u32),
}

/// A yearly rule as month and weekday. `BYMONTHDAY=25,...,31` with a weekday
/// is the first such weekday on or after the 25th, as older zones write it.
fn yearly(rule: &str) -> Option<(u32, Day, Weekday)> {
    let mut month = None;
    let mut day = None;
    let mut from_day = None;
    for part in rule.split(';') {
        let (k, v) = part.split_once('=')?;
        match k.to_ascii_uppercase().as_str() {
            "FREQ" if !v.eq_ignore_ascii_case("YEARLY") => return None,
            "BYMONTH" => month = v.parse::<u32>().ok(),
            "BYDAY" => {
                let v = v.to_ascii_uppercase();
                let (n, code) = v.split_at(v.len().saturating_sub(2));
                let n = if n.is_empty() || n == "+" {
                    1
                } else {
                    n.trim_start_matches('+').parse().ok()?
                };
                day = Some((n, weekday(code)?));
            }
            "BYMONTHDAY" => from_day = v.split(',').filter_map(|d| d.parse::<i32>().ok()).min(),
            _ => {}
        }
    }
    let (n, wd) = day?;
    let day = match from_day {
        Some(first) if (1..=31).contains(&first) => Day::From(first as u32),
        _ => Day::Nth(n),
    };
    Some((month?, day, wd))
}

/// The date a yearly rule falls on in `year`.
fn rule_day(year: i32, month: u32, day: Day, wd: Weekday) -> Option<NaiveDate> {
    match day {
        Day::Nth(n) => nth_weekday(year, month, n, wd),
        Day::From(first) => {
            let from = NaiveDate::from_ymd_opt(year, month, first)?;
            let shift = (7 + wd.num_days_from_monday() as i64
                - from.weekday().num_days_from_monday() as i64)
                % 7;
            let day = from + Duration::days(shift);
            (day.month() == month).then_some(day)
        }
    }
}

fn until(rule: &str) -> Option<DateTime<Utc>> {
    let v = rule.split(';').find_map(|p| p.strip_prefix("UNTIL="))?;
    parse_stamp(v, None).map(|(t, _)| t)
}

/// The nth weekday of a month (n < 0 from its end).
fn nth_weekday(year: i32, month: u32, n: i32, wd: Weekday) -> Option<NaiveDate> {
    if n > 0 {
        let first = NaiveDate::from_ymd_opt(year, month, 1)?;
        let shift = (7 + wd.num_days_from_monday() as i64
            - first.weekday().num_days_from_monday() as i64)
            % 7;
        let day = first + Duration::days(shift + 7 * (n as i64 - 1));
        (day.month() == month).then_some(day)
    } else {
        let next = if month == 12 {
            NaiveDate::from_ymd_opt(year + 1, 1, 1)?
        } else {
            NaiveDate::from_ymd_opt(year, month + 1, 1)?
        };
        let last = next - Duration::days(1);
        let shift = (7 + last.weekday().num_days_from_monday() as i64
            - wd.num_days_from_monday() as i64)
            % 7;
        let day = last - Duration::days(shift + 7 * (-n as i64 - 1));
        (day.month() == month).then_some(day)
    }
}

impl Zone {
    pub(crate) fn utc() -> Zone {
        Zone {
            name: "UTC".into(),
            onsets: vec![],
        }
    }

    /// The zone a VTIMEZONE describes.
    pub(crate) fn from_component(tz: &Component) -> Option<Zone> {
        let name = tz.value("TZID")?.trim().to_owned();
        let mut onsets = vec![];
        for part in tz
            .children
            .iter()
            .filter(|c| c.name == "STANDARD" || c.name == "DAYLIGHT")
        {
            let start = part.value("DTSTART").and_then(parse_local)?;
            let from = part.value("TZOFFSETFROM").and_then(offset)?;
            let to = part.value("TZOFFSETTO").and_then(offset)?;
            let rule = part.value("RRULE");
            onsets.push(Onset {
                start,
                from,
                to,
                rule: rule.and_then(yearly),
                until: rule.and_then(until),
            });
        }
        Some(Zone { name, onsets })
    }

    /// The latest instant an onset began at or before `at`, with its offset.
    fn last_onset(onset: &Onset, at: DateTime<Utc>) -> Option<(DateTime<Utc>, i32)> {
        let first = onset.start.and_utc() - Duration::seconds(onset.from as i64);
        if first > at {
            return None;
        }
        let Some((month, day, wd)) = onset.rule else {
            return Some((first, onset.to));
        };
        // A rule that ended years ago last began in the year it ended.
        let year = onset.until.map_or(at, |u| u.min(at)).year();
        for y in [year + 1, year, year - 1] {
            if y < onset.start.year() {
                continue;
            }
            let Some(day) = rule_day(y, month, day, wd) else {
                continue;
            };
            let begins =
                day.and_time(onset.start.time()).and_utc() - Duration::seconds(onset.from as i64);
            if begins <= at && begins >= first && onset.until.is_none_or(|u| begins <= u) {
                return Some((begins, onset.to));
            }
        }
        Some((first, onset.to))
    }

    /// The zone's offset from UTC at `at`, in seconds.
    pub(crate) fn offset_at(&self, at: DateTime<Utc>) -> i32 {
        self.onsets
            .iter()
            .filter_map(|o| Self::last_onset(o, at))
            .max_by_key(|(begins, _)| *begins)
            .map(|(_, to)| to)
            .or_else(|| self.onsets.iter().min_by_key(|o| o.start).map(|o| o.from))
            .unwrap_or(0)
    }

    pub(crate) fn local(&self, at: DateTime<Utc>) -> NaiveDateTime {
        at.naive_utc() + Duration::seconds(self.offset_at(at) as i64)
    }

    /// The instant a local time in this zone is: the earlier one when a
    /// clock change makes it twice, the time after the gap when it is none.
    pub(crate) fn instant(&self, local: NaiveDateTime) -> DateTime<Utc> {
        let guess = local.and_utc();
        // Every offset the zone uses: the earliest instant one of them makes
        // `local` is the answer.
        let mut offsets: Vec<i32> = self.onsets.iter().flat_map(|o| [o.from, o.to]).collect();
        offsets.push(0);
        offsets.sort_unstable();
        offsets.dedup();
        if let Some(t) = offsets
            .iter()
            .map(|o| guess - Duration::seconds(i64::from(*o)))
            .filter(|t| self.local(*t) == local)
            .min()
        {
            return t;
        }
        // In a gap, the offset from before it lands just after it.
        let first = guess - Duration::seconds(i64::from(self.offset_at(guess)));
        guess - Duration::seconds(i64::from(self.offset_at(first)))
    }
}

fn parse_local(text: &str) -> Option<NaiveDateTime> {
    NaiveDateTime::parse_from_str(text.trim().trim_end_matches('Z'), "%Y%m%dT%H%M%S").ok()
}

/// A DATE-TIME as the instant it is: UTC with `Z`, otherwise in `zone`
/// (floating times, and zones Hexbot can't read, count as the calendar's own).
fn parse_stamp(text: &str, zone: Option<&Zone>) -> Option<(DateTime<Utc>, bool)> {
    let text = text.trim();
    if let Ok(day) = NaiveDate::parse_from_str(text, "%Y%m%d") {
        return Some((day.and_time(NaiveTime::MIN).and_utc(), true));
    }
    let local = parse_local(text)?;
    if text.ends_with('Z') {
        return Some((local.and_utc(), false));
    }
    Some((zone.map_or(local.and_utc(), |z| z.instant(local)), false))
}

// --- Requests -----------------------------------------------------------------

/// Whether a URL may carry the password: HTTPS anywhere, or plain HTTP only
/// on this computer and only when the user's own server is on it too.
fn carries_password(cfg: &Config, url: &url::Url) -> bool {
    url.scheme() == "https"
        || (url.scheme() == "http"
            && url.host_str().is_some_and(loopback)
            && cfg.url.host_str().is_some_and(loopback))
}

fn client(cfg: &Config) -> Result<reqwest::Client> {
    let local = cfg.url.host_str().is_some_and(loopback);
    reqwest::Client::builder()
        .timeout(TIMEOUT)
        // A redirect never takes the password off HTTPS.
        .redirect(reqwest::redirect::Policy::custom(move |attempt| {
            let url = attempt.url();
            let safe = url.scheme() == "https"
                || (local && url.scheme() == "http" && url.host_str().is_some_and(loopback));
            if attempt.previous().len() >= 5 || !safe {
                attempt.stop()
            } else {
                attempt.follow()
            }
        }))
        .build()
        .map_err(|e| Error::new(5240, format!("{NAME} couldn't start: {e}")))
}

fn method(name: &str) -> Method {
    Method::from_bytes(name.as_bytes()).expect("a WebDAV method")
}

struct Answer {
    status: StatusCode,
    etag: Option<String>,
    body: String,
}

async fn send(
    cfg: &Config,
    verb: &str,
    url: &url::Url,
    depth: Option<&str>,
    body: Option<(&str, &str)>,
    headers: &[(&str, &str)],
) -> Result<Answer> {
    // A server may name a resource on another host (iCloud does): it gets the
    // password only over HTTPS, or on this computer when the server is too.
    if !carries_password(cfg, url) {
        return Err(Error::new(
            5240,
            format!(
                "{} pointed to an address without https, which Hexbot won't send the password to.",
                cfg.name
            ),
        ));
    }
    let mut request = client(cfg)?
        .request(method(verb), url.clone())
        .basic_auth(&cfg.username, Some(&cfg.password));
    if let Some(depth) = depth {
        request = request.header("Depth", depth);
    }
    for (k, v) in headers {
        request = request.header(*k, *v);
    }
    if let Some((kind, body)) = body {
        request = request.header("Content-Type", kind).body(body.to_owned());
    }
    let response = request.send().await.map_err(|e| {
        Error::new(
            5240,
            format!(
                "{} didn't answer at {}: {}",
                cfg.name,
                url.host_str().unwrap_or(""),
                if e.is_timeout() {
                    "it took too long".to_owned()
                } else {
                    e.without_url().to_string()
                }
            ),
        )
    })?;
    let status = response.status();
    let etag = response
        .headers()
        .get("etag")
        .and_then(|v| v.to_str().ok())
        .map(str::to_owned);
    let mut bytes = vec![];
    let mut stream = response;
    while let Some(chunk) = stream
        .chunk()
        .await
        .map_err(|e| Error::new(5240, format!("{} stopped answering: {e}", cfg.name)))?
    {
        if bytes.len() + chunk.len() > BODY_CAP {
            return Err(Error::new(
                4202,
                format!(
                    "{} sent more than Hexbot reads at once. Ask for a shorter span.",
                    cfg.name
                ),
            ));
        }
        bytes.extend_from_slice(&chunk);
    }
    let body = String::from_utf8_lossy(&bytes).into_owned();
    if status == StatusCode::UNAUTHORIZED || status == StatusCode::FORBIDDEN && verb == "PROPFIND" {
        return Err(Error::new(
            4210,
            format!(
                "{} refused the user name or app password. The user checks them in Settings, Plugins; most services want an app password made for Hexbot.",
                cfg.name
            ),
        ));
    }
    Ok(Answer { status, etag, body })
}

fn failed(cfg: &Config, answer: &Answer, what: &str) -> Error {
    match answer.status {
        StatusCode::NOT_FOUND | StatusCode::GONE => {
            Error::new(4215, format!("{} has no such {what}.", cfg.name))
        }
        StatusCode::PRECONDITION_FAILED => Error::new(
            4209,
            format!(
                "That {what} changed on {} since it was read. List it again and retry.",
                cfg.name
            ),
        ),
        StatusCode::FORBIDDEN => Error::new(
            4302,
            format!("{} doesn't let you change that {what}.", cfg.name),
        ),
        status => Error::new(
            5240,
            format!("{} answered {status} for that {what}.", cfg.name),
        ),
    }
}

const PROPFIND_PRINCIPAL: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:"><d:prop><d:current-user-principal/></d:prop></d:propfind>"#;
const PROPFIND_HOME: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><c:calendar-home-set/></d:prop></d:propfind>"#;
const PROPFIND_CALENDARS: &str = r#"<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:displayname/><d:resourcetype/><d:current-user-privilege-set/><c:supported-calendar-component-set/><c:calendar-timezone/></d:prop></d:propfind>"#;

/// A calendar's address as a collection, ending in "/", so an event's name
/// joins below it.
fn collection(url: &url::Url) -> url::Url {
    let mut url = url.clone();
    if !url.path().ends_with('/') {
        let path = format!("{}/", url.path());
        url.set_path(&path);
    }
    url
}

fn joined(base: &url::Url, href: &str) -> Result<url::Url> {
    base.join(href.trim()).map_err(|_| {
        Error::new(
            5240,
            "The CalDAV server named an address Hexbot couldn't read.",
        )
    })
}

/// The `href` of a property in a PROPFIND answer, such as the principal.
fn href_of(xml: &Node, prop: &str) -> Option<String> {
    xml.find(prop)
        .and_then(|p| p.find("href"))
        .map(|h| h.text.trim().to_owned())
        .filter(|h| !h.is_empty())
}

/// Where the user's calendars live: the server's principal, then its home.
async fn calendar_home(cfg: &Config) -> Result<url::Url> {
    let mut principal = None;
    let mut tried = vec![cfg.url.clone()];
    if cfg.url.path() == "/" || cfg.url.path().is_empty() {
        tried.insert(0, joined(&cfg.url, "/.well-known/caldav")?);
    }
    for url in &tried {
        let answer = send(
            cfg,
            "PROPFIND",
            url,
            Some("0"),
            Some(("application/xml; charset=utf-8", PROPFIND_PRINCIPAL)),
            &[],
        )
        .await?;
        if answer.status.as_u16() != 207 {
            continue;
        }
        if let Some(href) = href_of(&parse_xml(&answer.body)?, "current-user-principal") {
            principal = Some(joined(url, &href)?);
            break;
        }
    }
    let principal = principal.ok_or_else(|| {
        Error::new(
            4202,
            format!(
                "{} at {} isn't a CalDAV server Hexbot can use. Check its address in Settings, Plugins.",
                cfg.name,
                cfg.url.host_str().unwrap_or("")
            ),
        )
    })?;
    let answer = send(
        cfg,
        "PROPFIND",
        &principal,
        Some("0"),
        Some(("application/xml; charset=utf-8", PROPFIND_HOME)),
        &[],
    )
    .await?;
    if answer.status.as_u16() != 207 {
        return Err(failed(cfg, &answer, "calendar list"));
    }
    let href = href_of(&parse_xml(&answer.body)?, "calendar-home-set").ok_or_else(|| {
        Error::new(
            5240,
            format!("{} didn't say where its calendars are.", cfg.name),
        )
    })?;
    joined(&principal, &href)
}

/// One calendar as the server described it.
#[derive(Debug, Clone)]
pub(crate) struct Calendar {
    pub url: url::Url,
    pub href: String,
    pub name: String,
    pub can_edit: bool,
    /// The VTIMEZONE it keeps its times in, when it has one.
    pub zone_text: Option<Component>,
    pub zone: Zone,
}

impl Calendar {
    fn json(&self, primary: bool) -> Value {
        json!({
            "id": self.href,
            "name": self.name,
            "primary": primary,
            "can_edit": self.can_edit,
            "shown": true,
            "time_zone": self.zone.name,
        })
    }
}

/// The calendars a PROPFIND of the home lists: those that hold events.
pub(crate) fn calendars_from(home: &url::Url, xml: &Node) -> Result<Vec<Calendar>> {
    let mut out = vec![];
    for response in xml.children("response") {
        let Some(href) = response.child("href").map(|h| h.text.trim().to_owned()) else {
            continue;
        };
        // Only the properties the server found.
        let props: Vec<&Node> = response
            .children("propstat")
            .filter(|p| p.child("status").is_none_or(|s| s.text.contains(" 200")))
            .filter_map(|p| p.child("prop"))
            .collect();
        let get = |name: &str| props.iter().find_map(|p| p.child(name));
        let is_calendar = get("resourcetype").is_some_and(|t| t.child("calendar").is_some());
        let holds_events = get("supported-calendar-component-set").is_none_or(|set| {
            set.children("comp").any(|c| {
                c.attr("name")
                    .is_some_and(|n| n.eq_ignore_ascii_case("VEVENT"))
            })
        });
        if !is_calendar || !holds_events {
            continue;
        }
        let can_edit = get("current-user-privilege-set").is_none_or(|set| {
            let mut privileges = vec![];
            set.find_all("privilege", &mut privileges);
            privileges.iter().any(|p| {
                p.children
                    .iter()
                    .any(|c| matches!(c.name.as_str(), "write" | "write-content" | "all"))
            })
        });
        let zone_text = get("calendar-timezone")
            .map(|t| t.text.trim())
            .filter(|t| !t.is_empty())
            .and_then(|t| parse_ics(t).ok())
            .and_then(|cal| cal.all("VTIMEZONE").next().cloned());
        let zone = zone_text
            .as_ref()
            .and_then(Zone::from_component)
            .unwrap_or_else(Zone::utc);
        let name = get("displayname")
            .map(|n| n.text.trim().to_owned())
            .filter(|n| !n.is_empty())
            .unwrap_or_else(|| {
                href.trim_end_matches('/')
                    .rsplit('/')
                    .next()
                    .unwrap_or("Calendar")
                    .to_owned()
            });
        out.push(Calendar {
            url: collection(&joined(home, &href)?),
            href,
            name,
            can_edit,
            zone_text,
            zone,
        });
    }
    // Writable calendars first: the first is where a new event goes.
    out.sort_by_key(|c| !c.can_edit);
    Ok(out)
}

pub(crate) async fn calendars(cfg: &Config) -> Result<Vec<Calendar>> {
    let home = calendar_home(cfg).await?;
    let answer = send(
        cfg,
        "PROPFIND",
        &home,
        Some("1"),
        Some(("application/xml; charset=utf-8", PROPFIND_CALENDARS)),
        &[],
    )
    .await?;
    if answer.status.as_u16() != 207 {
        return Err(failed(cfg, &answer, "calendar list"));
    }
    calendars_from(&home, &parse_xml(&answer.body)?)
}

fn pick<'a>(cfg: &Config, all: &'a [Calendar], id: Option<&str>) -> Result<&'a Calendar> {
    match id.filter(|c| !c.is_empty() && *c != "primary") {
        Some(id) => all.iter().find(|c| c.href == id).ok_or_else(|| {
            Error::new(
                4215,
                format!("{} has no such calendar. calendars lists them.", cfg.name),
            )
        }),
        None => all
            .first()
            .ok_or_else(|| Error::new(4215, format!("{} has no calendar yet.", cfg.name))),
    }
}

/// The user's calendars, as the tool shows them.
pub(crate) async fn calendars_json(cfg: &Config) -> Result<Vec<Value>> {
    let all = calendars(cfg).await?;
    Ok(all
        .iter()
        .enumerate()
        .map(|(i, c)| c.json(i == 0 && c.can_edit))
        .collect())
}

// --- Events -------------------------------------------------------------------

fn stamp(t: DateTime<Utc>) -> String {
    t.format("%Y%m%dT%H%M%SZ").to_string()
}

fn query_body(from: DateTime<Utc>, to: DateTime<Utc>) -> String {
    let (start, end) = (stamp(from), stamp(to));
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?><c:calendar-query xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><d:prop><d:getetag/><c:calendar-data><c:expand start="{start}" end="{end}"/></c:calendar-data></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT"><c:time-range start="{start}" end="{end}"/></c:comp-filter></c:comp-filter></c:filter></c:calendar-query>"#
    )
}

/// The zone an event's time is written in: its own VTIMEZONE when it brings
/// one, the calendar's when the names match or it names none.
fn zone_for<'a>(prop: &Prop, own: &'a [Zone], calendar: &'a Zone) -> &'a Zone {
    match prop.param("TZID") {
        Some(id) => own.iter().find(|z| z.name == id).unwrap_or(calendar),
        None => calendar,
    }
}

/// One VEVENT as the tool shows events, in the calendar's zone.
pub(crate) fn event_json(
    event: &Component,
    href: &str,
    calendar: &Calendar,
    own: &[Zone],
    repeats: bool,
) -> Option<Value> {
    let start_prop = event.prop("DTSTART")?;
    let all_day = start_prop
        .param("VALUE")
        .is_some_and(|v| v.eq_ignore_ascii_case("DATE"))
        || start_prop.value.trim().len() == 8;
    let zone = &calendar.zone;
    let (start, end) = if all_day {
        let first = NaiveDate::parse_from_str(start_prop.value.trim(), "%Y%m%d").ok()?;
        // iCalendar's end day is the one after; ours is included.
        let last = event
            .value("DTEND")
            .and_then(|v| NaiveDate::parse_from_str(v.trim(), "%Y%m%d").ok())
            .map(|d| d - Duration::days(1))
            .filter(|d| *d >= first)
            .unwrap_or(first);
        (first.to_string(), last.to_string())
    } else {
        let (from, _) = parse_stamp(&start_prop.value, Some(zone_for(start_prop, own, zone)))?;
        let to = match event.prop("DTEND") {
            Some(p) => parse_stamp(&p.value, Some(zone_for(p, own, zone)))?.0,
            None => {
                from + event
                    .value("DURATION")
                    .and_then(duration)
                    .unwrap_or(Duration::hours(1))
            }
        };
        (
            calendar::local_text(zone.local(from)),
            calendar::local_text(zone.local(to)),
        )
    };
    let address = |v: &str| {
        let v = v.trim();
        v.strip_prefix("mailto:")
            .or_else(|| v.strip_prefix("MAILTO:"))
            .unwrap_or(v)
            .to_owned()
    };
    let attendees: Vec<Value> = event
        .props
        .iter()
        .filter(|p| p.name == "ATTENDEE")
        .map(|a| {
            json!({
                "email": address(&a.value),
                "name": a.param("CN").unwrap_or(""),
                "response": match a.param("PARTSTAT").map(str::to_ascii_uppercase).as_deref() {
                    Some("ACCEPTED") => "accepted",
                    Some("DECLINED") => "declined",
                    Some("TENTATIVE") => "maybe",
                    _ => "no answer",
                },
            })
        })
        .collect();
    let text = |name: &str| event.value(name).map(text_value).unwrap_or_default();
    Some(json!({
        "id": href,
        "calendar": calendar.href,
        "calendar_name": calendar.name,
        "title": Some(text("SUMMARY")).filter(|t| !t.is_empty()).unwrap_or_else(|| "(No title)".into()),
        "start": start,
        "end": end,
        "all_day": all_day,
        "location": text("LOCATION"),
        "description": calendar::capped(&text("DESCRIPTION")),
        "attendees": attendees,
        "organizer": event.value("ORGANIZER").map(address).unwrap_or_default(),
        "link": text("URL"),
        "meeting_link": "",
        "repeats": repeats || event.prop("RRULE").is_some() || event.prop("RECURRENCE-ID").is_some(),
    }))
}

/// An iCalendar DURATION such as PT1H30M or P1D.
fn duration(text: &str) -> Option<Duration> {
    let text = text.trim();
    let (sign, rest) = match text.strip_prefix('-') {
        Some(rest) => (-1, rest),
        None => (1, text.trim_start_matches('+')),
    };
    let rest = rest.strip_prefix('P')?;
    let mut total = 0i64;
    let mut number = String::new();
    let mut time = false;
    for c in rest.chars() {
        match c {
            'T' => time = true,
            '0'..='9' => number.push(c),
            unit => {
                let n: i64 = number.parse().ok()?;
                number.clear();
                total += n * match (unit, time) {
                    ('W', _) => 7 * 86_400,
                    ('D', _) => 86_400,
                    ('H', true) => 3_600,
                    ('M', true) => 60,
                    ('S', true) => 1,
                    _ => return None,
                };
            }
        }
    }
    Some(Duration::seconds(sign * total))
}

/// The events of a calendar-query answer, in the calendar's zone.
pub(crate) fn events_from(xml: &Node, calendar: &Calendar) -> Vec<Value> {
    let mut out = vec![];
    for response in xml.children("response") {
        let Some(href) = response.child("href").map(|h| h.text.trim().to_owned()) else {
            continue;
        };
        let Some(data) = response.find("calendar-data").map(|d| d.text.as_str()) else {
            continue;
        };
        let Ok(ics) = parse_ics(data) else { continue };
        let own: Vec<Zone> = ics
            .all("VTIMEZONE")
            .filter_map(Zone::from_component)
            .collect();
        let events: Vec<&Component> = ics.all("VEVENT").collect();
        let repeats = events.len() > 1;
        for event in events {
            if event
                .value("STATUS")
                .is_some_and(|s| s.trim().eq_ignore_ascii_case("CANCELLED"))
            {
                continue;
            }
            if let Some(e) = event_json(event, &href, calendar, &own, repeats) {
                out.push(e);
            }
        }
    }
    out
}

/// Events between `from` and `to`, earliest first, as `calendar::list` gives them.
pub(crate) async fn list(
    cfg: &Config,
    from: Option<&str>,
    to: Option<&str>,
    query: &str,
    calendar: Option<&str>,
    max: usize,
) -> Result<Value> {
    let span = Span::new(from, to)?;
    let max = max.clamp(1, MAX_EVENTS);
    let all = calendars(cfg).await?;
    let mut chosen: Vec<&Calendar> = match calendar.filter(|c| !c.is_empty() && *c != "primary") {
        Some(_) => vec![pick(cfg, &all, calendar)?],
        None => all.iter().collect(),
    };
    let mut unread: Vec<&Calendar> = chosen.split_off(MAX_CALENDARS.min(chosen.len()));
    let body = query_body(span.earliest(), span.latest());
    let answers = futures_util::future::join_all(chosen.iter().map(|c| {
        let body = body.clone();
        async move {
            send(
                cfg,
                "REPORT",
                &c.url,
                Some("1"),
                Some(("application/xml; charset=utf-8", &body)),
                &[],
            )
            .await
        }
    }))
    .await;
    let mut events = vec![];
    for (calendar, answer) in chosen.iter().zip(answers) {
        // One calendar that won't answer doesn't hide the rest.
        let answer = match answer {
            Ok(a) if a.status.as_u16() == 207 => a,
            Ok(_) | Err(_) if chosen.len() > 1 => {
                unread.push(calendar);
                continue;
            }
            Ok(a) => return Err(failed(cfg, &a, "calendar")),
            Err(e) => return Err(e),
        };
        let Ok(xml) = parse_xml(&answer.body) else {
            unread.push(calendar);
            continue;
        };
        for mut event in events_from(&xml, calendar) {
            if calendar.zone.name != chosen[0].zone.name {
                event["time_zone"] = json!(calendar.zone.name);
            }
            let end = event["end"].as_str().unwrap_or("");
            // An all-day event's last day is included, so it ends after it.
            let ends = if event["all_day"] == true {
                NaiveDate::parse_from_str(end, "%Y-%m-%d")
                    .map(|d| (d + Duration::days(1)).to_string())
                    .unwrap_or_default()
            } else {
                end.to_owned()
            };
            if span.holds(event["start"].as_str().unwrap_or(""), &ends)
                && calendar::mentions(&event, query)
            {
                events.push(event);
            }
        }
    }
    events.sort_by(|a, b| {
        a["start"]
            .as_str()
            .unwrap_or("")
            .cmp(b["start"].as_str().unwrap_or(""))
    });
    let more = events.len() > max;
    events.truncate(max);
    // The zone the times are in: the first calendar's (each event's are its
    // own calendar's).
    let zone = chosen
        .first()
        .map_or("UTC".to_owned(), |c| c.zone.name.clone());
    let mut out = json!({"account": ID, "time_zone": zone, "events": events, "more": more});
    if chosen.iter().any(|c| c.zone.name != zone) {
        out["note"] =
            json!("Each event's times are in its own calendar's time zone; calendars lists them.");
    }
    if !unread.is_empty() {
        out["calendars_not_read"] = unread.iter().map(|c| json!(c.name)).collect();
    }
    Ok(out)
}

fn put_time(name: &str, at: When, zone: &str, has_zone: bool, last: bool) -> Prop {
    match at {
        When::Day(day) => Prop {
            name: name.into(),
            params: vec![("VALUE".into(), "DATE".into())],
            // iCalendar's end day is the one after ours.
            value: (day + Duration::days(i64::from(last)))
                .format("%Y%m%d")
                .to_string(),
        },
        When::Instant(t) => Prop {
            name: name.into(),
            params: vec![],
            value: stamp(t),
        },
        // A calendar with no zone of its own keeps a local time floating:
        // the same clock time wherever it is read.
        When::Local(t) => Prop {
            name: name.into(),
            params: if has_zone {
                vec![("TZID".into(), zone.into())]
            } else {
                vec![]
            },
            value: t.format("%Y%m%dT%H%M%S").to_string(),
        },
    }
}

/// Writes a change onto an event: the fields named, leaving the rest.
fn apply(
    event: &mut Component,
    change: &Change,
    times: Option<(When, When)>,
    zone: &str,
    has_zone: bool,
) {
    fn set(event: &mut Component, name: &str, prop: Option<Prop>) {
        event.props.retain(|p| p.name != name);
        if let Some(p) = prop {
            event.props.push(p);
        }
    }
    let text = |name: &str, value: &str| Prop {
        name: name.into(),
        params: vec![],
        value: escape_text(value),
    };
    if let Some(title) = &change.title {
        set(event, "SUMMARY", Some(text("SUMMARY", title)));
    }
    if let Some(location) = &change.location {
        set(
            event,
            "LOCATION",
            (!location.is_empty()).then(|| text("LOCATION", location)),
        );
    }
    if let Some(description) = &change.description {
        set(
            event,
            "DESCRIPTION",
            (!description.is_empty()).then(|| text("DESCRIPTION", description)),
        );
    }
    if let Some((start, end)) = times {
        set(event, "DURATION", None);
        set(
            event,
            "DTSTART",
            Some(put_time("DTSTART", start, zone, has_zone, false)),
        );
        set(
            event,
            "DTEND",
            Some(put_time("DTEND", end, zone, has_zone, true)),
        );
    }
    if let Some(attendees) = &change.attendees {
        event.props.retain(|p| p.name != "ATTENDEE");
        for a in attendees {
            event.props.push(Prop {
                name: "ATTENDEE".into(),
                params: vec![
                    ("RSVP".into(), "TRUE".into()),
                    ("PARTSTAT".into(), "NEEDS-ACTION".into()),
                ],
                value: format!("mailto:{}", crate::mail::bare(a)),
            });
        }
    }
    let now = stamp(Utc::now());
    set(
        event,
        "DTSTAMP",
        Some(Prop {
            name: "DTSTAMP".into(),
            params: vec![],
            value: now.clone(),
        }),
    );
    set(
        event,
        "LAST-MODIFIED",
        Some(Prop {
            name: "LAST-MODIFIED".into(),
            params: vec![],
            value: now,
        }),
    );
}

/// The zone a change writes local times in, and its VTIMEZONE when Hexbot
/// has one: always the calendar's own. Another zone is refused, since
/// iCalendar needs a VTIMEZONE for it and Hexbot has no zone database; a time
/// with an offset is written as UTC instead.
fn write_zone(
    cfg: &Config,
    change: &Change,
    calendar: &Calendar,
) -> Result<(String, bool, Option<Component>)> {
    if change
        .time_zone
        .as_deref()
        .is_some_and(|zone| zone.trim() != calendar.zone.name)
    {
        return Err(Error::new(
            4202,
            format!(
                "{} writes times in each calendar's own zone, here {}. Give the time in that zone, or with an offset such as +13:00.",
                cfg.name, calendar.zone.name
            ),
        ));
    }
    Ok(match &calendar.zone_text {
        Some(text) => (calendar.zone.name.clone(), true, Some(text.clone())),
        None => (String::new(), false, None),
    })
}

fn with_zone(ics: &mut Component, tz: Option<Component>) {
    if let Some(tz) = tz {
        let id = tz.value("TZID").unwrap_or("").to_owned();
        if !ics
            .all("VTIMEZONE")
            .any(|z| z.value("TZID") == Some(id.as_str()))
        {
            ics.children.insert(0, tz);
        }
    }
}

/// Adds an event. A server that schedules (iCloud, Fastmail) invites guests.
pub(crate) async fn create(cfg: &Config, change: &Change, calendar: Option<&str>) -> Result<Value> {
    if change.title.as_deref().unwrap_or("").trim().is_empty() {
        return Err(Error::new(4202, "An event needs a title."));
    }
    let times = change
        .times()?
        .ok_or_else(|| Error::new(4202, "An event needs a start."))?;
    let all = calendars(cfg).await?;
    let target = pick(cfg, &all, calendar)?;
    if !target.can_edit {
        return Err(Error::new(
            4302,
            format!(
                "{} doesn't let you add events to {}.",
                cfg.name, target.name
            ),
        ));
    }
    let uid = uuid::Uuid::new_v4().to_string();
    let mut event = Component {
        name: "VEVENT".into(),
        props: vec![Prop {
            name: "UID".into(),
            params: vec![],
            value: uid.clone(),
        }],
        children: vec![],
    };
    let (zone, has_zone, tz) = write_zone(cfg, change, target)?;
    apply(&mut event, change, Some(times), &zone, has_zone);
    if change.attendees.as_ref().is_some_and(|a| !a.is_empty()) && cfg.username.contains('@') {
        event.props.push(Prop {
            name: "ORGANIZER".into(),
            params: vec![],
            value: format!("mailto:{}", cfg.username),
        });
    }
    let mut ics = Component {
        name: "VCALENDAR".into(),
        props: vec![
            Prop {
                name: "VERSION".into(),
                params: vec![],
                value: "2.0".into(),
            },
            Prop {
                name: "PRODID".into(),
                params: vec![],
                value: "-//Hexbot//Hexbot//EN".into(),
            },
        ],
        children: vec![event],
    };
    with_zone(&mut ics, tz);
    let url = joined(&target.url, &format!("{uid}.ics"))?;
    let answer = send(
        cfg,
        "PUT",
        &url,
        None,
        Some(("text/calendar; charset=utf-8", &write_ics(&ics))),
        &[("If-None-Match", "*")],
    )
    .await?;
    if !answer.status.is_success() {
        return Err(failed(cfg, &answer, "event"));
    }
    Ok(json!({"id": url.path(), "calendar": target.href, "link": ""}))
}

/// One event's resource as it is now, with its tag.
async fn fetch(
    cfg: &Config,
    all: &[Calendar],
    id: &str,
) -> Result<(url::Url, Component, String, Calendar)> {
    if id.is_empty() || id.len() > 2_048 {
        return Err(Error::new(4202, "id must be an event id from list"));
    }
    let calendar = all
        .iter()
        .filter(|c| id.starts_with(c.url.path()) || id.starts_with(&c.href))
        .max_by_key(|c| c.href.len())
        .ok_or_else(|| {
            Error::new(
                4215,
                format!("{} has no event with that id. list shows them.", cfg.name),
            )
        })?;
    let url = joined(&calendar.url, id)?;
    // An id from a bot stays inside its calendar: same server, below its
    // collection, no query, and no way out with "..".
    let prefix = collection(&calendar.url);
    if url.origin() != calendar.url.origin()
        || url.query().is_some()
        || url.fragment().is_some()
        || !url.path().starts_with(prefix.path())
        || url.path() == prefix.path()
        || id.contains('\\')
        || ["%2f", "%5c"]
            .iter()
            .any(|s| id.to_ascii_lowercase().contains(s))
        || id
            .to_ascii_lowercase()
            .replace("%2e", ".")
            .split('/')
            .any(|part| part == ".." || part == ".")
    {
        return Err(Error::new(
            4215,
            format!("{} has no event with that id. list shows them.", cfg.name),
        ));
    }
    let answer = send(cfg, "GET", &url, None, None, &[]).await?;
    if !answer.status.is_success() {
        return Err(failed(cfg, &answer, "event"));
    }
    let etag = answer.etag.clone().unwrap_or_default();
    Ok((url, parse_ics(&answer.body)?, etag, calendar.clone()))
}

/// Why a repeating event's time doesn't change here.
const REPEATS: &str = "That event repeats, and a new time would move every date of it. Change a repeating event's time in the calendar app; its title, place and notes can change here.";

/// The event a change goes to: the series, not one occurrence.
fn master(ics: &mut Component) -> Result<&mut Component> {
    ics.children
        .iter_mut()
        .find(|c| c.name == "VEVENT" && c.prop("RECURRENCE-ID").is_none())
        .ok_or_else(|| Error::new(4215, "That event can't be changed here."))
}

/// Changes the fields a bot named. Guests hear of it from servers that schedule.
pub(crate) async fn update(cfg: &Config, id: &str, change: &Change) -> Result<Value> {
    let all = calendars(cfg).await?;
    let (url, mut ics, etag, calendar) = fetch(cfg, &all, id).await?;
    // A change goes to the whole series, so a new time would move every date
    // and drop the earlier ones: only its words change here.
    if (change.start.is_some() || change.end.is_some())
        && master(&mut ics)?.value("RRULE").is_some()
    {
        return Err(Error::new(4202, REPEATS));
    }
    let own: Vec<Zone> = ics
        .all("VTIMEZONE")
        .filter_map(Zone::from_component)
        .collect();
    // A new start alone moves the event: it keeps its length.
    let moved;
    let change = match (change.start, change.end) {
        (Some(start), None) => {
            let was = master(&mut ics)?.clone();
            let shown = event_json(&was, id, &calendar, &own, false).unwrap_or(Value::Null);
            moved = Change {
                end: calendar::kept_end(start, &shown),
                ..change.clone()
            };
            &moved
        }
        _ => change,
    };
    let times = change.times()?;
    if times.is_none()
        && change.title.is_none()
        && change.location.is_none()
        && change.description.is_none()
        && change.attendees.is_none()
    {
        return Err(Error::new(4202, "Name what to change."));
    }
    let (zone, has_zone, tz) = write_zone(cfg, change, &calendar)?;
    let event = master(&mut ics)?;
    let sequence = event
        .value("SEQUENCE")
        .and_then(|s| s.trim().parse::<u32>().ok())
        .unwrap_or(0)
        + 1;
    apply(event, change, times, &zone, has_zone);
    event.props.retain(|p| p.name != "SEQUENCE");
    event.props.push(Prop {
        name: "SEQUENCE".into(),
        params: vec![],
        value: sequence.to_string(),
    });
    if times.is_some() {
        with_zone(&mut ics, tz);
    }
    let headers: Vec<(&str, &str)> = if etag.is_empty() {
        vec![]
    } else {
        vec![("If-Match", etag.as_str())]
    };
    let answer = send(
        cfg,
        "PUT",
        &url,
        None,
        Some(("text/calendar; charset=utf-8", &write_ics(&ics))),
        &headers,
    )
    .await?;
    if !answer.status.is_success() {
        return Err(failed(cfg, &answer, "event"));
    }
    Ok(json!({"id": url.path(), "calendar": calendar.href, "link": ""}))
}

/// Deletes the event `id`, once `title` is what it is called.
pub(crate) async fn delete(cfg: &Config, id: &str, title: &str) -> Result<Value> {
    let all = calendars(cfg).await?;
    let (url, mut ics, etag, _) = fetch(cfg, &all, id).await?;
    let actual = master(&mut ics)?
        .value("SUMMARY")
        .map(text_value)
        .unwrap_or_default();
    if !actual.trim().eq_ignore_ascii_case(title.trim()) {
        return Err(Error::new(
            4202,
            format!(
                "That id is the event \"{actual}\", not \"{}\". Pass its title to delete it.",
                title.trim()
            ),
        ));
    }
    let headers: Vec<(&str, &str)> = if etag.is_empty() {
        vec![]
    } else {
        vec![("If-Match", etag.as_str())]
    };
    let answer = send(cfg, "DELETE", &url, None, None, &headers).await?;
    if !answer.status.is_success() {
        return Err(failed(cfg, &answer, "event"));
    }
    Ok(json!({"deleted": true, "title": actual}))
}

/// The connector's Test: finds the user's calendars.
pub(crate) async fn probe(home: &Path, bot: Option<&str>) -> Value {
    let cfg = match config(home, bot) {
        Ok(cfg) => cfg,
        Err(e) => return json!({"ok": false, "message": e.message}),
    };
    match calendars(&cfg).await {
        Ok(found) if found.is_empty() => {
            json!({"ok": false, "message": format!("{} has no calendar for events.", cfg.name)})
        }
        Ok(found) => json!({
            "ok": true,
            "message": format!(
                "Connected as {}: {} calendar{}.",
                cfg.username,
                found.len(),
                if found.len() == 1 { "" } else { "s" }
            ),
        }),
        Err(e) => json!({"ok": false, "message": e.message}),
    }
}

#[cfg(test)]
#[path = "caldav_tests.rs"]
mod tests;
