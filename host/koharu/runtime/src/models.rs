//! Model files by their Hugging Face repository and commit, as Koharu's crates
//! name them, read from the host's models folder (mounted read-only), where
//! the host's downloader put each file after checking the hub's SHA-256. Each
//! file is checked here again, against the hash pinned below, before a model
//! reads it. A file not pinned, or missing, or different, is an error.

use std::{
    collections::HashMap,
    io::Read,
    path::PathBuf,
    sync::{LazyLock, Mutex},
};

use anyhow::{Context, Result, bail, ensure};
use sha2::{Digest, Sha256};

/// A Hugging Face model or dataset at a pinned commit.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Repository {
    id: &'static str,
    commit: &'static str,
    /// A dataset, kept under `datasets/<id>` as the host's downloader puts it.
    dataset: bool,
}

/// A file Headless Koharu may read, as `files.json` pins it.
#[derive(serde::Deserialize)]
struct Pin {
    /// A dataset's written `datasets/<id>`.
    repo: String,
    revision: String,
    file: String,
    sha256: String,
}

#[derive(serde::Deserialize)]
struct Pins {
    starter: Vec<Pin>,
    #[serde(rename = "mangaOcrAr")]
    manga_ocr_ar: Vec<Pin>,
}

/// Every file Headless Koharu may read: the one list the host downloads by
/// too (host/src/koharu.ts reads the same `files.json`), built in here so
/// a file the host fetches is always one the server opens, and nothing else.
static PINNED: LazyLock<Vec<Pin>> = LazyLock::new(|| {
    let pins: Pins = serde_json::from_str(include_str!("../files.json")).expect("files.json is the pinned list");
    pins.starter.into_iter().chain(pins.manga_ocr_ar).collect()
});

/// Where the host keeps Hugging Face files: `<models>/lyrica/huggingface/<repo>/<file>`.
fn root() -> PathBuf {
    std::env::var_os("KOHARU_MODELS").map_or_else(|| PathBuf::from("/models/lyrica/huggingface"), PathBuf::from)
}

/// Files already checked in this process, so a model reloaded after an
/// unload isn't hashed again. The folder is read-only to this process.
static CHECKED: LazyLock<Mutex<HashMap<PathBuf, ()>>> = LazyLock::new(Default::default);

impl Repository {
    #[must_use]
    pub const fn model(id: &'static str, commit: &'static str) -> Self {
        Self::pinned(id, commit, false)
    }

    #[must_use]
    pub const fn dataset(id: &'static str, commit: &'static str) -> Self {
        Self::pinned(id, commit, true)
    }

    const fn pinned(id: &'static str, commit: &'static str, dataset: bool) -> Self {
        let hash = commit.as_bytes();
        assert!(hash.len() == 40, "a commit hash has 40 digits");
        Self { id, commit, dataset }
    }

    /// Whether `pinned` (a PINNED repository) names this one.
    fn is(&self, pinned: &str) -> bool {
        match pinned.strip_prefix("datasets/") {
            Some(id) => self.dataset && id == self.id,
            None => !self.dataset && pinned == self.id,
        }
    }

    /// The paths of the files `names` names, in the same order, each checked
    /// against its pinned SHA-256 the first time.
    pub async fn resolve<const N: usize>(&self, names: [&str; N]) -> Result<[PathBuf; N]> {
        let mut paths = Vec::with_capacity(N);
        for name in names {
            let expected = PINNED
                .iter()
                .find(|pin| self.is(&pin.repo) && pin.revision == self.commit && pin.file == name)
                .map(|pin| pin.sha256.as_str())
                .with_context(|| format!("{}@{} {name} isn't one of Headless Koharu's pinned files", self.id, self.commit))?;
            ensure!(!name.contains("..") && !name.starts_with('/'), "a model file name stays in its repository");
            let path = if self.dataset { root().join("datasets") } else { root() }.join(self.id).join(name);
            if !CHECKED.lock().expect("not poisoned").contains_key(&path) {
                let check = path.clone();
                let actual = tokio::task::spawn_blocking(move || sha256(&check)).await??;
                if actual != expected {
                    bail!("{} {name} doesn't match its pinned SHA-256; download it again from the host's dashboard", self.id);
                }
                CHECKED.lock().expect("not poisoned").insert(path.clone(), ());
            }
            paths.push(path);
        }
        Ok(paths.try_into().expect("N paths"))
    }
}

fn sha256(path: &std::path::Path) -> Result<String> {
    let mut file = std::fs::File::open(path).with_context(|| format!("{} is missing; install Headless Koharu's models from the host's dashboard", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1 << 20];
    loop {
        let read = file.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(format!("{:x}", hasher.finalize()))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_pinned_list_holds_every_file_once_with_a_hash() {
        let mut seen = std::collections::HashSet::new();
        for pin in PINNED.iter() {
            assert_eq!((pin.revision.len(), pin.sha256.len()), (40, 64), "{}", pin.file);
            assert!(seen.insert((&pin.repo, &pin.file)), "{} twice", pin.file);
        }
        // A picture's face, which the server once didn't pin while the host downloaded it.
        assert!(PINNED.iter().any(|pin| pin.file == "Helvetica Neue LT Pro 65 Medium.otf"));
    }
}
