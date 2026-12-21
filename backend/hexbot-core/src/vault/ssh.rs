//! Password SSH is a single OpenSSH invocation owned by the daemon. A login
//! never becomes a bash lease, a command argument or an environment variable.
use super::*;
use std::os::unix::fs::PermissionsExt;
use tokio::io::AsyncReadExt;

pub(crate) struct Target {
    pub title: String,
    pub username: String,
    pub host: String,
    pub port: u16,
    revision: String,
}

// Use the saved address verbatim for host matching, including www. A web
// port belongs to the web service. Only an SSH address can set the SSH port.
pub(crate) fn address(raw: &str) -> Result<(String, u16)> {
    let invalid = || {
        Error::new(
            4202,
            "Save the server's address without a username on this Login before using SSH.",
        )
    };
    let raw = raw.trim();
    if let Ok(ip) = raw.parse::<std::net::IpAddr>() {
        return Ok((ip.to_string(), 22));
    }
    let url = if raw.contains("://") {
        url::Url::parse(raw)
    } else {
        url::Url::parse(&format!("ssh://{raw}"))
    }
    .map_err(|_| invalid())?;
    let port = match url.scheme() {
        "http" | "https" => 22,
        "ssh" => url.port().unwrap_or(22),
        _ => return Err(invalid()),
    };
    let host = match url.host().ok_or_else(invalid)? {
        url::Host::Ipv6(ip) => ip.to_string(),
        url::Host::Ipv4(ip) => ip.to_string(),
        url::Host::Domain(name)
            if !name.starts_with('-')
                && name
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b".-_".contains(&c)) =>
        {
            name.to_ascii_lowercase()
        }
        _ => return Err(invalid()),
    };
    if port == 0 || !url.username().is_empty() || url.password().is_some() {
        return Err(invalid());
    }
    Ok((host, port))
}

/// Read only metadata for the card. Use the same revision as fill_values,
/// which checks the grant again when it retrieves the password.
pub(crate) fn target(home: &Path, owner: &str, id: &str, bot: &str) -> Result<Target> {
    let _lock = lock(home, owner)?;
    let (item, revision) = if let Some(remote) = Remote::open(home, owner)? {
        let item = remote.get(id, false)?["item"].take();
        if !item["version"].is_u64() {
            return Err(Error::new(
                4302,
                "1Password couldn't verify this Login's version.",
            ));
        }
        let revision = onepassword::revision(&item);
        (item, revision)
    } else {
        let vault = load(home, owner)?.ok_or_else(not_found)?;
        let id = active_id(&vault.db, id)?;
        let entry = vault.db.entry(id).ok_or_else(not_found)?;
        (row(&entry, id), fill_revision(&entry))
    };
    if !allowed(&item, bot) {
        return Err(Error::new(4302, "That item isn't shared with you."));
    }
    if item["type"] != "login" || item["has_password"] != true {
        return Err(Error::new(
            4202,
            "SSH password authentication needs a Login with a password.",
        ));
    }
    let (host, port) = address(item["url"].as_str().unwrap_or_default())?;
    let username = item["username"]
        .as_str()
        .filter(|s| {
            !s.is_empty()
                && !s.starts_with('-')
                && s.len() <= 255
                && s.bytes()
                    .all(|c| c.is_ascii_alphanumeric() || b"._-@".contains(&c))
        })
        .ok_or_else(|| Error::new(4202, "Save a valid SSH username on this Login."))?;
    Ok(Target {
        title: common::required(&item, "title")?.to_owned(),
        username: username.to_owned(),
        host,
        port,
        revision,
    })
}

pub(crate) fn password(
    home: &Path,
    owner: &str,
    id: &str,
    bot: &str,
    approved: &Target,
) -> Result<Zeroizing<String>> {
    let current = fill_values(home, owner, id, Some(bot), &["password"])?;
    let password = Zeroizing::new(current.values.into_iter().next().ok_or_else(not_found)?);
    if current.revision != approved.revision {
        return Err(Error::new(
            4302,
            "The Login changed after approval. Request SSH again.",
        ));
    }
    // OpenSSH's askpass buffer holds 1023 bytes and a terminating NUL.
    if password.len() > 1023 || password.contains(['\r', '\n', '\0']) {
        return Err(Error::new(
            4202,
            "OpenSSH needs a single-line password of up to 1023 bytes.",
        ));
    }
    Ok(password)
}

// OpenSSH invokes askpass with the password prompt as argv[1]. The helper
// inherits a one-use pipe. -n gives the remote session /dev/null even if
// the server accepts the connection without asking for a password.
const ASKPASS: &str = r#"#!/bin/sh
[ -z "$SSH_ASKPASS_PROMPT" ] || exit 1
case "$1" in
    *"'s password: ") exec /bin/cat ;;
    *) exit 1 ;;
esac
"#;

fn password_pipe(password: &str) -> Result<Stdio> {
    let (reader, mut writer) = std::io::pipe()?;
    writer.write_all(password.as_bytes())?;
    Ok(reader.into())
}

pub(crate) fn prepare(
    home: &Path,
    owner: &str,
    target: &Target,
    command: &str,
    password: &str,
) -> Result<(tokio::process::Command, tempfile::TempPath)> {
    // Keep the fixed helper in the same protected directory as the vault.
    // The file contains no password. Close it before OpenSSH executes it.
    let mut file = tempfile::NamedTempFile::new_in(dir(home, owner)?)?;
    file.write_all(ASKPASS.as_bytes())?;
    file.as_file()
        .set_permissions(std::fs::Permissions::from_mode(0o700))?;
    let helper = file.into_temp_path();
    let mut ssh = tokio::process::Command::new("/usr/bin/ssh");
    ssh.env_clear()
        .env("SSH_ASKPASS", &helper)
        .env("SSH_ASKPASS_REQUIRE", "force")
        .args([
            "-nT",
            "-F",
            "/dev/null",
            "-oStrictHostKeyChecking=yes",
            "-oUpdateHostKeys=no",
            "-oPreferredAuthentications=password",
            "-oNumberOfPasswordPrompts=1",
            "-oConnectTimeout=10",
            "-l",
            &target.username,
            "-p",
            &target.port.to_string(),
            "--",
            &target.host,
            command,
        ])
        .stdin(password_pipe(password)?)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    Ok((ssh, helper))
}

async fn output(reader: impl tokio::io::AsyncRead + Unpin, password: &str) -> Result<String> {
    const LIMIT: u64 = 64 * 1024;
    let mut bytes = Vec::new();
    reader.take(LIMIT + 1).read_to_end(&mut bytes).await?;
    if bytes.len() as u64 > LIMIT {
        return Err(Error::new(
            5240,
            "SSH output exceeded 64 KiB. The command may have run. Check its effects before trying again with less output.",
        ));
    }
    Ok(String::from_utf8_lossy(&bytes).replace(password, "[hidden]"))
}

pub(crate) async fn run(mut child: tokio::process::Child, password: &str) -> Result<Value> {
    let stdout = child.stdout.take().unwrap();
    let stderr = child.stderr.take().unwrap();
    let (stdout, stderr, status) =
        tokio::try_join!(output(stdout, password), output(stderr, password), async {
            Ok::<_, Error>(child.wait().await?)
        },)?;
    if status.code() == Some(255) && stderr.contains("Host key verification failed") {
        return Err(Error::new(
            4302,
            "OpenSSH couldn't verify this server. Ask the user to verify its host key on the daemon's computer before trying again. Never disable host key checking.",
        ));
    }
    Ok(json!({"exit_code":status.code(), "stdout":stdout, "stderr":stderr}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ssh_uses_the_exact_saved_host_and_only_an_ssh_port() {
        for (raw, expected, port) in [
            (
                "https://www.Example.test:8443/login",
                "www.example.test",
                22,
            ),
            ("ssh://lab-server:2222", "lab-server", 2222),
            ("lab-server", "lab-server", 22),
            ("192.0.2.1:2022", "192.0.2.1", 2022),
            ("ssh://[2001:db8::1]:2222", "2001:db8::1", 2222),
        ] {
            assert_eq!(address(raw).unwrap(), (expected.into(), port));
        }
        for raw in [
            "",
            "-oProxyCommand=foo",
            "ssh://-foo",
            "ssh://user:x@other",
            "ssh://host:0",
            "file:///etc/passwd",
        ] {
            assert!(address(raw).is_err(), "{raw}");
        }
    }

    #[tokio::test]
    async fn ssh_password_goes_only_to_the_password_prompt_and_is_removed_from_output() {
        let home = super::super::tests::home();
        let h = home.path();
        let password = "  $private'\\data  ";
        let item = save(
            h,
            "alice",
            &json!({"url":"https://box.test","username":"alex","password":password}),
        )
        .unwrap();
        let id = item["id"].as_str().unwrap();
        let saved = target(h, "alice", id, "owl").unwrap();
        let (ssh, helper) = prepare(h, "alice", &saved, "printf '%s' \"$USER\"", password).unwrap();
        let args = ssh.as_std().get_args().collect::<Vec<_>>();
        for value in args
            .iter()
            .copied()
            .chain(ssh.as_std().get_envs().filter_map(|(_, v)| v))
        {
            assert!(!value.to_string_lossy().contains(password));
        }
        assert!(args.ends_with(&[
            "--".as_ref(),
            "box.test".as_ref(),
            "printf '%s' \"$USER\"".as_ref()
        ]));
        for option in [
            "-nT",
            "-oStrictHostKeyChecking=yes",
            "-oNumberOfPasswordPrompts=1",
            "-oPreferredAuthentications=password",
        ] {
            assert!(args.contains(&option.as_ref()));
        }
        for (prompt, sign_in) in [
            ("alex@box.test's password: ", true),
            ("Enter alex@box.test's old password: ", false),
            ("Continue connecting (yes/no)?", false),
        ] {
            let child = tokio::process::Command::new(&helper)
                .arg(prompt)
                .env_clear()
                .stdin(password_pipe(password).unwrap())
                .stdout(Stdio::piped())
                .stderr(Stdio::piped())
                .spawn()
                .unwrap();
            let result = run(child, password).await.unwrap();
            if sign_in {
                assert_eq!(result["exit_code"], 0);
                assert_eq!(result["stdout"], "[hidden]");
            } else {
                assert_ne!(result["exit_code"], 0);
                assert_eq!(result["stdout"], "");
            }
        }
        let path = helper.to_path_buf();
        drop(helper);
        assert!(!path.exists());
    }
}
