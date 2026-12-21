//! Files a chat's side panel opens: what the user attached and what the bot
//! wrote. The panel reads them, and saves the user's edits to text files, only
//! inside the folders the bot itself may write: the chat's working folder, the
//! bot's `artifacts` folder and the chat's `attachments` folder.
use super::*;

/// Text the panel edits; the bot's own edit tool handles larger files.
const TEXT_LIMIT: usize = 2 * 1024 * 1024;
/// Read-only files, including streamed media, match the attachment limit.
const READ_LIMIT: u64 = 45 * 1024 * 1024;
use super::pi_files::{SAVES, version_of};

/// Only formats that a native media player or raster image view can display.
fn playable_mime(path: &Path) -> Option<&'static str> {
    let mime = mime_of(path);
    (mime.starts_with("audio/")
        || mime.starts_with("video/")
        || (mime.starts_with("image/") && mime != "image/svg+xml"))
        .then_some(mime)
}

pub(crate) struct OpenMedia {
    pub file: fs::File,
    pub mime: &'static str,
    pub size: u64,
    pub modified: u64,
    pub version: String,
}

#[cfg(unix)]
pub(crate) fn open_media(path: &Path) -> Result<OpenMedia> {
    use std::os::unix::fs::MetadataExt;
    let mime = playable_mime(path).ok_or_else(|| Error::new(4202, "not playable media"))?;
    let file = super::files::FileAccess::open(path, false)?.open_regular()?;
    let meta = file.metadata()?;
    if meta.len() > READ_LIMIT {
        return Err(Error::new(
            4202,
            "media must be a regular file of at most 45 MiB",
        ));
    }
    Ok(OpenMedia {
        file,
        mime,
        size: meta.len(),
        modified: modified_ms(&meta),
        version: format!(
            "{}:{}:{}:{}:{}",
            meta.dev(),
            meta.ino(),
            meta.len(),
            meta.ctime(),
            meta.ctime_nsec()
        ),
    })
}

#[cfg(not(unix))]
pub(crate) fn open_media(_path: &Path) -> Result<OpenMedia> {
    Err(Error::new(
        4202,
        "Media streaming requires a macOS or Linux daemon.",
    ))
}

impl Runtime {
    pub(crate) async fn panel_path(
        &self,
        caller: &str,
        session: &str,
        name: &str,
    ) -> Result<PathBuf> {
        let (live, _) = self.live(caller, session, false).await?;
        self.file_path(&live, name)
    }

    pub(super) async fn read_file(&self, s: &Live, p: &Value) -> Result<Value> {
        let path = self.file_path(s, required(p, "path")?)?;
        let stream = p["stream_media"] == true;
        tokio::task::spawn_blocking(move || {
            if stream && playable_mime(&path).is_some() {
                let media = open_media(&path)?;
                return Ok(json!({
                    "path":path, "name":path.file_name().and_then(|s| s.to_str()), "mime":media.mime,
                    "size":media.size, "modified":media.modified, "version":media.version
                }));
            }
            read_payload(&path)
        })
        .await.map_err(|e| Error::new(5200, e.to_string()))?
    }

    pub(super) async fn write_file(&self, s: &Live, p: &Value) -> Result<Value> {
        let path = self.file_path(s, required(p, "path")?)?;
        let expected = p["version"].as_str().map(str::to_owned);
        // A picture or Office file the panel edited comes back whole, as a data URL.
        // It always names the version it edited: a whole file has no merge.
        if let Some(data_url) = p["data_url"].as_str() {
            let expected =
                expected.ok_or_else(|| Error::new(4200, "missing parameter: version"))?;
            let bytes = decode_data_url(data_url)?;
            return tokio::task::spawn_blocking(move || write_bytes(&path, &bytes, &expected))
                .await
                .map_err(|e| Error::new(5200, e.to_string()))?;
        }
        let text = p["text"]
            .as_str()
            .ok_or_else(|| Error::new(4200, "missing parameter: text"))?
            .to_owned();
        tokio::task::spawn_blocking(move || write_text(&path, &text, expected.as_deref()))
            .await
            .map_err(|e| Error::new(5200, e.to_string()))?
    }

    /// `hexbot_share_file`: the bot hands the user the files it chose. Like a
    /// visual, the card lives in the call's own arguments; this checks that
    /// the file is one the chat can open, so a card never leads nowhere.
    pub(super) fn share_file(&self, s: &Live, args: &Value) -> Result<Value> {
        if !shows_visuals(&self.home, &s.stored)? {
            return Err(Error::new(
                4202,
                "Files are shared only in your chat with the user. Name the file in your reply here.",
            ));
        }
        if args.get("paths").is_some() {
            let paths = common::string_list(args, "paths")?;
            if !args["path"].is_null() || paths.len() > 20 {
                return Err(Error::new(
                    4202,
                    "Use path for one file or paths for up to 20.",
                ));
            }
            // Cards appear only on success, after every file passed the same checks.
            let files = paths
                .iter()
                .map(|path| self.shared_file(s, path))
                .collect::<Result<Vec<_>>>()?;
            return Ok(json!({"shared":true, "files":files}));
        }
        let mut file = self.shared_file(s, required(args, "path")?)?;
        file["shared"] = json!(true);
        file["note"] = json!(
            "The user sees the file under your reply and can open or play it. Don't repeat its path or contents."
        );
        Ok(file)
    }

    fn shared_file(&self, s: &Live, value: &str) -> Result<Value> {
        let path = self.file_path(s, value)?;
        let size = fs::metadata(&path)?.len();
        // The card opens through `read_payload`, which refuses larger files.
        if size > READ_LIMIT {
            return Err(Error::new(
                4202,
                format!(
                    "The file is over {} MiB, too large to open in the chat. Make it smaller or split it.",
                    READ_LIMIT / 1024 / 1024
                ),
            ));
        }
        Ok(json!({
            "name": path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
            "size": size,
        }))
    }

    pub(super) fn file_path(&self, s: &Live, value: &str) -> Result<PathBuf> {
        let roots = file_roots(&self.home, &s.bot, &s.stored)?;
        resolve_in(&roots, value, crate::osutil::user_home().as_deref())
    }
}

pub(super) fn file_roots(home: &Path, bot: &str, stored: &str) -> Result<[PathBuf; 3]> {
    Ok([
        crate::native_tools::section_workdir(home, bot, stored)?,
        crate::catalog::profile(home, bot)?.join("artifacts"),
        store::session_dir(home, stored)?.join("attachments"),
    ])
}

/// `~`, `$HOME` or `${HOME}` at the start is the user's home, as the bot's file
/// tools read it, so a path the bot wrote with one opens here too.
fn expand_home(value: &str, home: Option<&Path>) -> PathBuf {
    let rest = ["${HOME}", "$HOME", "~"].iter().find_map(|prefix| {
        value
            .strip_prefix(prefix)
            .filter(|rest| rest.is_empty() || rest.starts_with('/'))
    });
    match (rest, home) {
        (Some(rest), Some(home)) => home.join(rest.trim_start_matches('/')),
        _ => PathBuf::from(value),
    }
}

/// The existing regular file `value` names, once symlinks are resolved, if it
/// is inside one of `roots`. A relative path is taken from the first root.
pub(super) fn resolve_in(roots: &[PathBuf], value: &str, home: Option<&Path>) -> Result<PathBuf> {
    let input = expand_home(value, home);
    let input = if input.is_absolute() {
        input
    } else {
        roots
            .first()
            .ok_or_else(|| Error::new(4302, "no folder to open files from"))?
            .join(input)
    };
    let path = fs::canonicalize(&input).map_err(|_| Error::new(4204, "file not found"))?;
    let inside = roots
        .iter()
        .filter_map(|root| fs::canonicalize(root).ok())
        .any(|root| path.starts_with(root));
    if !inside {
        return Err(Error::new(
            4302,
            "only files in the bot's working folder, its artifacts or this chat's attachments open here",
        ));
    }
    if !fs::metadata(&path)?.is_file() {
        return Err(Error::new(4202, "not a file"));
    }
    Ok(path)
}

fn modified_ms(meta: &fs::Metadata) -> u64 {
    meta.modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |since| since.as_millis() as u64)
}

/// A format that is bytes however they decode: a PDF can be all ASCII, and
/// editing it as text would break it.
fn binary_format(path: &Path) -> bool {
    let mime = mime_of(path);
    mime == "application/pdf"
        || mime.contains("officedocument")
        || mime.starts_with("video/")
        || mime.starts_with("audio/")
        || (mime.starts_with("image/") && mime != "image/svg+xml")
}

pub(super) fn mime_of(path: &Path) -> &'static str {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .unwrap_or("")
        .to_ascii_lowercase();
    match ext.as_str() {
        "md" | "markdown" => "text/markdown",
        "txt" | "log" => "text/plain",
        "csv" => "text/csv",
        "json" => "application/json",
        "html" | "htm" => "text/html",
        "pdf" => "application/pdf",
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "svg" => "image/svg+xml",
        "mp4" | "m4v" => "video/mp4",
        "mov" => "video/quicktime",
        "webm" => "video/webm",
        "mp3" => "audio/mpeg",
        "m4a" => "audio/mp4",
        "aac" => "audio/aac",
        "wav" => "audio/wav",
        "ogg" | "oga" => "audio/ogg",
        "opus" => "audio/opus",
        "flac" => "audio/flac",
        "docx" => "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "xlsx" => "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "pptx" => "application/vnd.openxmlformats-officedocument.presentationml.presentation",
        _ => "application/octet-stream",
    }
}

/// Text when the file is UTF-8 without NUL bytes and small enough to edit,
/// otherwise its bytes as a data URL.
pub(super) fn read_payload(path: &Path) -> Result<Value> {
    let meta = fs::metadata(path)?;
    if meta.len() > READ_LIMIT {
        return Err(Error::new(
            4202,
            format!("file exceeds {} MiB", READ_LIMIT / 1024 / 1024),
        ));
    }
    let bytes = fs::read(path)?;
    let mut result = json!({
        "path": path,
        "name": path.file_name().and_then(|n| n.to_str()).unwrap_or(""),
        "size": meta.len(),
        "modified": modified_ms(&meta),
        "version": version_of(&bytes),
        "mime": mime_of(path),
    });
    match std::str::from_utf8(&bytes) {
        Ok(text) if bytes.len() <= TEXT_LIMIT && !text.contains('\0') && !binary_format(path) => {
            result["text"] = json!(text);
        }
        _ => {
            result["data_url"] = json!(format!(
                "data:{};base64,{}",
                mime_of(path),
                base64::engine::general_purpose::STANDARD.encode(&bytes)
            ));
        }
    }
    Ok(result)
}

/// Swaps in the new bytes through a directory handle that refuses symlinks,
/// so a folder replaced by a link after the check cannot redirect the save.
#[cfg(unix)]
fn replace(path: &Path, bytes: &[u8], meta: &fs::Metadata) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    super::files::FileAccess::open(path, false)?
        .write_keeping_mode(bytes, (meta.permissions().mode() & 0o777) as libc::mode_t)
}

#[cfg(not(unix))]
fn replace(path: &Path, bytes: &[u8], meta: &fs::Metadata) -> Result<()> {
    use std::io::Write;
    let dir = path
        .parent()
        .ok_or_else(|| Error::new(4202, "invalid file path"))?;
    let mut temp = tempfile::NamedTempFile::new_in(dir)?;
    temp.write_all(bytes)?;
    temp.as_file().set_permissions(meta.permissions())?;
    temp.persist(path).map_err(|e| Error::from(e.error))?;
    Ok(())
}

/// Replaces a text file's contents in one step. `expected` is the version the
/// editor last read; a different one means the bot changed the file since, and
/// the save is refused rather than overwriting that change.
pub(super) fn write_text(path: &Path, text: &str, expected: Option<&str>) -> Result<Value> {
    let _save = SAVES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if text.len() > TEXT_LIMIT {
        return Err(Error::new(
            4202,
            format!("text exceeds {} MiB", TEXT_LIMIT / 1024 / 1024),
        ));
    }
    let meta = fs::metadata(path)?;
    let current = fs::read(path)?;
    if let Some(expected) = expected
        && version_of(&current) != expected
    {
        return Err(Error::new(4209, "the file changed since it was opened"));
    }
    if binary_format(path) || std::str::from_utf8(&current).is_err() || current.contains(&0) {
        return Err(Error::new(4202, "only text files can be edited here"));
    }
    replace(path, text.as_bytes(), &meta)?;
    let meta = fs::metadata(path)?;
    Ok(json!({
        "path": path,
        "size": meta.len(),
        "modified": modified_ms(&meta),
        "version": version_of(text.as_bytes()),
    }))
}

/// The bytes of a `data:<mime>;base64,<payload>` URL.
fn decode_data_url(value: &str) -> Result<Vec<u8>> {
    let payload = value
        .strip_prefix("data:")
        .and_then(|rest| rest.split_once(";base64,"))
        .map(|(_, payload)| payload)
        .ok_or_else(|| Error::new(4200, "data_url must be a base64 data URL"))?;
    // Base64 is 4/3 the size: refuse a payload too large before decoding it.
    if payload.len() as u64 > READ_LIMIT / 3 * 4 + 4 {
        return Err(Error::new(
            4202,
            format!("file exceeds {} MiB", READ_LIMIT / 1024 / 1024),
        ));
    }
    base64::engine::general_purpose::STANDARD
        .decode(payload)
        .map_err(|_| Error::new(4200, "data_url is not valid base64"))
}

/// Whether `bytes` are a file of the format `path` names, for the binary
/// formats the panel edits: a picture it draws on, or an Office file it changes.
fn editable_bytes(path: &Path, bytes: &[u8]) -> bool {
    match mime_of(path) {
        "image/png" => bytes.starts_with(b"\x89PNG\r\n\x1a\n"),
        "image/jpeg" => bytes.starts_with(&[0xff, 0xd8, 0xff]),
        "image/webp" => bytes.len() > 12 && &bytes[..4] == b"RIFF" && &bytes[8..12] == b"WEBP",
        mime if mime.contains("officedocument") => bytes.starts_with(b"PK\x03\x04"),
        _ => false,
    }
}

/// Replaces a picture or Office file the panel edited, refused like a text
/// save when the file changed since `expected`, and refused for any other
/// format or for bytes that are not that format.
pub(super) fn write_bytes(path: &Path, bytes: &[u8], expected: &str) -> Result<Value> {
    let _save = SAVES
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner());
    if bytes.len() as u64 > READ_LIMIT {
        return Err(Error::new(
            4202,
            format!("file exceeds {} MiB", READ_LIMIT / 1024 / 1024),
        ));
    }
    if !editable_bytes(path, bytes) {
        return Err(Error::new(
            4202,
            "only PNG, JPEG and WebP pictures and Word, Excel and PowerPoint files are saved here",
        ));
    }
    let meta = fs::metadata(path)?;
    // Larger than the panel can open, so not the version it edited.
    if meta.len() > READ_LIMIT || version_of(&fs::read(path)?) != expected {
        return Err(Error::new(4209, "the file changed since it was opened"));
    }
    replace(path, bytes, &meta)?;
    let meta = fs::metadata(path)?;
    Ok(json!({
        "path": path,
        "size": meta.len(),
        "modified": modified_ms(&meta),
        "version": version_of(bytes),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn roots(dir: &Path) -> Vec<PathBuf> {
        let work = dir.join("work");
        let attachments = dir.join("attachments");
        fs::create_dir_all(&work).unwrap();
        fs::create_dir_all(&attachments).unwrap();
        vec![work, attachments]
    }

    #[test]
    fn opens_files_only_inside_the_bots_folders() {
        let dir = tempfile::tempdir().unwrap();
        let roots = roots(dir.path());
        fs::write(roots[0].join("plan.md"), "# Plan").unwrap();
        fs::write(roots[1].join("abc-pins.csv"), "pin,use").unwrap();
        fs::write(dir.path().join("secret.txt"), "no").unwrap();

        assert!(
            resolve_in(&roots, "plan.md", None)
                .unwrap()
                .ends_with("work/plan.md")
        );
        let attached = roots[1].join("abc-pins.csv");
        assert!(resolve_in(&roots, attached.to_str().unwrap(), None).is_ok());
        assert_eq!(
            resolve_in(&roots, "../secret.txt", None).unwrap_err().code,
            4302
        );
        let outside = dir.path().join("secret.txt");
        assert_eq!(
            resolve_in(&roots, outside.to_str().unwrap(), None)
                .unwrap_err()
                .code,
            4302
        );
        assert_eq!(
            resolve_in(&roots, "missing.md", None).unwrap_err().code,
            4204
        );
        assert_eq!(resolve_in(&roots, ".", None).unwrap_err().code, 4202);
    }

    #[test]
    fn a_home_path_opens_as_the_bot_wrote_it() {
        let dir = tempfile::tempdir().unwrap();
        let roots = roots(dir.path());
        fs::write(roots[0].join("plan.md"), "# Plan").unwrap();
        fs::write(dir.path().join("secret.txt"), "no").unwrap();
        let home = Some(dir.path());

        for value in [
            "~/work/plan.md",
            "$HOME/work/plan.md",
            "${HOME}/work/plan.md",
        ] {
            assert!(
                resolve_in(&roots, value, home)
                    .unwrap()
                    .ends_with("work/plan.md"),
                "{value}"
            );
        }
        assert_eq!(
            resolve_in(&roots, "~/secret.txt", home).unwrap_err().code,
            4302
        );
        // Only the whole word: "$HOMEWORK" is a name in the working folder.
        assert_eq!(
            resolve_in(&roots, "$HOMEWORK/plan.md", home)
                .unwrap_err()
                .code,
            4204
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_link_out_of_the_folders_is_refused() {
        let dir = tempfile::tempdir().unwrap();
        let roots = roots(dir.path());
        fs::write(dir.path().join("secret.txt"), "no").unwrap();
        std::os::unix::fs::symlink(dir.path().join("secret.txt"), roots[0].join("link.txt"))
            .unwrap();

        assert_eq!(resolve_in(&roots, "link.txt", None).unwrap_err().code, 4302);
    }

    #[test]
    fn text_comes_back_as_text_and_the_rest_as_a_data_url() {
        let dir = tempfile::tempdir().unwrap();
        fs::write(dir.path().join("plan.md"), "# Plan\n").unwrap();
        fs::write(dir.path().join("doc.pdf"), b"%PDF-1.4\0binary").unwrap();

        let text = read_payload(&dir.path().join("plan.md")).unwrap();
        assert_eq!(text["text"], "# Plan\n");
        assert_eq!(text["mime"], "text/markdown");
        assert!(text["modified"].as_u64().unwrap() > 0);

        let pdf = read_payload(&dir.path().join("doc.pdf")).unwrap();
        assert!(pdf["text"].is_null());
        assert!(
            pdf["data_url"]
                .as_str()
                .unwrap()
                .starts_with("data:application/pdf;base64,")
        );
    }

    #[test]
    fn a_save_replaces_the_text_and_refuses_after_the_bot_changed_it() {
        let dir = tempfile::tempdir().unwrap();
        // Saves take the resolved path `resolve_in` returns, never one through a link.
        let path = fs::canonicalize(dir.path()).unwrap().join("plan.md");
        fs::write(&path, "first").unwrap();
        let opened = read_payload(&path).unwrap()["version"]
            .as_str()
            .unwrap()
            .to_owned();

        let saved = write_text(&path, "second", Some(&opened)).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), "second");
        assert_eq!(saved["size"], 6);
        let stale = saved["version"].as_str().unwrap().to_owned();
        assert_eq!(read_payload(&path).unwrap()["version"], stale.as_str());

        // The bot replaces the file within the same modification time the editor
        // read: the version still differs, so the stale editor may not overwrite it.
        let time = fs::metadata(&path).unwrap().modified().unwrap();
        fs::write(&path, "the bot's version").unwrap();
        fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(time)
            .unwrap();
        assert_eq!(
            write_text(&path, "third", Some(&stale)).unwrap_err().code,
            4209
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "the bot's version");
        assert!(write_text(&path, "third", None).is_ok());
    }

    #[test]
    fn two_saves_from_the_same_version_cannot_both_land() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("plan.md");
        fs::write(&path, "first").unwrap();
        let opened = read_payload(&path).unwrap()["version"]
            .as_str()
            .unwrap()
            .to_owned();

        let start = std::sync::Arc::new(std::sync::Barrier::new(2));
        let saves = ["from the app", "from the phone"].map(|text| {
            let (path, start, opened) = (path.clone(), start.clone(), opened.clone());
            std::thread::spawn(move || {
                start.wait();
                write_text(&path, text, Some(&opened)).map_err(|error| error.code)
            })
        });
        let mut results = saves.map(|save| save.join().unwrap()).to_vec();
        results.sort_by_key(|result| result.is_err());

        assert!(results[0].is_ok());
        assert_eq!(results[1], Err(4209));
    }

    #[test]
    fn an_ascii_pdf_is_still_a_pdf() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("board.pdf");
        fs::write(
            &path,
            "%PDF-1.4\n1 0 obj << /Type /Catalog >> endobj\n%%EOF\n",
        )
        .unwrap();

        let read = read_payload(&path).unwrap();
        assert!(read["text"].is_null());
        assert!(
            read["data_url"]
                .as_str()
                .unwrap()
                .starts_with("data:application/pdf;base64,")
        );
        assert_eq!(write_text(&path, "oops", None).unwrap_err().code, 4202);
        assert!(fs::read_to_string(&path).unwrap().starts_with("%PDF-1.4"));
    }

    #[test]
    fn video_and_audio_open_as_media_even_when_their_bytes_decode() {
        let dir = tempfile::tempdir().unwrap();
        let dir = fs::canonicalize(dir.path()).unwrap();
        for (name, mime) in [("clip.mp4", "video/mp4"), ("voice.mp3", "audio/mpeg")] {
            let path = dir.join(name);
            fs::write(&path, "ID3 plain bytes").unwrap();
            let read = read_payload(&path).unwrap();
            assert_eq!(read["mime"], mime);
            assert!(read["text"].is_null());
            assert!(
                read["data_url"]
                    .as_str()
                    .unwrap()
                    .starts_with(&format!("data:{mime};base64,"))
            );
            assert_eq!(write_text(&path, "oops", None).unwrap_err().code, 4202);
        }
    }

    #[test]
    fn a_picture_or_office_file_saves_whole_and_only_as_its_own_format() {
        let dir = tempfile::tempdir().unwrap();
        let dir = fs::canonicalize(dir.path()).unwrap();
        let version = |path: &Path| version_of(&fs::read(path).unwrap());
        let png = dir.join("shot.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\nfirst").unwrap();
        let opened = read_payload(&png).unwrap()["version"]
            .as_str()
            .unwrap()
            .to_owned();

        let url = format!(
            "data:image/png;base64,{}",
            base64::engine::general_purpose::STANDARD.encode(b"\x89PNG\r\n\x1a\ndrawn on")
        );
        let saved = write_bytes(&png, &decode_data_url(&url).unwrap(), &opened).unwrap();
        assert_eq!(fs::read(&png).unwrap(), b"\x89PNG\r\n\x1a\ndrawn on");
        assert_eq!(read_payload(&png).unwrap()["version"], saved["version"]);
        // Saved from the version opened first: the bot's change is not overwritten.
        assert_eq!(
            write_bytes(&png, b"\x89PNG\r\n\x1a\nagain", &opened)
                .unwrap_err()
                .code,
            4209
        );
        // Bytes that are not a PNG never replace one.
        assert_eq!(
            write_bytes(&png, b"GIF89a", &version(&png))
                .unwrap_err()
                .code,
            4202
        );

        let docx = dir.join("report.docx");
        fs::write(&docx, b"PK\x03\x04old").unwrap();
        assert!(write_bytes(&docx, b"PK\x03\x04new", &version(&docx)).is_ok());
        assert_eq!(
            write_bytes(&docx, b"not a zip", &version(&docx))
                .unwrap_err()
                .code,
            4202
        );

        // A format the panel does not edit is refused, whatever the bytes.
        let pdf = dir.join("doc.pdf");
        fs::write(&pdf, b"%PDF-1.4").unwrap();
        assert_eq!(
            write_bytes(&pdf, b"%PDF-1.5", &version(&pdf))
                .unwrap_err()
                .code,
            4202
        );
        assert_eq!(fs::read(&pdf).unwrap(), b"%PDF-1.4");

        // A file grown past what the panel opens is not the one it edited.
        fs::File::options()
            .write(true)
            .open(&docx)
            .unwrap()
            .set_len(READ_LIMIT + 1)
            .unwrap();
        assert_eq!(
            write_bytes(&docx, b"PK\x03\x04new", &opened)
                .unwrap_err()
                .code,
            4209
        );

        assert_eq!(decode_data_url("not a url").unwrap_err().code, 4200);
        assert_eq!(
            decode_data_url("data:image/png;base64,***")
                .unwrap_err()
                .code,
            4200
        );
    }

    #[test]
    fn binary_files_are_not_edited_as_text() {
        let dir = tempfile::tempdir().unwrap();
        let path = fs::canonicalize(dir.path()).unwrap().join("doc.pdf");
        fs::write(&path, b"%PDF\0").unwrap();
        assert_eq!(write_text(&path, "text", None).unwrap_err().code, 4202);
        assert_eq!(fs::read(&path).unwrap(), b"%PDF\0");
    }
}
