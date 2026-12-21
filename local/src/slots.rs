//! llama.cpp slots for chats (extension/src/model-share.ts, `pickSlot`).
//! llama.cpp gives an idle slot to any prompt whose start matches a tenth
//! of its own, and every chat's prompt starts alike (the system prompt), so
//! a short chat can take the slot holding a long one, which then reads its
//! whole context again. Each request names its slot (`id_slot`): its
//! chat's own when free, else one never used, else the free one used
//! longest ago. Never a busy one.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::Instant;

#[derive(Clone, Default)]
struct Slot {
    chat: Option<String>,
    at: Option<Instant>,
    busy: bool,
}

/// Each model's slots, by host fingerprint and model ID.
type Models = HashMap<(String, String), Vec<Slot>>;
static SLOTS: std::sync::LazyLock<Mutex<Models>> = std::sync::LazyLock::new(Default::default);

/// A slot held for one request; freed when dropped.
pub struct Held {
    key: (String, String),
    pub slot: usize,
}

impl Drop for Held {
    fn drop(&mut self) {
        let mut all = SLOTS.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(s) = all.get_mut(&self.key).and_then(|v| v.get_mut(self.slot)) {
            s.busy = false;
            s.at = Some(Instant::now());
        }
    }
}

/// The slot for `chat`'s next request to a model serving `count` at
/// once; none with fewer than two slots or when every slot is busy (the
/// server then picks).
pub fn take(host: &str, model: &str, count: usize, chat: &str) -> Option<Held> {
    if count < 2 {
        return None;
    }
    let key = (host.to_string(), model.to_string());
    let mut all = SLOTS.lock().unwrap_or_else(|p| p.into_inner());
    let slots = all.entry(key.clone()).or_default();
    // A model reloaded with another number of slots starts over.
    if slots.len() != count {
        *slots = vec![Slot::default(); count];
    }
    let own = slots.iter().position(|s| !s.busy && s.chat.as_deref() == Some(chat));
    let unused = || slots.iter().position(|s| s.at.is_none() && !s.busy);
    let oldest = || slots.iter().enumerate().filter(|(_, s)| !s.busy).min_by_key(|(_, s)| s.at).map(|(i, _)| i);
    let slot = own.or_else(unused).or_else(oldest)?;
    slots[slot] = Slot { chat: Some(chat.to_string()), at: Some(Instant::now()), busy: true };
    Some(Held { key, slot })
}

/// Lock forgets which chat had which slot.
pub fn forget() {
    SLOTS.lock().unwrap_or_else(|p| p.into_inner()).clear();
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_keeps_its_slot_and_others_take_free_ones() {
        let (h, m) = ("host-slots-test", "model");
        assert!(take(h, m, 1, "a").is_none(), "one slot: the server picks");
        let a = take(h, m, 2, "a").unwrap();
        let b = take(h, m, 2, "b").unwrap();
        assert_ne!(a.slot, b.slot);
        assert!(take(h, m, 2, "c").is_none(), "every slot busy");
        let (sa, sb) = (a.slot, b.slot);
        drop(a);
        drop(b);
        assert_eq!(take(h, m, 2, "b").unwrap().slot, sb, "b's own slot again");
        // c has none: the free slot used longest ago, a's.
        assert_eq!(take(h, m, 2, "c").unwrap().slot, sa);
    }
}
