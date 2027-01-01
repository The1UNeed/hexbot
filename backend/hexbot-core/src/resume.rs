//! Work the daemon cut off when it stopped, as it does to update, carries on
//! at its next start: a bot's reply in its chat (`Runtime::resume_chats`), a
//! scheduled job, a dream or a heartbeat (`Dreaming::start`). Rooms recover
//! on their own (`Rooms::reconcile`).
//!
//! Only a daemon that stops in order writes anything here, so work that was
//! running when the daemon crashed never starts again by itself and cannot
//! crash it again.

use std::path::Path;

use rusqlite::{Connection, params};

use crate::{Result, common, runtime_store};

/// A bot's chat; `target` is its stored session.
pub const CHAT: &str = "chat";
/// A chat stopped while summarising. `extra` holds the ordered input IDs.
/// Keep these separate from legacy CHAT records, whose user text can itself be JSON.
pub(crate) const CHAT_QUEUE: &str = "chat_queue";
/// A scheduled job; `target` is its id, `extra` what was asked for that run.
pub const JOB: &str = "job";
/// A dream; `target` is its room, or empty for the bot's own memory.
pub const DREAM: &str = "dream";
/// A heartbeat; `target` is its kind, `scheduled` or `manual`, `extra` the
/// cut-off run's id.
pub const HEARTBEAT: &str = "heartbeat";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Resume {
    pub owner: String,
    pub bot: String,
    pub target: String,
    pub extra: Option<String>,
}

/// Writes down one piece of work cut off by the daemon stopping.
pub fn record(
    home: &Path,
    kind: &str,
    owner: &str,
    bot: &str,
    target: &str,
    extra: Option<&str>,
) -> Result<()> {
    runtime_store::open(home)?.execute(
        "INSERT OR REPLACE INTO native_resumes(kind,owner,bot,target,extra,created_at) VALUES (?,?,?,?,?,?)",
        params![kind, owner, bot, target, extra, common::now()],
    )?;
    Ok(())
}

/// Takes the work of `kind` waiting to carry on, oldest first. Each is given
/// out once: if carrying it on fails, it stays as it stopped.
pub fn take(home: &Path, kind: &str) -> Result<Vec<Resume>> {
    let mut conn = runtime_store::open(home)?;
    let tx = conn.transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
    let taken = pending(&tx, kind)?;
    tx.execute("DELETE FROM native_resumes WHERE kind=?", [kind])?;
    tx.commit()?;
    Ok(taken)
}

/// A second shutdown can interrupt Pi startup. Leave the queue on disk
/// until the live chat owns the inputs under its event gate.
pub(crate) fn chat_queues(home: &Path) -> Result<Vec<Resume>> {
    pending(&runtime_store::open(home)?, CHAT_QUEUE)
}

pub(crate) fn remove_queue(conn: &Connection, chat: &Resume) -> Result<bool> {
    Ok(conn.execute(
        "DELETE FROM native_resumes WHERE kind=? AND owner=? AND bot=? AND target=? AND extra=?",
        params![CHAT_QUEUE, chat.owner, chat.bot, chat.target, chat.extra],
    )? == 1)
}

fn pending(conn: &Connection, kind: &str) -> Result<Vec<Resume>> {
    let taken = conn
        .prepare(
            "SELECT owner,bot,target,extra FROM native_resumes WHERE kind=? ORDER BY created_at,bot,target",
        )?
        .query_map([kind], |r| {
            Ok(Resume {
                owner: r.get(0)?,
                bot: r.get(1)?,
                target: r.get(2)?,
                extra: r.get(3)?,
            })
        })?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(taken)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn work_is_taken_once_by_kind_and_a_second_stop_replaces_the_first() {
        let home = tempfile::tempdir().unwrap();
        record(home.path(), JOB, "local", "owl", "j1", Some("only today")).unwrap();
        record(home.path(), CHAT, "local", "owl", "chat-1", None).unwrap();
        record(home.path(), JOB, "local", "owl", "j1", None).unwrap();
        assert_eq!(
            take(home.path(), JOB).unwrap(),
            vec![Resume {
                owner: "local".into(),
                bot: "owl".into(),
                target: "j1".into(),
                extra: None,
            }]
        );
        assert!(take(home.path(), JOB).unwrap().is_empty());
        assert_eq!(take(home.path(), CHAT).unwrap().len(), 1);
        assert!(take(home.path(), CHAT).unwrap().is_empty());
    }
}
