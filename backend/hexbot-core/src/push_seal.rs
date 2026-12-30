//! What a closed phone shows about a message: the bot's name and its words,
//! sealed for that phone. Hex Connect, Expo and Apple relay the result and
//! cannot read it. The phone's notification extension opens it
//! (`apps/mobile/modules/hexbot-alerts/ios/BotAlert.swift`), which must change
//! together with this file.
use base64::{Engine, engine::general_purpose::STANDARD};
use ring::{
    aead::{Aad, CHACHA20_POLY1305, LessSafeKey, Nonce, UnboundKey},
    agreement::{EphemeralPrivateKey, UnparsedPublicKey, X25519, agree_ephemeral},
    hkdf::{HKDF_SHA256, Salt},
    rand::SystemRandom,
};
use serde_json::{Value, json};

use crate::markdown::{Block, Run, blocks, plain};

const INFO: &[u8] = b"hexbot-alert-1";
/// Every alert is padded to this, so its size says nothing about the message.
/// Apple takes 4096 bytes a push, base64 and Connect's own fields included.
const SIZE: usize = 1536;
/// A notification shows a few lines; the whole message is in the chat.
const TITLE: usize = 80;
const BODY: usize = 240;
/// Enough of a long reply to fill BODY once its Markdown is gone.
const READ: usize = 4000;

/// A phone's public key, as it sends it: 32 bytes in base64.
pub(crate) fn valid_key(key: &str) -> bool {
    STANDARD.decode(key).is_ok_and(|key| key.len() == 32)
}

/// A message as one plain line, short enough for a notification.
pub(crate) fn preview(markdown: &str) -> String {
    let read = markdown.chars().take(READ).collect::<String>();
    let cell = |runs: &Vec<Run>| plain(runs);
    let text = blocks(&read)
        .iter()
        .map(|block| match block {
            Block::Heading(_, runs) | Block::Paragraph(runs) | Block::Item { runs, .. } => {
                plain(runs)
            }
            Block::Code(code) => code.clone(),
            Block::Table(rows) => rows
                .iter()
                .flat_map(|row| row.iter().map(cell))
                .collect::<Vec<_>>()
                .join(" "),
            Block::Rule => String::new(),
        })
        .collect::<Vec<_>>()
        .join(" ");
    clip(&text, BODY)
}

fn clip(text: &str, max: usize) -> String {
    let line = text
        .split(|c: char| c.is_whitespace() || c.is_control())
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if line.chars().count() <= max {
        return line;
    }
    line.chars().take(max - 1).chain(['…']).collect()
}

/// What one notification says. `bot` is its handle, which finds the face the
/// phone keeps for it.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Alert {
    pub bot: String,
    pub title: String,
    pub body: String,
}

impl Alert {
    /// `text` is a preview already; empty, the alert says what happened.
    pub(crate) fn new(kind: &str, bot: &str, name: &str, room: Option<&str>, text: &str) -> Self {
        let (happened, fallback) = match kind {
            "stopped" => (" stopped", "The bot stopped."),
            "ask" => ("", "Waiting for you."),
            "done" => ("", "Finished."),
            _ => ("", "New message."),
        };
        let place = room.map(|room| format!(" in {room}")).unwrap_or_default();
        Self {
            bot: bot.into(),
            title: clip(&format!("{name}{happened}{place}"), TITLE),
            body: clip(if text.is_empty() { fallback } else { text }, BODY),
        }
    }

    /// Sealed for the phone that holds `key`'s private half: a new X25519 key,
    /// then the alert under ChaCha20-Poly1305. The key that encrypts comes
    /// from that new key, so it is used once and the nonce can be zero.
    pub(crate) fn seal(&self, key: &str) -> Option<String> {
        let phone = STANDARD.decode(key).ok().filter(|key| key.len() == 32)?;
        let alert: Value = json!({"bot":self.bot,"title":self.title,"body":self.body});
        let mut data = alert.to_string().into_bytes();
        if data.len() > SIZE {
            return None;
        }
        // JSON may end in spaces.
        data.resize(SIZE, b' ');
        let mine = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new()).ok()?;
        let public = mine.compute_public_key().ok()?;
        let salt = [public.as_ref(), &phone].concat();
        let secret = agree_ephemeral(mine, &UnparsedPublicKey::new(&X25519, &phone), |shared| {
            derive(&salt, shared)
        })
        .ok()??;
        secret
            .seal_in_place_append_tag(
                Nonce::assume_unique_for_key([0; 12]),
                Aad::empty(),
                &mut data,
            )
            .ok()?;
        Some(STANDARD.encode([public.as_ref(), &data].concat()))
    }
}

fn derive(salt: &[u8], shared: &[u8]) -> Option<LessSafeKey> {
    let key = UnboundKey::from(
        Salt::new(HKDF_SHA256, salt)
            .extract(shared)
            .expand(&[INFO], &CHACHA20_POLY1305)
            .ok()?,
    );
    Some(LessSafeKey::new(key))
}

/// A phone, for tests: opens what was sealed for `key`.
#[cfg(test)]
pub(crate) struct TestPhone {
    private: EphemeralPrivateKey,
    pub key: String,
}
#[cfg(test)]
impl TestPhone {
    pub(crate) fn new() -> Self {
        let private = EphemeralPrivateKey::generate(&X25519, &SystemRandom::new()).unwrap();
        let key = STANDARD.encode(private.compute_public_key().unwrap());
        Self { private, key }
    }
    pub(crate) fn open(self, sealed: &str) -> Option<Value> {
        let sealed = STANDARD.decode(sealed).unwrap();
        let (public, data) = sealed.split_at(32);
        let salt = [public, &STANDARD.decode(&self.key).unwrap()].concat();
        let secret = agree_ephemeral(
            self.private,
            &UnparsedPublicKey::new(&X25519, public),
            |shared| derive(&salt, shared),
        )
        .unwrap()
        .unwrap();
        let mut data = data.to_vec();
        let opened = secret
            .open_in_place(
                Nonce::assume_unique_for_key([0; 12]),
                Aad::empty(),
                &mut data,
            )
            .ok()?;
        Some(serde_json::from_slice(opened).unwrap())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_phone_it_was_sealed_for_reads_an_alert() {
        let alert = Alert::new("message", "owl", "Owl", None, "The draft is ready.");
        let phone = TestPhone::new();
        let sealed = alert.seal(&phone.key).unwrap();
        assert_ne!(sealed, alert.seal(&phone.key).unwrap());
        assert_eq!(TestPhone::new().open(&sealed), None);
        assert_eq!(
            phone.open(&sealed),
            Some(json!({"bot":"owl","title":"Owl","body":"The draft is ready."}))
        );
        for key in ["", "abc", "not base64!", &STANDARD.encode([1; 31])] {
            assert!(!valid_key(key));
            assert_eq!(alert.seal(key), None);
        }
    }

    #[test]
    fn every_alert_is_one_size_and_fits_apples_limit() {
        let phone = TestPhone::new();
        // Four bytes a character, and quotes that JSON escapes.
        let widest = Alert::new(
            "message",
            &"b".repeat(64),
            &"🦊".repeat(200),
            None,
            &"🦊".repeat(900),
        );
        let quotes = Alert::new("ask", "owl", "Owl", Some("Plans"), &"\"\\".repeat(900));
        let short = Alert::new("message", "owl", "Owl", None, "Hi");
        let size = short.seal(&phone.key).unwrap().len();
        assert_eq!(widest.seal(&phone.key).unwrap().len(), size);
        assert_eq!(quotes.seal(&phone.key).unwrap().len(), size);
        // Connect's words, the ids and the sound take well under 1 KB.
        assert!(size < 3000, "{size}");
    }

    #[test]
    fn an_alert_reads_as_one_plain_line() {
        assert_eq!(
            preview(
                "# Done\n\nThe **CER** draft is [ready](https://a.example/x).\n\n- Check `dates`\n"
            ),
            "Done The CER draft is ready. Check dates"
        );
        let long = preview(&"word ".repeat(3000));
        assert_eq!(long.chars().count(), BODY);
        assert!(long.ends_with('…'));
    }

    #[test]
    fn an_alert_names_what_happened_and_where() {
        let said = |kind, room, text| {
            let alert = Alert::new(kind, "owl", "Owl", room, text);
            (alert.title, alert.body)
        };
        let is = |title: &str, body: &str| (title.to_owned(), body.to_owned());
        assert_eq!(said("message", None, "Hi"), is("Owl", "Hi"));
        assert_eq!(said("done", None, ""), is("Owl", "Finished."));
        assert_eq!(
            said("ask", Some("Plans"), ""),
            is("Owl in Plans", "Waiting for you.")
        );
        assert_eq!(
            said("stopped", Some("Plans"), "Out of credit"),
            is("Owl stopped in Plans", "Out of credit")
        );
    }
}
