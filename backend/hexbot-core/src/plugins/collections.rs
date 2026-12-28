//! Discover lists the local index offline. Only an explicit install downloads
//! a pinned archive. Never follow a repository link or run its installer.
use super::Package;
use crate::{Error, Result, common, http, skills};
use serde::Serialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{collections::BTreeSet, fs, io::Read, path::Path, sync::OnceLock};

#[derive(serde::Deserialize, Serialize)]
pub(super) struct Collection {
    id: String,
    title: String,
    author: String,
    description: String,
    repo: String,
    revision: String,
    prefix: String,
    /// Where the skills are, under `prefix`.
    #[serde(default = "skills_folder")]
    folders: Vec<String>,
    #[serde(skip_serializing)]
    sha256: String,
    skills: Vec<String>,
}

fn skills_folder() -> Vec<String> {
    vec!["skills".into()]
}

// Only self-contained skill directories. Agent Scripts also links to
// other checkouts, and its xurl skill already comes with Hexbot. gstack's
// main skills need its own setup, Bun and Claude Code, so only the ones it
// writes for other agents are here.
fn catalog() -> &'static [Collection] {
    static INDEX: OnceLock<Vec<Collection>> = OnceLock::new();
    INDEX.get_or_init(|| {
        serde_json::from_str(include_str!("collections.json")).expect("collection index")
    })
}

/// Report only name conflicts in the public index, never the bot or its other skills.
pub(super) fn listed(home: &Path) -> Result<Vec<Value>> {
    let _guard = skills::read_lock()?;
    let private = skills::private_names_unlocked(home)?;
    Ok(catalog()
        .iter()
        .map(|collection| {
            let mut row = json!(collection);
            row["unavailable"] = json!(
                collection
                    .skills
                    .iter()
                    .filter(|name| private.contains(*name))
                    .collect::<Vec<_>>()
            );
            row
        })
        .collect())
}

fn download_error(_: reqwest::Error) -> Error {
    Error::new(
        5200,
        "Could not download the collection from GitHub. Try again.",
    )
}

pub(crate) async fn install(home: &Path, caller: &str, p: &Value) -> Result<Value> {
    common::user(home, caller)?;
    let name = common::required(p, "name")?.trim().to_owned();
    skills::valid_skill_name(&name)?;
    let source = catalog()
        .iter()
        .find(|c| p["collection"] == c.id)
        .ok_or_else(|| Error::new(4202, "Unknown skill collection."))?;
    let selected: BTreeSet<String> = serde_json::from_value(p["selected"].clone())
        .map_err(|_| Error::new(4202, "Choose skills from this collection."))?;
    if selected.is_empty() || selected.iter().any(|s| !source.skills.contains(s)) {
        return Err(Error::new(4202, "Choose skills from this collection."));
    }
    let url = format!(
        "https://codeload.github.com/{}/tar.gz/{}",
        source.repo, source.revision
    );
    // gstack's archive is 28 MiB: leave time for a slow connection.
    let response = http::client(180, 0)
        .map_err(download_error)?
        .get(url)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(download_error)?;
    let bytes = http::bytes(
        response,
        32 << 20,
        download_error,
        Error::new(4202, "The collection download is too large."),
    )
    .await?;
    let (home, caller) = (home.to_owned(), caller.to_owned());
    tokio::task::spawn_blocking(move || {
        let package = source.package(&bytes, name, &selected)?;
        super::install(&home, &caller, &package, None, Some(&[]))?;
        Ok(json!({"plugin": super::find(&home, &caller, "package", &package.name)?}))
    })
    .await
    .map_err(|e| Error::new(5200, e.to_string()))?
}

impl Collection {
    fn package(&self, bytes: &[u8], name: String, selected: &BTreeSet<String>) -> Result<Package> {
        if format!("{:x}", Sha256::digest(bytes)) != self.sha256 {
            return Err(Error::new(
                4202,
                "The downloaded collection failed verification. Nothing was installed.",
            ));
        }
        let root = format!(
            "{}-{}/{}",
            self.repo.split_once('/').unwrap().1,
            self.revision,
            self.prefix
        );
        let files = tempfile::tempdir()?;
        let mut tar = tar::Archive::new(flate2::read::GzDecoder::new(bytes).take(128 << 20));
        for entry in tar.entries()? {
            let mut entry = entry?;
            if !entry.header().entry_type().is_file() {
                continue;
            }
            let path = entry.path()?;
            let Ok(relative) = path.strip_prefix(&root) else {
                continue;
            };
            // Whatever folder a skill is in, the package keeps it in `skills`.
            let kept = if relative == Path::new("LICENSE") {
                relative.to_path_buf()
            } else if let Some(skill) = self
                .folders
                .iter()
                .find_map(|folder| relative.strip_prefix(folder).ok())
                .filter(|p| {
                    p.iter()
                        .next()
                        .and_then(|s| s.to_str())
                        .is_some_and(|s| selected.contains(s))
                })
            {
                Path::new("skills").join(skill)
            } else {
                continue;
            };
            let dest = files
                .path()
                .join(skills::relative(kept.to_str().unwrap_or(""))?);
            fs::create_dir_all(dest.parent().unwrap())?;
            let mut file = fs::File::create_new(dest)?;
            std::io::copy(&mut entry, &mut file)?;
            #[cfg(unix)]
            if entry.header().mode()? & 0o111 != 0 {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(fs::Permissions::from_mode(0o755))?;
            }
        }
        let mut skills = vec![];
        for skill in selected {
            skills::valid_skill_name(skill)?;
            let path = files.path().join("skills").join(skill).join("SKILL.md");
            let content = common::read_regular_text(&path, 2 << 20)?;
            skills::valid_skill_content(&content)?;
            skills.push((skill.clone(), content));
        }
        if !files.path().join("LICENSE").is_file() {
            return Err(Error::new(4202, "The collection is missing its license."));
        }
        Ok(Package {
            name,
            description: format!("{} by {}", self.title, self.author),
            server: None,
            skills,
            collection: Some(self.id.clone()),
            files: Some(files),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plugins;

    #[tokio::test]
    async fn unknown_collection_or_out_of_scope_skill_never_starts_a_download() {
        let home = plugins::tests::setup();
        for (id, selected) in [
            ("https://example.com", json!(["file-pr"])),
            ("tstack", json!([])),
            ("tstack", json!(["../other"])),
            ("tstack", json!(["architect"])),
        ] {
            let params = json!({"name": "test", "collection": id, "selected": selected});
            assert_eq!(
                install(home.path(), "alice", &params)
                    .await
                    .unwrap_err()
                    .code,
                4202
            );
        }
        assert!(plugins::package_names(home.path()).unwrap().is_empty());
    }

    #[test]
    fn verifies_the_archive_and_installs_only_selected_skills_and_their_files() {
        let home = plugins::tests::setup();
        let home = home.path();
        let mut archive = tar::Builder::new(Vec::new());
        for (path, data) in [
            ("LICENSE", "License"),
            (
                "skills/pick/SKILL.md",
                "---\ndescription: Pick\n---\nPick one.",
            ),
            ("skills/pick/scripts/helper", "helper"),
            (
                "skills/skip/SKILL.md",
                "---\ndescription: Skip\n---\nSkip this.",
            ),
            (
                "other/agent/far/SKILL.md",
                "---\ndescription: Far\n---\nFrom another folder.",
            ),
            ("other/far/SKILL.md", "not a skills folder"),
            ("setup.sh", "unrelated"),
        ] {
            let mut header = tar::Header::new_gnu();
            header.set_size(data.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            archive
                .append_data(
                    &mut header,
                    format!("plugins-123/stack/{path}"),
                    data.as_bytes(),
                )
                .unwrap();
        }
        let mut bytes = Vec::new();
        let mut zip = flate2::read::GzEncoder::new(
            std::io::Cursor::new(archive.into_inner().unwrap()),
            flate2::Compression::fast(),
        );
        zip.read_to_end(&mut bytes).unwrap();
        let source = Collection {
            id: "stack".into(),
            title: "Stack".into(),
            author: "Tester".into(),
            description: String::new(),
            repo: "example/plugins".into(),
            revision: "123".into(),
            prefix: "stack/".into(),
            folders: vec!["skills".into(), "other/agent".into()],
            sha256: format!("{:x}", Sha256::digest(&bytes)),
            skills: vec!["pick".into(), "skip".into(), "far".into()],
        };
        let selected = BTreeSet::from(["pick".to_string(), "far".to_string()]);
        assert!(
            source
                .package(&bytes[1..], "demo".into(), &selected)
                .is_err()
        );
        let package = source.package(&bytes, "demo".into(), &selected).unwrap();
        plugins::install(home, "alice", &package, None, Some(&[])).unwrap();
        let root = plugins::packages_root(home).join("demo");
        assert_eq!(
            plugins::find(home, "alice", "package", "demo").unwrap()["collection"],
            "stack"
        );
        assert!(root.join("LICENSE").is_file());
        assert!(root.join("skills/pick/scripts/helper").is_file());
        assert!(root.join("skills/far/SKILL.md").is_file());
        assert!(!root.join("skills/skip").exists());
        assert!(!root.join("other").exists());
        assert!(!root.join("setup.sh").exists());
        assert!(!skills::find(home, Some("owl"), "pick").unwrap().enabled);
        assert!(!skills::find(home, Some("fox"), "pick").unwrap().enabled);
        plugins::set_for_bot(home, "alice", "package", "demo", "owl", true).unwrap();
        assert!(skills::find(home, Some("owl"), "pick").unwrap().enabled);
        assert!(!skills::find(home, Some("cat"), "pick").unwrap().enabled);
        plugins::remove(home, "demo").unwrap();
        assert!(!root.exists());
    }
}
