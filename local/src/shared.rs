//! Words the client shares with the web interface, read from the web's own
//! file (web/src/shared.json) at build time, so a change there changes both.
//! Keep a word here only if both apps show it; client-only words stay in
//! the client's code.

use std::sync::LazyLock;

use serde_json::Value;

static SHARED: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../web/src/shared.json")).expect("web/src/shared.json is JSON"));

/// The client's task keys and the web task each one is (web/src/shared.json `tasks`).
pub const TASK_KEYS: [(&str, &str); 6] = [
    ("conversation", "chat"),
    ("vision", "vision"),
    ("fast_images", "image.fast"),
    ("quality_images", "image.create"),
    ("image_edits", "image.edit"),
    ("image_translation", "image.translate"),
];

fn word(group: &str, key: &str) -> &'static str {
    SHARED[group][key].as_str().unwrap_or_else(|| panic!("web/src/shared.json has no {group}.{key}"))
}

/// A client task's name, as the web calls it.
#[allow(dead_code)]
pub fn task(client_key: &str) -> &'static str {
    let web = TASK_KEYS.iter().find(|(c, _)| *c == client_key).map(|(_, w)| *w).unwrap_or(client_key);
    word("tasks", web)
}

/// A host's state word (`running`, `paused`, `pausing`, `restarting`, `unreachable`, `unpaired`).
#[allow(dead_code)]
pub fn host_state(state: &str) -> &'static str {
    word("hostStates", state)
}

/// "Show reasoning" or "Hide reasoning".
#[allow(dead_code)]
pub fn reasoning(open: bool) -> &'static str {
    word("reasoning", if open { "hide" } else { "show" })
}

/// The model search's placeholder for `n` models, and its empty line.
#[allow(dead_code)]
pub fn model_search(n: usize) -> (String, &'static str) {
    (word("modelSearch", "placeholder").replace("{n}", &n.to_string()), word("modelSearch", "none"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_shared_word_the_client_uses_is_there() {
        for (_, web) in TASK_KEYS {
            assert!(SHARED["tasks"][web].is_string(), "no task {web} in web/src/shared.json");
        }
        for s in ["running", "paused", "pausing", "restarting", "unreachable", "unpaired"] {
            host_state(s);
        }
        reasoning(true);
        assert_eq!(model_search(3).0, "Search 3 models");
    }
}
