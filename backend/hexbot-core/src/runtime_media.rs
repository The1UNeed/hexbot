//! Chat previews belong to the apps. Never put them in Pi's journal or prompt.
use super::*;
use image::{ImageDecoder, ImageFormat, ImageReader};
use std::io::{BufRead, BufReader, Cursor, Read, Seek};
use std::process::Stdio;

/// The size as displayed, including the orientation of a phone photo.
pub(super) fn dimensions(input: impl BufRead + Seek) -> Option<Value> {
    let reader = ImageReader::new(input).with_guessed_format().ok()?;
    // The JPEG decoder buffers its entire input. Give it only the header.
    let mut decoder: Box<dyn ImageDecoder + '_> = match reader.format()? {
        ImageFormat::Jpeg => {
            let mut header = Vec::new();
            reader
                .into_inner()
                .take(512 * 1024)
                .read_to_end(&mut header)
                .ok()?;
            Box::new(image::codecs::jpeg::JpegDecoder::new(Cursor::new(header)).ok()?)
        }
        ImageFormat::Png | ImageFormat::Gif | ImageFormat::WebP => {
            Box::new(reader.into_decoder().ok()?)
        }
        _ => return None,
    };
    let (mut width, mut height) = decoder.dimensions();
    if decoder
        .orientation()
        .is_ok_and(|orientation| orientation.to_exif() >= 5)
    {
        std::mem::swap(&mut width, &mut height);
    }
    (width > 0 && height > 0).then(|| json!({ "width": width, "height": height }))
}

fn picture_size(roots: &[PathBuf], name: &str) -> Option<Value> {
    let path = panel_files::resolve_in(roots, name, crate::osutil::user_home().as_deref()).ok()?;
    let media = open_media(&path).ok()?;
    if !media.mime.starts_with("image/") {
        return None;
    }
    static SIZES: Mutex<VecDeque<(String, Value)>> = Mutex::new(VecDeque::new());
    if let Some((_, size)) = SIZES
        .lock()
        .unwrap()
        .iter()
        .find(|(key, _)| key == &media.version)
    {
        return Some(size.clone());
    }
    let size = dimensions(BufReader::new(media.file))?;
    let mut sizes = SIZES.lock().unwrap();
    sizes.truncate(511);
    sizes.push_front((media.version, size.clone()));
    Some(size)
}

fn shared(args: &Value, add: &mut impl FnMut(&str)) {
    if let Some(path) = args["path"].as_str() {
        add(path);
    }
    for path in args["paths"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .take(20)
    {
        add(path);
    }
}

/// Every `MEDIA:<path>` in a tool's result, as JSON or its text.
pub(crate) fn generated(value: &Value, add: &mut impl FnMut(&str)) {
    match value {
        Value::String(text) => {
            if let Some(path) = text.strip_prefix("MEDIA:") {
                add(path.trim());
            } else if text.trim_start().starts_with(['{', '['])
                && let Ok(parsed) = serde_json::from_str(text)
            {
                generated(&parsed, add);
            }
        }
        Value::Array(items) => items.iter().for_each(|v| generated(v, add)),
        Value::Object(items) => items.values().for_each(|v| generated(v, add)),
        _ => {}
    }
}

/// Enrich old and new rows after closing the history transaction. Resolve
/// folders once per page, and only when it actually shows pictures.
pub(crate) fn history_page(home: &Path, bot: &str, stored: &str, p: &Value) -> Result<Value> {
    let mut page = store::history_page(home, stored, p)?;
    if let Some(rows) = page["messages"].as_array_mut() {
        add_dimensions(home, bot, stored, rows);
    }
    Ok(page)
}

pub(super) fn add_dimensions(home: &Path, bot: &str, stored: &str, rows: &mut [Value]) {
    let roots = std::cell::LazyCell::new(|| panel_files::file_roots(home, bot, stored).ok());
    for row in rows {
        let mut sizes = serde_json::Map::new();
        let mut add = |name: &str| {
            if panel_files::mime_of(Path::new(name)).starts_with("image/")
                && !sizes.contains_key(name)
                && let Some(roots) = roots.as_ref()
                && let Some(size) = picture_size(roots, name)
            {
                sizes.insert(name.to_owned(), size);
            }
        };
        for path in row["image_paths"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
        {
            add(path);
        }
        if row["role"] == "user"
            && let Some((_, files)) = row["text"]
                .as_str()
                .and_then(|s| s.rsplit_once("\n\nAttached files:\n"))
        {
            for path in files.lines().filter(|p| p.contains("/attachments/")) {
                add(path);
            }
        }
        for call in row["tool_calls"].as_array().into_iter().flatten() {
            let function = &call["function"];
            if function["name"] == "hexbot_share_file"
                && let Some(args) = function["arguments"].as_str()
                && let Ok(args) = serde_json::from_str(args)
            {
                shared(&args, &mut add);
            }
        }
        for call in row["nested_calls"]["calls"]
            .as_array()
            .into_iter()
            .flatten()
        {
            if call["name"] == "hexbot_share_file" {
                shared(&call["arguments"], &mut add);
            }
        }
        if row["name"] == "hexbot_share_file" {
            shared(&row["args"], &mut add);
        } else if row["name"] == "image_generate" {
            generated(row.get("result_text").unwrap_or(&row["text"]), &mut add);
        }
        if !sizes.is_empty() {
            row["image_dimensions"] = Value::Object(sizes);
        }
    }
}

/// The decoder can read only the already checked, open file. A seekable fd
/// also handles MP4s with their index at the end of the file.
async fn first_frame(file: fs::File) -> std::io::Result<Option<String>> {
    static DECODERS: tokio::sync::Semaphore = tokio::sync::Semaphore::const_new(2);
    let _slot = DECODERS.acquire().await.unwrap();
    let ffmpeg = crate::native_tools::on_path("ffmpeg").ok_or(std::io::ErrorKind::NotFound)?;
    let mut command = tokio::process::Command::new(ffmpeg);
    command
        .env_clear()
        .kill_on_drop(true)
        .stdin(Stdio::from(file))
        .stderr(Stdio::null())
        .args([
            "-nostdin",
            "-v",
            "error",
            "-max_alloc",
            "134217728",
            "-max_pixels",
            "33554432",
            "-threads",
            "1",
            "-protocol_whitelist",
            "fd",
            "-format_whitelist",
            "mov,matroska,webm",
            "-i",
            "fd:",
            "-map",
            "0:v:0",
            "-frames:v",
            "1",
            "-vf",
            "scale=480:270:force_original_aspect_ratio=decrease",
            "-f",
            "image2pipe",
            "-vcodec",
            "mjpeg",
            "pipe:1",
        ]);
    let output = tokio::time::timeout(Duration::from_secs(5), command.output()).await??;
    if !output.status.success()
        || !output.stdout.starts_with(&[0xff, 0xd8])
        || output.stdout.len() > 192 * 1024
    {
        return Ok(None);
    }
    let bytes = base64::engine::general_purpose::STANDARD.encode(output.stdout);
    Ok(Some(format!("data:image/jpeg;base64,{bytes}")))
}

/// Authorize and check the version even on a hit. Clients asking at the
/// same time share one decode. A slow clip never blocks a cached one.
pub(super) async fn thumbnail(path: PathBuf) -> Result<Value> {
    type Poster = Arc<tokio::sync::OnceCell<Option<String>>>;
    static POSTERS: Mutex<VecDeque<(String, Poster)>> = Mutex::new(VecDeque::new());
    let media = open_media(&path)?;
    if !media.mime.starts_with("video/") {
        return Err(Error::new(4202, "not a video"));
    }
    let poster = {
        let mut cache = POSTERS.lock().unwrap();
        if let Some((_, found)) = cache.iter().find(|(key, _)| key == &media.version) {
            found.clone()
        } else {
            let entry = Poster::default();
            cache.truncate(63);
            cache.push_front((media.version, entry.clone()));
            entry
        }
    };
    // A missing executable, spawn failure or timeout can recover on the next request.
    let url = poster
        .get_or_try_init(|| first_frame(media.file))
        .await
        .ok();
    Ok(json!({"data_url":url}))
}

#[test]
fn a_phone_photo_uses_its_displayed_orientation() {
    use image::ImageEncoder;
    let mut jpeg = Vec::new();
    let mut encoder = image::codecs::jpeg::JpegEncoder::new(&mut jpeg);
    // Little-endian EXIF with a single orientation entry, 6 (rotate 90°).
    encoder
        .set_exif_metadata(vec![
            73, 73, 42, 0, 8, 0, 0, 0, 1, 0, 18, 1, 3, 0, 1, 0, 0, 0, 6, 0, 0, 0, 0, 0, 0, 0,
        ])
        .unwrap();
    encoder.encode_image(&image::RgbImage::new(16, 8)).unwrap();
    assert_eq!(
        dimensions(Cursor::new(jpeg)),
        Some(json!({"width":8,"height":16}))
    );
}
