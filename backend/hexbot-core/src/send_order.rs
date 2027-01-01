//! Messages reach a chat or room in the order they were sent.
//!
//! Every request runs as its own task, and a message can wait before it is
//! stored: for the reply it cuts off to stop, or for the bot to start. Without
//! a line, one sent after it could be stored first, and the chat would keep
//! that order for good.
use serde_json::Value;
use std::collections::HashMap;
use std::sync::Mutex;
use tokio::sync::watch;

/// The messages on their way in, by the chat or room they go to.
#[derive(Default)]
pub(crate) struct SendOrder(Mutex<HashMap<String, Vec<watch::Receiver<()>>>>);

/// A message's place in line, kept until it is dropped.
pub(crate) struct Place {
    ahead: Vec<watch::Receiver<()>>,
    _here: watch::Sender<()>,
}

impl SendOrder {
    /// Takes the next place for a request that sends a message; None for any
    /// other. Call it as the request arrives, before anything can wait.
    pub(crate) fn join(&self, owner: &str, request: &Value) -> Option<Place> {
        let to = match request["method"].as_str()? {
            // Recall checks which message is latest before it interrupts.
            // An earlier send must have reached that check's history first.
            "prompt.submit" | "session.steer" | "session.recall" => {
                &request["params"]["session_id"]
            }
            "hexbot.rooms.send" => &request["params"]["id"],
            _ => return None,
        };
        let (here, place) = watch::channel(());
        let mut lines = self.0.lock().unwrap();
        lines.retain(|_, line| {
            line.retain(|place| place.has_changed().is_ok());
            !line.is_empty()
        });
        let line = lines
            .entry(format!("{owner}\0{}", to.as_str()?))
            .or_default();
        let ahead = line.clone();
        line.push(place);
        Some(Place { ahead, _here: here })
    }
}

impl Place {
    /// Waits until every message sent before this one is done.
    pub(crate) async fn turn(&mut self) {
        for mut place in self.ahead.drain(..) {
            while place.changed().await.is_ok() {}
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn to(chat: &str) -> Value {
        json!({"method":"prompt.submit","params":{"session_id":chat}})
    }

    #[tokio::test]
    async fn a_message_waits_for_all_before_it_in_its_own_chat() {
        let order = SendOrder::default();
        let first = order.join("local", &to("a")).unwrap();
        let second = order.join("local", &to("a")).unwrap();
        let mut third = order.join("local", &to("a")).unwrap();
        order.join("local", &to("b")).unwrap().turn().await;
        order.join("other", &to("a")).unwrap().turn().await;
        let read = json!({"method":"session.history","params":{"session_id":"a"}});
        assert!(order.join("local", &read).is_none());

        let mut turn = std::pin::pin!(third.turn());
        assert!(futures_util::poll!(&mut turn).is_pending());
        // One that gives up while it waits lets nobody past the one ahead of it.
        drop(second);
        assert!(futures_util::poll!(&mut turn).is_pending());
        drop(first);
        turn.await;
    }

    #[test]
    fn a_line_goes_with_its_last_message() {
        let order = SendOrder::default();
        drop(order.join("local", &to("a")));
        let _b = order.join("local", &to("b"));
        assert_eq!(order.0.lock().unwrap().len(), 1);
    }
}
