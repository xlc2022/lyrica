//! Model files by their Hugging Face repository and commit, as Koharu's crates
//! name them, read from the host's models folder, mounted read-only: the host
//! downloaded each at its pinned commit (host/src/koharu.ts) and checked it
//! against the hub's hash, and this process has no network, so it reads what
//! is there. A file that isn't there is an error that says how to get it.

use std::path::PathBuf;

use anyhow::{Result, ensure};

/// A Hugging Face model or dataset at a pinned commit.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct Repository {
    id: &'static str,
    commit: &'static str,
    /// A dataset, kept under `datasets/<id>` as the host's downloader puts it.
    dataset: bool,
}

/// Where the host keeps Hugging Face files: `<models>/lyrica/huggingface/<repo>/<file>`.
fn root() -> PathBuf {
    std::env::var_os("KOHARU_MODELS").map_or_else(|| PathBuf::from("/models/lyrica/huggingface"), PathBuf::from)
}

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

    /// The paths of the files `names` names, in the same order; each must
    /// be in the host's folder.
    pub async fn resolve<const N: usize>(&self, names: [&str; N]) -> Result<[PathBuf; N]> {
        let mut paths = Vec::with_capacity(N);
        for name in names {
            ensure!(!name.contains("..") && !name.starts_with('/'), "a model file name stays in its repository");
            let path = if self.dataset { root().join("datasets") } else { root() }.join(self.id).join(name);
            ensure!(
                path.is_file(),
                "{}@{} {name} is missing; download Headless Koharu's missing parts from the host's dashboard",
                self.id,
                self.commit
            );
            paths.push(path);
        }
        Ok(paths.try_into().expect("N paths"))
    }
}
