//! Site icons for vault items. The daemon asks each site for its own icon,
//! once, as KeePassXC's Download favicon does: the page's `<link rel=icon>`
//! or `apple-touch-icon`, else `/favicon.ico`. No icon service learns which
//! sites are saved. The icon, a PNG of at most 64 pixels, is kept in the
//! vault as the item's KeePass custom icon (`vault::set_icon`), so it is as
//! private as the vault and KeePass apps show it too. A site without one,
//! and an address that is a bare IP, gets letters in the apps instead; a
//! site that had none is asked again after a week.
use crate::Result;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::{Arc, Mutex, OnceLock},
    time::Duration,
};

/// How long a site without an icon waits before it is asked again.
const RETRY_AFTER: i64 = 7 * 24 * 3600;
/// Items looked at in one pass; the next list asks for the rest.
const PER_PASS: usize = 40;
const MAX_PAGE: usize = 512 * 1024;
const MAX_ICON: usize = 1024 * 1024;
const SIZE: u32 = 64;

#[derive(Default)]
struct Pass {
    /// Another pass was asked for while this one ran.
    again: bool,
}

fn passes() -> &'static Mutex<HashMap<(PathBuf, String), Pass>> {
    static PASSES: OnceLock<Mutex<HashMap<(PathBuf, String), Pass>>> = OnceLock::new();
    PASSES.get_or_init(Default::default)
}

/// Looks for the icons a user's items lack, in the background, one pass per
/// user at a time; `changed` runs after a pass that set any.
pub fn look_for(home: &Path, owner: &str, changed: Arc<dyn Fn() + Send + Sync>) {
    let Ok(handle) = tokio::runtime::Handle::try_current() else {
        return;
    };
    let key = (home.to_owned(), owner.to_owned());
    {
        let mut passes = passes().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(pass) = passes.get_mut(&key) {
            pass.again = true;
            return;
        }
        passes.insert(key.clone(), Pass::default());
    }
    handle.spawn(async move {
        loop {
            let (found, more) = pass(&key.0, &key.1).await.unwrap_or((false, false));
            if found {
                changed();
            }
            let mut passes = passes().lock().unwrap_or_else(|e| e.into_inner());
            match passes.get_mut(&key) {
                // A full pass leaves more to look at: the next goes on at once.
                Some(_) if more => {}
                Some(pass) if pass.again => pass.again = false,
                _ => {
                    passes.remove(&key);
                    break;
                }
            }
        }
    });
}

/// One pass: whether it set any icon, and whether items are left for another.
async fn pass(home: &Path, owner: &str) -> Result<(bool, bool)> {
    let wanted = {
        let (home, owner) = (home.to_owned(), owner.to_owned());
        tokio::task::spawn_blocking(move || crate::vault::icons_wanted(&home, &owner, RETRY_AFTER))
            .await
            .map_err(|e| crate::Error::new(5200, e.to_string()))??
    };
    if wanted.is_empty() {
        return Ok((false, false));
    }
    let private = PRIVATE || crate::common::daemon_allows_private_urls(home).unwrap_or(false);
    // One look per site, shared by its items. Addresses with no site icon
    // are left out before the pass is counted, so they never crowd one out.
    let mut seen: HashMap<String, Option<Vec<u8>>> = HashMap::new();
    let mut found = false;
    let usable = wanted
        .into_iter()
        .filter_map(|(id, url)| origin(&url).map(|origin| (id, url, origin)))
        .take(PER_PASS)
        .collect::<Vec<_>>();
    let more = usable.len() == PER_PASS;
    for (id, url, origin) in usable {
        let icon = match seen.get(&origin) {
            Some(icon) => icon.clone(),
            None => {
                let icon = fetch(&origin, private).await;
                seen.insert(origin, icon.clone());
                icon
            }
        };
        let (home, owner) = (home.to_owned(), owner.to_owned());
        let set = tokio::task::spawn_blocking(move || {
            crate::vault::set_icon(&home, &owner, &id, &url, icon)
        })
        .await
        .map_err(|e| crate::Error::new(5200, e.to_string()))?;
        match set {
            Ok(set) => found |= set,
            // A vault that can't be written now stops the pass, and the
            // icons already set are still announced.
            Err(_) => return Ok((found, false)),
        }
    }
    Ok((found, more))
}

/// Tests serve their site on loopback. A daemon's icons follow its own
/// `security.allow_private_urls`, off by default: a saved address, its
/// redirects and its icon links all go through the network safety check, as
/// the web tools do, so unless the user allows it a vault item can't make
/// the daemon call a router or a local service. Cloud metadata never is.
const PRIVATE: bool = cfg!(test);
/// Icons tried for one site, its page's links and the usual paths included.
const CANDIDATES: usize = 6;
const REQUEST: Duration = Duration::from_secs(8);

/// One GET through `common::safe_get`, whole within a few seconds.
async fn get(url: &str, max: usize, private: bool) -> Option<(url::Url, Vec<u8>)> {
    tokio::time::timeout(REQUEST, async {
        let response = crate::common::safe_get(url, private).await.ok()?;
        let at = response.url().clone();
        Some((at, body(response, max).await?))
    })
    .await
    .ok()
    .flatten()
}

/// The site an item's icon comes from: its scheme, host and port. A bare IP
/// address has no site icon worth asking for.
pub fn origin(url: &str) -> Option<String> {
    let url = url::Url::parse(url).ok()?;
    if !matches!(url.scheme(), "http" | "https") {
        return None;
    }
    match url.host()? {
        url::Host::Domain(_) => {}
        url::Host::Ipv4(_) | url::Host::Ipv6(_) => return None,
    }
    Some(url.origin().ascii_serialization())
}

/// Reads at most `max` bytes of a response.
async fn body(mut response: reqwest::Response, max: usize) -> Option<Vec<u8>> {
    if !response.status().is_success() {
        return None;
    }
    let mut out = Vec::new();
    while let Some(chunk) = response.chunk().await.ok()? {
        out.extend_from_slice(&chunk);
        if out.len() > max {
            return None;
        }
    }
    Some(out)
}

async fn fetch(origin: &str, private: bool) -> Option<Vec<u8>> {
    let mut candidates = vec![];
    let mut base = url::Url::parse(origin).ok()?;
    if let Some((at, html)) = get(origin, MAX_PAGE, private).await {
        base = at;
        candidates = links(&String::from_utf8_lossy(&html));
    }
    let mut urls = candidates
        .into_iter()
        .filter_map(|href| base.join(&href).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https" | "data"))
        .collect::<Vec<_>>();
    for fallback in ["/favicon.ico", "/apple-touch-icon.png"] {
        if let Ok(url) = base.join(fallback) {
            urls.push(url);
        }
    }
    urls.dedup();
    for url in urls.into_iter().take(CANDIDATES) {
        let bytes = if url.scheme() == "data" {
            data_url(url.as_str())
        } else {
            get(url.as_str(), MAX_ICON, private)
                .await
                .map(|(_, bytes)| bytes)
        };
        // Decoding is CPU work: off the async workers.
        let png = match bytes {
            Some(bytes) => tokio::task::spawn_blocking(move || normalize(&bytes))
                .await
                .ok()
                .flatten(),
            None => None,
        };
        if png.is_some() {
            return png;
        }
    }
    None
}

fn data_url(url: &str) -> Option<Vec<u8>> {
    use base64::Engine;
    let (meta, data) = url.strip_prefix("data:")?.split_once(',')?;
    if !meta.ends_with(";base64") || data.len() > MAX_ICON * 2 {
        return None;
    }
    base64::engine::general_purpose::STANDARD
        .decode(data.trim())
        .ok()
}

/// An icon as the vault keeps it: a PNG that fits in 64 pixels. SVG and
/// anything smaller than 16 pixels are not icons it can use.
pub fn normalize(bytes: &[u8]) -> Option<Vec<u8>> {
    // A small file can claim a huge picture: decoding is bounded too.
    let mut limits = image::Limits::default();
    limits.max_image_width = Some(1024);
    limits.max_image_height = Some(1024);
    limits.max_alloc = Some(16 * 1024 * 1024);
    let mut reader = image::ImageReader::new(std::io::Cursor::new(bytes))
        .with_guessed_format()
        .ok()?;
    reader.limits(limits);
    let image = reader.decode().ok()?;
    if image.width() < 16 || image.height() < 16 {
        return None;
    }
    let image = if image.width() > SIZE || image.height() > SIZE {
        image.resize(SIZE, SIZE, image::imageops::FilterType::Lanczos3)
    } else {
        image
    };
    let mut out = std::io::Cursor::new(Vec::new());
    image
        .to_rgba8()
        .write_to(&mut out, image::ImageFormat::Png)
        .ok()?;
    Some(out.into_inner())
}

/// The icons a page names, best first: Apple's touch icon and the largest
/// `rel=icon` that isn't SVG.
pub fn links(html: &str) -> Vec<String> {
    let lower = html.to_ascii_lowercase();
    let mut found: Vec<(u32, String)> = vec![];
    let mut at = 0;
    while let Some(start) = lower[at..].find("<link") {
        let start = at + start;
        let Some(end) = lower[start..].find('>') else {
            break;
        };
        let end = start + end;
        at = end;
        let tag = &html[start + 5..end];
        let attrs = attributes(tag);
        let get = |name: &str| {
            attrs
                .iter()
                .find(|(k, _)| k == name)
                .map(|(_, v)| v.as_str())
                .unwrap_or("")
        };
        let rel = get("rel").to_ascii_lowercase();
        let rels = rel.split_whitespace().collect::<Vec<_>>();
        let touch = rels.iter().any(|r| r.starts_with("apple-touch-icon"));
        if !touch && !rels.contains(&"icon") {
            continue;
        }
        let href = get("href").trim().to_owned();
        let kind = get("type").to_ascii_lowercase();
        if href.is_empty()
            || kind.contains("svg")
            || href
                .to_ascii_lowercase()
                .split(['?', '#'])
                .next()
                .unwrap_or("")
                .ends_with(".svg")
        {
            continue;
        }
        let size = get("sizes")
            .split_whitespace()
            .filter_map(|s| {
                s.to_ascii_lowercase()
                    .split_once('x')
                    .and_then(|(w, _)| w.parse::<u32>().ok())
            })
            .max()
            .unwrap_or(if touch { 180 } else { 32 });
        found.push((size, href));
    }
    // Large enough to look sharp, and not one that takes long to fetch.
    found.sort_by_key(|(size, _)| {
        if *size >= 32 {
            (0, size.abs_diff(180))
        } else {
            (1, u32::MAX - size)
        }
    });
    found.into_iter().map(|(_, href)| href).collect()
}

/// A tag's attributes, names lowercased, values unquoted and unescaped.
fn attributes(tag: &str) -> Vec<(String, String)> {
    let mut out = vec![];
    let chars = tag.char_indices().collect::<Vec<_>>();
    let mut i = 0;
    while i < chars.len() {
        while i < chars.len() && (chars[i].1.is_whitespace() || chars[i].1 == '/') {
            i += 1;
        }
        let start = i;
        while i < chars.len() && !chars[i].1.is_whitespace() && chars[i].1 != '=' {
            i += 1;
        }
        if start == i {
            i += 1;
            continue;
        }
        let name =
            tag[chars[start].0..chars.get(i).map_or(tag.len(), |c| c.0)].to_ascii_lowercase();
        while i < chars.len() && chars[i].1.is_whitespace() {
            i += 1;
        }
        if i >= chars.len() || chars[i].1 != '=' {
            out.push((name, String::new()));
            continue;
        }
        i += 1;
        while i < chars.len() && chars[i].1.is_whitespace() {
            i += 1;
        }
        let value = if i < chars.len() && (chars[i].1 == '"' || chars[i].1 == '\'') {
            let quote = chars[i].1;
            i += 1;
            let begin = i;
            while i < chars.len() && chars[i].1 != quote {
                i += 1;
            }
            let value = &tag[chars.get(begin).map_or(tag.len(), |c| c.0)
                ..chars.get(i).map_or(tag.len(), |c| c.0)];
            i += 1;
            value
        } else {
            let begin = i;
            while i < chars.len() && !chars[i].1.is_whitespace() {
                i += 1;
            }
            &tag[chars.get(begin).map_or(tag.len(), |c| c.0)
                ..chars.get(i).map_or(tag.len(), |c| c.0)]
        };
        out.push((name, value.replace("&amp;", "&")));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn png(size: u32) -> Vec<u8> {
        let image = image::RgbaImage::from_pixel(size, size, image::Rgba([200, 30, 30, 255]));
        let mut out = std::io::Cursor::new(Vec::new());
        image.write_to(&mut out, image::ImageFormat::Png).unwrap();
        out.into_inner()
    }

    #[test]
    fn pages_name_their_best_icon_first() {
        let html = r#"<html><head>
            <link rel="stylesheet" href="/a.css">
            <link rel='icon' type='image/svg+xml' href='/i.svg'>
            <LINK REL="shortcut icon" href="/favicon.ico">
            <link rel="icon" sizes="16x16" href="/16.png">
            <link href="/192.png?v=2&amp;x=1" rel="icon" sizes="192x192">
            <link rel="apple-touch-icon" href=/touch.png>
            <link rel="mask-icon" href="/mask.svg">
        </head></html>"#;
        assert_eq!(
            links(html),
            vec!["/touch.png", "/192.png?v=2&x=1", "/favicon.ico", "/16.png"]
        );
    }

    #[test]
    fn icons_are_kept_as_small_pngs() {
        let big = normalize(&png(256)).unwrap();
        let shown = image::load_from_memory(&big).unwrap();
        assert_eq!((shown.width(), shown.height()), (64, 64));
        assert!(big.starts_with(b"\x89PNG"));
        assert!(normalize(&png(8)).is_none(), "too small to show");
        assert!(normalize(b"<svg></svg>").is_none());
        assert_eq!(
            image::load_from_memory(&normalize(&png(32)).unwrap())
                .unwrap()
                .width(),
            32
        );
    }

    #[test]
    fn bare_addresses_have_no_site_icon() {
        assert_eq!(
            origin("https://www.example.com/login?x=1").as_deref(),
            Some("https://www.example.com")
        );
        assert_eq!(
            origin("http://homeassistant.local:8123/").as_deref(),
            Some("http://homeassistant.local:8123")
        );
        assert_eq!(origin("http://192.168.0.70/"), None);
        assert_eq!(origin("http://[::1]:80/"), None);
        assert_eq!(origin("ftp://example.com"), None);
    }

    #[tokio::test]
    async fn a_site_gives_its_icon_to_the_vault() {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        let icon = png(128);
        let served = icon.clone();
        tokio::spawn(async move {
            loop {
                let Ok((mut socket, _)) = listener.accept().await else {
                    break;
                };
                let served = served.clone();
                tokio::spawn(async move {
                    let mut buf = vec![0; 4096];
                    let n = socket.read(&mut buf).await.unwrap_or(0);
                    let request = String::from_utf8_lossy(&buf[..n]).to_string();
                    let (kind, body) = if request.starts_with("GET /i/icon.png") {
                        ("image/png", served)
                    } else if request.starts_with("GET / ") {
                        (
                            "text/html",
                            b"<link rel=icon sizes=128x128 href=/i/icon.png>".to_vec(),
                        )
                    } else {
                        let _ = socket
                            .write_all(b"HTTP/1.1 404 Not Found\r\ncontent-length: 0\r\nconnection: close\r\n\r\n")
                            .await;
                        return;
                    };
                    let head = format!(
                        "HTTP/1.1 200 OK\r\ncontent-type: {kind}\r\ncontent-length: {}\r\nconnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = socket.write_all(head.as_bytes()).await;
                    let _ = socket.write_all(&body).await;
                });
            }
        });
        let home = tempfile::tempdir().unwrap();
        let h = home.path();
        crate::db::migrate(h).unwrap();
        crate::db::open(h)
            .unwrap()
            .execute_batch(
                "INSERT INTO users(id,display_name,role,created_at) VALUES('alice','Alice','admin',0);",
            )
            .unwrap();
        let url = format!("http://localhost:{port}/login");
        let item = crate::vault::save(h, "alice", &serde_json::json!({"url":url,"password":"pw"}))
            .unwrap();
        assert_eq!(pass(h, "alice").await.unwrap(), (true, false));
        let item = crate::vault::find(h, "alice", item["id"].as_str().unwrap()).unwrap();
        let id = item["icon"].as_str().unwrap();
        let icons = crate::vault::icons(h, "alice").unwrap();
        assert!(
            icons[id]
                .as_str()
                .unwrap()
                .starts_with("data:image/png;base64,")
        );
        // Nothing is asked twice.
        assert_eq!(pass(h, "alice").await.unwrap(), (false, false));
        // A daemon never asks its own network's addresses, however it is named.
        assert_eq!(
            fetch(&format!("http://localhost:{port}"), false).await,
            None
        );
    }
}
