use super::*;
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
};

const AUCKLAND: &str = "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VTIMEZONE\r\nTZID:Pacific/Auckland\r\nBEGIN:DAYLIGHT\r\nTZOFFSETFROM:+1200\r\nTZOFFSETTO:+1300\r\nDTSTART:20070930T020000\r\nRRULE:FREQ=YEARLY;BYMONTH=9;BYDAY=-1SU\r\nEND:DAYLIGHT\r\nBEGIN:STANDARD\r\nTZOFFSETFROM:+1300\r\nTZOFFSETTO:+1200\r\nDTSTART:20080406T030000\r\nRRULE:FREQ=YEARLY;BYMONTH=4;BYDAY=1SU\r\nEND:STANDARD\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n";

fn auckland() -> Zone {
    let cal = parse_ics(AUCKLAND).unwrap();
    Zone::from_component(cal.all("VTIMEZONE").next().unwrap()).unwrap()
}

fn utc(text: &str) -> DateTime<Utc> {
    DateTime::parse_from_rfc3339(text)
        .unwrap()
        .with_timezone(&Utc)
}

fn local(text: &str) -> NaiveDateTime {
    NaiveDateTime::parse_from_str(text, "%Y-%m-%dT%H:%M").unwrap()
}

#[test]
fn a_server_address_is_https_except_on_this_computer() {
    assert_eq!(
        server_url("cloud.example.com/remote.php/dav")
            .unwrap()
            .as_str(),
        "https://cloud.example.com/remote.php/dav"
    );
    assert!(server_url("http://127.0.0.1:5232/").is_ok());
    assert!(server_url("http://localhost/dav").is_ok());
    assert!(server_url("http://cloud.example.com/").is_err());
    assert!(server_url("ftp://cloud.example.com/").is_err());
    assert!(server_url("").is_err());
}

#[test]
fn a_known_service_needs_no_server_and_an_unknown_one_does() {
    let home = tempfile::tempdir().unwrap();
    let h = home.path();
    std::fs::write(
        h.join(".env"),
        "CALDAV_USERNAME=me@icloud.com\nCALDAV_PASSWORD=app-password\n",
    )
    .unwrap();
    let cfg = config(h, None).unwrap();
    assert_eq!(cfg.url.as_str(), "https://caldav.icloud.com/");
    assert_eq!(cfg.name, "iCloud Calendar");
    // The password never shows in a debug print.
    assert!(!format!("{cfg:?}").contains("app-password"));

    std::fs::write(
        h.join(".env"),
        "CALDAV_USERNAME=me@example.com\nCALDAV_PASSWORD=x\n",
    )
    .unwrap();
    assert!(
        config(h, None)
            .unwrap_err()
            .message
            .contains("Show advanced")
    );
    std::fs::write(
        h.join(".env"),
        "CALDAV_USERNAME=me@example.com\nCALDAV_PASSWORD=x\nCALDAV_URL=caldav.fastmail.com\n",
    )
    .unwrap();
    // A typed server that is a known one keeps its service's name.
    assert_eq!(config(h, None).unwrap().name, "Fastmail");
    std::fs::write(h.join(".env"), "CALDAV_USERNAME=me@example.com\n").unwrap();
    assert!(
        config(h, None)
            .unwrap_err()
            .message
            .contains("isn't set up")
    );
}

#[test]
fn xml_keeps_local_names_text_and_entities() {
    let xml = parse_xml(
        r#"<?xml version="1.0"?><!-- a comment --><d:multistatus xmlns:d="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav"><d:response><d:href>/cal/a%20b/</d:href><d:propstat><d:prop><d:displayname>Work &amp; caf&#233;</d:displayname><C:calendar-data><![CDATA[BEGIN:VCALENDAR
END:VCALENDAR]]></C:calendar-data><C:comp name="VEVENT"/></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response></d:multistatus>"#,
    )
    .unwrap();
    let response = xml.find("response").unwrap();
    assert_eq!(response.child("href").unwrap().text, "/cal/a%20b/");
    assert_eq!(xml.find("displayname").unwrap().text, "Work & café");
    assert!(
        xml.find("calendar-data")
            .unwrap()
            .text
            .starts_with("BEGIN:VCALENDAR")
    );
    assert_eq!(xml.find("comp").unwrap().attr("name"), Some("VEVENT"));
}

#[test]
fn icalendar_unfolds_unescapes_and_writes_back() {
    let cal = parse_ics(
        "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Lunch\\, then a\r\n  walk\\nby the sea\r\nATTENDEE;CN=\"Lima, Ana\";PARTSTAT=ACCEPTED:mailto:ana@example.com\r\nATTENDEE;CN=\"Doe; Jane\";PARTSTAT=TENTATIVE:mailto:jane@example.com\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
    )
    .unwrap();
    let event = cal.all("VEVENT").next().unwrap();
    assert_eq!(
        text_value(event.value("SUMMARY").unwrap()),
        "Lunch, then a walk\nby the sea"
    );
    let attendee = event.prop("ATTENDEE").unwrap();
    assert_eq!(attendee.param("CN"), Some("Lima, Ana"));
    assert_eq!(attendee.value, "mailto:ana@example.com");
    // A semicolon inside quotes belongs to the value, not between parameters.
    let jane = event
        .props
        .iter()
        .filter(|p| p.name == "ATTENDEE")
        .nth(1)
        .unwrap();
    assert_eq!(jane.param("CN"), Some("Doe; Jane"));
    assert_eq!(jane.param("PARTSTAT"), Some("TENTATIVE"));

    let long = "x".repeat(200);
    let mut written = cal.clone();
    written.children[0].props.push(Prop {
        name: "DESCRIPTION".into(),
        params: vec![],
        value: escape_text(&format!("{long}; and, more\n")),
    });
    let text = write_ics(&written);
    assert!(text.lines().all(|l| l.trim_end_matches('\r').len() <= 75));
    // Quoted parameters stay quoted, so the round trip is the same.
    assert!(text.contains("CN=\"Lima, Ana\""));
    assert!(text.contains("CN=\"Doe; Jane\";PARTSTAT=TENTATIVE"));
    let again = parse_ics(&text).unwrap();
    let event = again.all("VEVENT").next().unwrap();
    assert_eq!(
        text_value(event.value("DESCRIPTION").unwrap()),
        format!("{long}; and, more\n")
    );
}

#[test]
fn durations_read_as_icalendar_writes_them() {
    assert_eq!(duration("PT1H30M"), Some(Duration::minutes(90)));
    assert_eq!(duration("P1D"), Some(Duration::days(1)));
    assert_eq!(duration("P1W"), Some(Duration::weeks(1)));
    assert_eq!(duration("-PT15M"), Some(Duration::minutes(-15)));
    assert_eq!(duration("1H"), None);
}

#[test]
fn yearly_rules_find_their_day() {
    assert_eq!(
        yearly("FREQ=YEARLY;BYMONTH=9;BYDAY=-1SU"),
        Some((9, Day::Nth(-1), Weekday::Sun))
    );
    // Older zones write the second Sunday as days 8 to 14, and the last as
    // the first on or after the 25th.
    assert_eq!(
        yearly("FREQ=YEARLY;BYMONTH=3;BYDAY=SU;BYMONTHDAY=8,9,10,11,12,13,14"),
        Some((3, Day::From(8), Weekday::Sun))
    );
    let last = yearly("FREQ=YEARLY;BYMONTH=3;BYDAY=SU;BYMONTHDAY=25,26,27,28,29,30,31").unwrap();
    assert_eq!(last, (3, Day::From(25), Weekday::Sun));
    // March 2026 has five Sundays: the 29th, not the fourth (22nd).
    assert_eq!(
        rule_day(2026, 3, Day::From(25), Weekday::Sun),
        NaiveDate::from_ymd_opt(2026, 3, 29)
    );
    assert_eq!(
        rule_day(2026, 3, Day::From(8), Weekday::Sun),
        NaiveDate::from_ymd_opt(2026, 3, 8)
    );
    assert_eq!(yearly("FREQ=MONTHLY;BYDAY=1SU"), None);
    assert_eq!(
        nth_weekday(2026, 9, -1, Weekday::Sun),
        NaiveDate::from_ymd_opt(2026, 9, 27)
    );
    assert_eq!(
        nth_weekday(2026, 4, 1, Weekday::Sun),
        NaiveDate::from_ymd_opt(2026, 4, 5)
    );
    assert_eq!(nth_weekday(2026, 2, 5, Weekday::Mon), None);
}

#[test]
fn a_zone_follows_its_clock_changes() {
    let zone = auckland();
    assert_eq!(zone.name, "Pacific/Auckland");
    assert_eq!(zone.offset_at(utc("2026-01-15T00:00:00Z")), 13 * 3600);
    assert_eq!(zone.offset_at(utc("2026-07-01T00:00:00Z")), 12 * 3600);
    // Daylight time ends at 03:00 on 5 April 2026, 14:00 UTC the day before.
    assert_eq!(
        zone.local(utc("2026-04-04T13:59:00Z")),
        local("2026-04-05T02:59")
    );
    assert_eq!(
        zone.local(utc("2026-04-04T14:00:00Z")),
        local("2026-04-05T02:00")
    );
    // A time the change makes twice is the earlier one.
    assert_eq!(
        zone.instant(local("2026-04-05T02:30")),
        utc("2026-04-04T13:30:00Z")
    );
    // A time the change skips is the one after the gap.
    assert_eq!(
        zone.instant(local("2026-09-27T02:30")),
        utc("2026-09-26T14:30:00Z")
    );
    assert_eq!(
        zone.instant(local("2026-12-07T09:00")),
        utc("2026-12-06T20:00:00Z")
    );
    assert_eq!(
        Zone::utc().instant(local("2026-12-07T09:00")),
        utc("2026-12-07T09:00:00Z")
    );
}

// --- A CalDAV server standing in for iCloud or Nextcloud ---------------------

#[derive(Default)]
struct Dav {
    /// Each event resource by its path: its tag and text.
    events: HashMap<String, (u32, String)>,
    asked: Vec<(String, String, String)>,
    next_tag: u32,
}

fn multistatus(responses: &str) -> String {
    format!(
        r#"<?xml version="1.0" encoding="utf-8"?><d:multistatus xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:cs="http://calendarserver.org/ns/">{responses}</d:multistatus>"#
    )
}

fn calendars_answer() -> String {
    let zone = AUCKLAND.replace('&', "&amp;").replace('<', "&lt;");
    multistatus(&format!(
        r#"<d:response><d:href>/cal/</d:href><d:propstat><d:prop><d:resourcetype><d:collection/></d:resourcetype></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/shared/</d:href><d:propstat><d:prop><d:displayname>Team</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><d:current-user-privilege-set><d:privilege><d:read/></d:privilege></d:current-user-privilege-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat><d:propstat><d:prop><c:calendar-timezone/></d:prop><d:status>HTTP/1.1 404 Not Found</d:status></d:propstat></d:response>
<d:response><d:href>/cal/todo/</d:href><d:propstat><d:prop><d:displayname>Tasks</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>
<d:response><d:href>/cal/work/</d:href><d:propstat><d:prop><d:displayname>Work</d:displayname><d:resourcetype><d:collection/><c:calendar/></d:resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set><d:current-user-privilege-set><d:privilege><d:read/></d:privilege><d:privilege><d:write/></d:privilege></d:current-user-privilege-set><c:calendar-timezone>{zone}</c:calendar-timezone></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>"#
    ))
}

async fn dav() -> (String, Arc<Mutex<Dav>>) {
    use axum::{
        body::Bytes,
        http::{HeaderMap, Method, StatusCode, Uri, header},
        response::{IntoResponse, Response},
    };
    let state: Arc<Mutex<Dav>> = Default::default();
    let kept = state.clone();
    let app = axum::Router::new().fallback(
        move |method: Method, uri: Uri, headers: HeaderMap, body: Bytes| {
            let state = kept.clone();
            async move {
                let path = uri.path().to_owned();
                let body = String::from_utf8_lossy(&body).into_owned();
                let header = |name: &str| {
                    headers
                        .get(name)
                        .and_then(|v| v.to_str().ok())
                        .unwrap_or("")
                        .to_owned()
                };
                let mut dav = state.lock().unwrap();
                dav.asked
                    .push((method.to_string(), path.clone(), header("authorization")));
                // me@example.com with app-password.
                if header("authorization") != "Basic bWVAZXhhbXBsZS5jb206YXBwLXBhc3N3b3Jk" {
                    return StatusCode::UNAUTHORIZED.into_response();
                }
                let xml = |text: String| -> Response {
                    (
                        StatusCode::MULTI_STATUS,
                        [(header::CONTENT_TYPE, "application/xml")],
                        text,
                    )
                        .into_response()
                };
                match (method.as_str(), path.as_str()) {
                    ("PROPFIND", "/.well-known/caldav") => xml(multistatus(
                        "<d:response><d:href>/</d:href><d:propstat><d:prop><d:current-user-principal><d:href>/principals/me/</d:href></d:current-user-principal></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                    )),
                    ("PROPFIND", "/principals/me/") => xml(multistatus(
                        "<d:response><d:href>/principals/me/</d:href><d:propstat><d:prop><c:calendar-home-set><d:href>/cal/</d:href></c:calendar-home-set></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                    )),
                    ("PROPFIND", "/cal/") if header("depth") == "1" => xml(calendars_answer()),
                    ("REPORT", calendar) => {
                        assert!(body.contains("<c:expand"), "{body}");
                        let mut found: Vec<_> = dav
                            .events
                            .iter()
                            .filter(|(p, _)| p.starts_with(calendar))
                            .collect();
                        found.sort();
                        let responses: String = found
                            .into_iter()
                            .map(|(p, (tag, text))| {
                                format!(
                                    "<d:response><d:href>{p}</d:href><d:propstat><d:prop><d:getetag>\"{tag}\"</d:getetag><c:calendar-data>{}</c:calendar-data></d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>",
                                    text.replace('&', "&amp;").replace('<', "&lt;")
                                )
                            })
                            .collect();
                        xml(multistatus(&responses))
                    }
                    ("PUT", _) => {
                        let current = dav.events.get(&path).map(|(t, _)| format!("\"{t}\""));
                        let fresh = header("if-none-match") == "*";
                        let matches = header("if-match");
                        if (fresh && current.is_some())
                            || (!matches.is_empty() && current.as_deref() != Some(matches.as_str()))
                        {
                            return StatusCode::PRECONDITION_FAILED.into_response();
                        }
                        dav.next_tag += 1;
                        let tag = dav.next_tag;
                        dav.events.insert(path, (tag, body));
                        (StatusCode::CREATED, [(header::ETAG, format!("\"{tag}\""))]).into_response()
                    }
                    ("GET", _) => match dav.events.get(&path) {
                        Some((tag, text)) => {
                            ([(header::ETAG, format!("\"{tag}\""))], text.clone()).into_response()
                        }
                        None => StatusCode::NOT_FOUND.into_response(),
                    },
                    ("DELETE", _) => {
                        let current = dav.events.get(&path).map(|(t, _)| format!("\"{t}\""));
                        if current.as_deref() != Some(header("if-match").as_str()) {
                            return StatusCode::PRECONDITION_FAILED.into_response();
                        }
                        dav.events.remove(&path);
                        StatusCode::NO_CONTENT.into_response()
                    }
                    _ => StatusCode::NOT_FOUND.into_response(),
                }
            }
        },
    );
    (crate::accounts::testing::serve(app).await, state)
}

fn cfg(origin: &str, password: &str) -> Config {
    Config {
        username: "me@example.com".into(),
        password: password.into(),
        url: server_url(origin).unwrap(),
        name: NAME.into(),
    }
}

fn change(p: Value) -> Change {
    Change::parse(&p).unwrap()
}

#[tokio::test]
async fn calendars_are_found_from_the_server_alone() {
    let (origin, _) = dav().await;
    let found = calendars(&cfg(&origin, "app-password")).await.unwrap();
    // Event calendars only, the one you can change first.
    let names: Vec<_> = found
        .iter()
        .map(|c| (c.name.as_str(), c.can_edit))
        .collect();
    assert_eq!(names, [("Work", true), ("Team", false)]);
    assert_eq!(found[0].zone.name, "Pacific/Auckland");
    assert_eq!(found[1].zone.name, "UTC");
    let shown = calendars_json(&cfg(&origin, "app-password")).await.unwrap();
    assert_eq!(shown[0]["id"], "/cal/work/");
    assert_eq!(shown[0]["primary"], true);
    assert_eq!(shown[1]["primary"], false);

    let refused = calendars(&cfg(&origin, "wrong")).await.unwrap_err();
    assert_eq!(refused.code, 4210);
    assert!(
        refused.message.contains("app password"),
        "{}",
        refused.message
    );
}

#[tokio::test]
async fn an_event_is_added_listed_changed_and_deleted_in_the_calendars_time() {
    let (origin, state) = dav().await;
    let cfg = cfg(&origin, "app-password");
    let made = create(
        &cfg,
        &change(json!({
            "title": "Dentist, then lunch",
            "start": "2026-12-08T09:00",
            "end": "2026-12-08T10:00",
            "location": "Ponsonby",
        })),
        None,
    )
    .await
    .unwrap();
    let id = made["id"].as_str().unwrap().to_owned();
    assert!(id.starts_with("/cal/work/") && id.ends_with(".ics"), "{id}");
    {
        let dav = state.lock().unwrap();
        let (_, text) = &dav.events[&id];
        // Written in the calendar's own zone, which travels with it.
        assert!(
            text.contains("DTSTART;TZID=Pacific/Auckland:20261208T090000"),
            "{text}"
        );
        assert!(text.contains("BEGIN:VTIMEZONE"));
        assert!(text.contains("SUMMARY:Dentist\\, then lunch"));
    }

    let listed = list(&cfg, Some("2026-12-08"), Some("2026-12-09"), "", None, 10)
        .await
        .unwrap();
    assert_eq!(listed["account"], ID);
    assert_eq!(listed["time_zone"], "Pacific/Auckland");
    let event = &listed["events"][0];
    assert_eq!(event["title"], "Dentist, then lunch");
    assert_eq!(event["start"], "2026-12-08T09:00:00");
    assert_eq!(event["end"], "2026-12-08T10:00:00");
    assert_eq!(event["calendar_name"], "Work");
    assert_eq!(event["id"], id);
    // A search word that isn't in it leaves it out.
    let none = list(
        &cfg,
        Some("2026-12-08"),
        Some("2026-12-09"),
        "piano",
        None,
        10,
    )
    .await
    .unwrap();
    assert_eq!(none["events"], json!([]));

    // A new start alone keeps the hour it lasts.
    update(&cfg, &id, &change(json!({"start": "2026-12-08T14:00"})))
        .await
        .unwrap();
    let moved = list(&cfg, Some("2026-12-08"), Some("2026-12-09"), "", None, 10)
        .await
        .unwrap();
    assert_eq!(moved["events"][0]["start"], "2026-12-08T14:00:00");
    assert_eq!(moved["events"][0]["end"], "2026-12-08T15:00:00");
    assert!(state.lock().unwrap().events[&id].1.contains("SEQUENCE:1"));

    // A delete names the event it means.
    let wrong = delete(&cfg, &id, "Piano lesson").await.unwrap_err();
    assert!(
        wrong.message.contains("Dentist, then lunch"),
        "{}",
        wrong.message
    );
    let gone = delete(&cfg, &id, "dentist, then lunch").await.unwrap();
    assert_eq!(gone["deleted"], true);
    assert!(state.lock().unwrap().events.is_empty());
    // Every request carried the app password, and only over this computer.
    assert!(
        state
            .lock()
            .unwrap()
            .asked
            .iter()
            .all(|(_, _, auth)| auth.starts_with("Basic "))
    );
}

#[tokio::test]
async fn a_read_only_calendar_or_an_unknown_id_says_so() {
    let (origin, _) = dav().await;
    let cfg = cfg(&origin, "app-password");
    let refused = create(
        &cfg,
        &change(json!({"title": "Standup", "start": "2026-12-08T09:00"})),
        Some("/cal/shared/"),
    )
    .await
    .unwrap_err();
    assert_eq!(refused.code, 4302);
    assert!(refused.message.contains("Team"));
    let unknown = update(&cfg, "/elsewhere/x.ics", &change(json!({"title": "x"})))
        .await
        .unwrap_err();
    assert_eq!(unknown.code, 4215);
    let missing = delete(&cfg, "/cal/work/missing.ics", "x")
        .await
        .unwrap_err();
    assert_eq!(missing.code, 4215);
}

#[test]
fn expanded_events_read_in_the_calendars_zone() {
    let home = url::Url::parse("https://dav.example.com/cal/").unwrap();
    let calendars = calendars_from(&home, &parse_xml(&calendars_answer()).unwrap()).unwrap();
    let work = &calendars[0];
    // The server expands a weekly event into UTC instants; an all-day one
    // keeps its days, and a cancelled one is left out.
    let data = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:a\r\nRECURRENCE-ID:20261207T200000Z\r\nDTSTART:20261207T200000Z\r\nDURATION:PT30M\r\nSUMMARY:Standup\r\nATTENDEE;CN=Ana;PARTSTAT=TENTATIVE:mailto:ana@example.com\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:a\r\nRECURRENCE-ID:20261214T200000Z\r\nDTSTART:20261214T200000Z\r\nDURATION:PT30M\r\nSUMMARY:Standup\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let day = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:b\r\nDTSTART;VALUE=DATE:20261225\r\nDTEND;VALUE=DATE:20261227\r\nSUMMARY:Holiday\r\nEND:VEVENT\r\nBEGIN:VEVENT\r\nUID:c\r\nDTSTART:20261225T000000Z\r\nSTATUS:CANCELLED\r\nSUMMARY:Gone\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
    let answer = multistatus(&format!(
        "<d:response><d:href>/cal/work/a.ics</d:href><d:propstat><d:prop><c:calendar-data>{data}</c:calendar-data></d:prop></d:propstat></d:response><d:response><d:href>/cal/work/b.ics</d:href><d:propstat><d:prop><c:calendar-data>{day}</c:calendar-data></d:prop></d:propstat></d:response>"
    ));
    let events = events_from(&parse_xml(&answer).unwrap(), work);
    assert_eq!(events.len(), 3, "{events:#?}");
    assert_eq!(events[0]["start"], "2026-12-08T09:00:00");
    assert_eq!(events[0]["end"], "2026-12-08T09:30:00");
    assert_eq!(events[0]["repeats"], true);
    assert_eq!(events[0]["attendees"][0]["response"], "maybe");
    assert_eq!(events[1]["start"], "2026-12-15T09:00:00");
    assert_eq!(events[2]["title"], "Holiday");
    assert_eq!(events[2]["all_day"], true);
    assert_eq!(events[2]["start"], "2026-12-25");
    assert_eq!(events[2]["end"], "2026-12-26");
}

#[test]
fn the_password_leaves_https_only_for_a_server_on_this_computer() {
    let remote = cfg("https://cloud.example.com/dav", "pw");
    let url = |text: &str| url::Url::parse(text).unwrap();
    assert!(carries_password(
        &remote,
        &url("https://p01.example.net/x/")
    ));
    // A remote server can't send the daemon's password to this computer in the clear.
    assert!(!carries_password(&remote, &url("http://127.0.0.1:9119/")));
    assert!(!carries_password(
        &remote,
        &url("http://cloud.example.com/dav")
    ));
    let local = cfg("http://localhost:5232", "pw");
    assert!(carries_password(&local, &url("http://127.0.0.1:5232/a/")));
    assert!(!carries_password(&local, &url("http://cloud.example.com/")));
}

#[test]
fn a_rule_that_ended_years_ago_still_decides_the_offset() {
    // São Paulo kept summer time until 2019; in 2026 it is standard time.
    let ics = "BEGIN:VCALENDAR\r\nBEGIN:VTIMEZONE\r\nTZID:America/Sao_Paulo\r\nBEGIN:STANDARD\r\nTZOFFSETFROM:-0200\r\nTZOFFSETTO:-0300\r\nDTSTART:20080217T000000\r\nRRULE:FREQ=YEARLY;BYMONTH=2;BYDAY=3SU;UNTIL=20190217T020000Z\r\nEND:STANDARD\r\nBEGIN:DAYLIGHT\r\nTZOFFSETFROM:-0300\r\nTZOFFSETTO:-0200\r\nDTSTART:20081019T000000\r\nRRULE:FREQ=YEARLY;BYMONTH=10;BYDAY=3SU;UNTIL=20181104T030000Z\r\nEND:DAYLIGHT\r\nEND:VTIMEZONE\r\nEND:VCALENDAR\r\n";
    let cal = parse_ics(ics).unwrap();
    let zone = Zone::from_component(cal.all("VTIMEZONE").next().unwrap()).unwrap();
    assert_eq!(zone.offset_at(utc("2026-12-07T12:00:00Z")), -3 * 3600);
    assert_eq!(zone.offset_at(utc("2026-07-07T12:00:00Z")), -3 * 3600);
    assert_eq!(zone.offset_at(utc("2017-12-07T12:00:00Z")), -2 * 3600);
}

#[tokio::test]
async fn a_change_stays_in_its_calendar_zone_and_series() {
    let (origin, state) = dav().await;
    let cfg = cfg(&origin, "app-password");
    // Another zone has no VTIMEZONE Hexbot could write: refused, offsets work.
    let other = create(
        &cfg,
        &change(
            json!({"title": "Call", "start": "2026-12-08T09:00", "time_zone": "America/New_York"}),
        ),
        None,
    )
    .await
    .unwrap_err();
    assert!(
        other.message.contains("Pacific/Auckland"),
        "{}",
        other.message
    );
    let made = create(
        &cfg,
        &change(json!({"title": "Standup", "start": "2026-12-08T09:00:00-05:00"})),
        None,
    )
    .await
    .unwrap();
    let id = made["id"].as_str().unwrap().to_owned();
    // An id from a bot never leaves its calendar.
    for wrong in [
        "/cal/work/../../secret.ics",
        "/cal/work/%2e%2e/%2e%2e/secret.ics",
        "/cal/work/.%2e/other/secret.ics",
        "/cal/work/%2e%2e%2fother%2fsecret.ics",
        "/cal/work/..%5csecret.ics",
        "/cal/work/x.ics?y=1",
        "//evil.example/cal/work/x.ics",
        "/cal/work/",
    ] {
        let refused = update(&cfg, wrong, &change(json!({"title": "x"})))
            .await
            .unwrap_err();
        assert_eq!(refused.code, 4215, "{wrong}: {}", refused.message);
    }
    // A repeating event keeps its time: a new one would move every date.
    {
        let mut dav = state.lock().unwrap();
        let event = dav.events.get_mut(&id).unwrap();
        event.1 = event
            .1
            .replace("BEGIN:VEVENT\r\n", "BEGIN:VEVENT\r\nRRULE:FREQ=WEEKLY\r\n");
    }
    let moved = update(&cfg, &id, &change(json!({"start": "2026-12-15T10:00"})))
        .await
        .unwrap_err();
    assert!(moved.message.contains("repeats"), "{}", moved.message);
    update(&cfg, &id, &change(json!({"title": "Team standup"})))
        .await
        .unwrap();
    assert!(
        state.lock().unwrap().events[&id]
            .1
            .contains("SUMMARY:Team standup")
    );
}
