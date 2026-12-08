//! Model files by their Hugging Face repository and commit, as Koharu's crates
//! name them, read from the host's models folder (mounted read-only), where
//! the host's downloader put each file after checking the hub's SHA-256. Each
//! file is checked here again, against the hash pinned below, before a model
//! reads it. A file not pinned here, or missing, or different, is an error.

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
}

/// Every file Headless Koharu may read: (repository, commit, file) → SHA-256.
/// The starter downloads exactly these (host/src/koharu.ts).
const PINNED: &[(&str, &str, &str, &str)] = &[
    ("mayocream/koharu-layout-highres", "68077eb09401a46e548190ff2786bd405113ea8b", "config.json", "ef4697d18fcdab4e9237e1e6890ea6e7efe4efa063f0088e3600e43fb72a7c29"),
    ("mayocream/koharu-layout-highres", "68077eb09401a46e548190ff2786bd405113ea8b", "model.safetensors", "03de2f77281974f5084cdd8652ace2b55dc15ac0378aed66654e62537cdda255"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "config.json", "e5cf0e59b888ef29155edb40b28f42184b1e22523fca3b38ba62261e743cb91b"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "model.safetensors", "3d8c1971cfb7d2e6d8070041389673ceefed5dc597c9cefbc13be54f837f53cf"),
    ("JustANormalTinkerer/hayai-ocr-v2.7-supernova", "b00317ed69fccee5f787187d913fcf8a96f37f65", "tokenizer.json", "f8a0a909c628a684fe463094614e236a8b1d3609e7770f77e7beafaf1056bf13"),
    ("mayocream/lama-manga", "f91c85b26913b3e83f9877867b4c336da3675238", "lama-manga.safetensors", "a790515e9da839b8d89af7d565ceb110d908b7d6fbdb991f2acb2ec7d9b08bdb"),
    ("mayocream/yuzumarker-fontdetection", "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", "model.safetensors", "3a9bb6e52cb715d1d7accf9df195cd6f94ed5a4d539118d54a2530250ce7b100"),
    ("mayocream/yuzumarker-fontdetection", "c58f09e7151904f5b6d3f1e6c5678558a16d5ea9", "kernels.json", "5f2659670fd7151ad7767d9165076313ea87a68cdd7bb0662a748eb076cc7f3a"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "config.json", "692bf989b2e2b37f8c2e99f9f3f8ac0876302749dc5bd74541f14905b906a4ec"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "model.safetensors", "11a599c54919884a6bef61e7070ec40f0a618c8f1ecfa5a6198122e990981d21"),
    ("muscgab/manga-ocr-ar-experimental", "20208154a8d34dc6e5fc13ba81bc35f0a2f1a26e", "vocab.json", "f3b40a15fbad71338097273d4e6e5c7f45bec339e7e5741ef0abf9c53a519701"),
];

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
        Self::pinned(id, commit)
    }

    #[must_use]
    pub const fn dataset(id: &'static str, commit: &'static str) -> Self {
        Self::pinned(id, commit)
    }

    const fn pinned(id: &'static str, commit: &'static str) -> Self {
        let hash = commit.as_bytes();
        assert!(hash.len() == 40, "a commit hash has 40 digits");
        Self { id, commit }
    }

    /// The paths of the files `names` names, in the same order, each checked
    /// against its pinned SHA-256 the first time.
    pub async fn resolve<const N: usize>(&self, names: [&str; N]) -> Result<[PathBuf; N]> {
        let mut paths = Vec::with_capacity(N);
        for name in names {
            let expected = PINNED
                .iter()
                .find(|(id, commit, file, _)| *id == self.id && *commit == self.commit && *file == name)
                .map(|(.., sha)| *sha)
                .with_context(|| format!("{}@{} {name} isn't one of Headless Koharu's pinned files", self.id, self.commit))?;
            ensure!(!name.contains("..") && !name.starts_with('/'), "a model file name stays in its repository");
            let path = root().join(self.id).join(name);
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
