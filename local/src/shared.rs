//! Words the client shares with the web interface, read from the web's own
//! file (web/src/shared.json) at build time, so a change there changes both.
//! Keep a word here only if both apps show it; client-only words stay in
//! the client's code.

use std::sync::LazyLock;

use serde_json::Value;

static SHARED: LazyLock<Value> =
    LazyLock::new(|| serde_json::from_str(include_str!("../../web/src/shared.json")).expect("web/src/shared.json is JSON"));

/// The client's task keys and the web task each one is (web/src/shared.json `tasks`).
pub const TASK_KEYS: [(&str, &str); 8] = [
    ("conversation", "chat"),
    ("vision", "vision"),
    ("fast_images", "image.fast"),
    ("quality_images", "image.create"),
    ("image_edits", "image.edit"),
    ("image_translation", "image.translate"),
    ("image_upscale", "image.upscale"),
    ("read_aloud", "speech.speak"),
];

fn word(group: &str, key: &str) -> &'static str {
    SHARED[group][key].as_str().unwrap_or_else(|| panic!("web/src/shared.json has no {group}.{key}"))
}

/// A client task's name, as the web calls it.
pub fn task(client_key: &str) -> &'static str {
    let web = TASK_KEYS.iter().find(|(c, _)| *c == client_key).map(|(_, w)| *w).unwrap_or(client_key);
    word("tasks", web)
}

/// A host's state word (`running`, `paused`, `pausing`, `restarting`, `unreachable`).
pub fn host_state(state: &str) -> &'static str {
    word("hostStates", state)
}

/// What a host's updater is doing (web/src/shared.json `hostUpdates`): its
/// step (requested, fetching, draining, building, rolling-back), folders, engines.
pub fn host_update(key: &str) -> &'static str {
    word("hostUpdates", key)
}

/// An updating host's tooltip: a release by its tag, or the latest merge for one without.
pub fn updating_to(tag: &str) -> String {
    let release = if tag.starts_with("update/") { tag } else { word("hostUpdates", "latest") };
    word("hostUpdates", "to").replace("{release}", release)
}

/// The reasoning fold's words: "Show reasoning" while shut, "Hide reasoning" while open.
pub fn reasoning(open: bool) -> &'static str {
    word("reasoning", if open { "hide" } else { "show" })
}

/// The model picker's search: its placeholder for `n` models and its line when nothing matches.
pub fn model_search(n: usize) -> (String, &'static str) {
    (word("modelSearch", "placeholder").replace("{n}", &n.to_string()), word("modelSearch", "none"))
}

/// A word of the chat's messages (web/src/shared.json `messages`): followUp,
/// waiting, deleteQueued, copy, copied, copyFailed, copyCode, edit, regenerate,
/// readAloud, stopReading.
pub fn message(key: &str) -> &'static str {
    word("messages", key)
}

/// The recipe's negative prompt in Images.
pub fn negative_prompt(key: &str) -> &'static str {
    word("negativePrompt", key)
}

/// Refusal ablation in the model list and thread drawer.
pub fn ablation(key: &str) -> &'static str {
    word("ablation", key)
}

/// Thinking's Default with the level it stands for, as the web's Settings shows it.
pub fn thinking_default(level: &str) -> String {
    word("thinking", "default").replace("{level}", level)
}

/// Thinking's tooltip.
pub fn thinking_hint() -> &'static str {
    word("thinking", "hint")
}

/// A word of the Files view (web/src/shared.json `files`): search,
/// newFolder, actions, moveTo, copyPath.
pub fn files(key: &str) -> &'static str {
    word("files", key)
}

/// A Files tab's or sort's name: `files_in("tabs", "videos")`, `files_in("sorts", "newest")`.
pub fn files_in(group: &str, key: &str) -> &'static str {
    SHARED["files"][group][key].as_str().unwrap_or_else(|| panic!("web/src/shared.json has no files.{group}.{key}"))
}

/// A word of the sidebar's search (web/src/shared.json `sidebar`):
/// search, searchHint, nothing.
pub fn sidebar(key: &str) -> &'static str {
    word("sidebar", key)
}

/// A word of pairing with a host (web/src/shared.json `pairing`):
/// addresses, code, pair, pairAgain, fingerprint.
pub fn pairing(key: &str) -> &'static str {
    word("pairing", key)
}

/// A word of a chat's LoRA strengths (web/src/shared.json `loras`): label, tip, of, differs.
pub fn loras(key: &str) -> &'static str {
    word("loras", key)
}

/// A word of Read aloud's voice (web/src/shared.json `voice`): voice, speed,
/// default, of, and a language's name by its code (en, zh).
pub fn voice(key: &str) -> &'static str {
    word("voice", key)
}

/// The context meter's word.
pub fn context() -> &'static str {
    word("context", "label")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_shared_word_the_client_uses_is_there() {
        for (_, web) in TASK_KEYS {
            assert!(SHARED["tasks"][web].is_string(), "no task {web} in web/src/shared.json");
        }
        for s in ["running", "paused", "pausing", "restarting", "unreachable"] {
            host_state(s);
        }
        for s in ["requested", "fetching", "draining", "building", "rolling-back", "folders", "engines"] {
            host_update(s);
        }
        updating_to("main");
        reasoning(true);
        for k in [
            "followUp",
            "waiting",
            "deleteQueued",
            "copy",
            "copied",
            "copyFailed",
            "copyCode",
            "edit",
            "regenerate",
            "readAloud",
            "stopReading",
        ] {
            message(k);
        }
        thinking_default("High");
        thinking_hint();
        context();
        for k in ["search", "newFolder", "actions", "moveTo", "copyPath"] {
            files(k);
        }
        for k in ["files", "images", "videos"] {
            files_in("tabs", k);
        }
        for k in ["newest", "oldest", "name"] {
            files_in("sorts", k);
        }
        for k in ["search", "searchHint", "nothing"] {
            sidebar(k);
        }
        for k in ["addresses", "code", "pair", "pairAgain", "fingerprint"] {
            pairing(k);
        }
        for k in ["label", "default", "hint", "following", "thread", "restore"] {
            ablation(k);
        }
        for k in ["label", "tip", "of", "differs"] {
            loras(k);
        }
        for k in ["voice", "speed", "default", "of", "en", "zh"] {
            voice(k);
        }
        reasoning(false);
        model_search(2);
    }
}
