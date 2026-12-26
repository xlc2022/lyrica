//! What the sealed `state` holds (the client key, host pins, settings, the
//! chat list and the file index), and the file tree built on the store's
//! blobs. Paths are store paths (`sandbox::check_rel`), never disk paths.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::{Mutex, MutexGuard};

use anyhow::{Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::{Deserialize, Serialize};
use zeroize::Zeroizing;

use crate::host::Pin;
use crate::sandbox::{RunFile, check_rel};
use crate::store::Vault;
use crate::tls::Identity;

/// A model on a host: the host's fingerprint and the model's id there.
#[derive(Clone, Debug, Default, Serialize, Deserialize, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct ModelRef {
    pub host: String,
    pub model: String,
}

/// The tasks of the Settings drawer's Models section, in its order.
pub const TASKS: [&str; 8] =
    ["conversation", "vision", "fast_images", "quality_images", "image_edits", "image_translation", "image_upscale", "read_aloud"];

/// A task's name: the web's word for it (web/src/shared.json).
pub fn task_name(key: &str) -> &'static str {
    crate::shared::task(key)
}

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize, PartialEq, Eq)]
pub enum RunApproval {
    #[default]
    Ask,
    Allow,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct Settings {
    /// A model (or recipe) per task, by the task's key in `TASKS`.
    #[serde(default)]
    pub tasks: BTreeMap<String, ModelRef>,
    /// Refusal ablation defaults to on, separately for each copy.
    #[serde(default)]
    pub ablation_off: BTreeSet<ModelRef>,
    /// Each task's model name as last listed, shown while its host is away.
    #[serde(default)]
    pub task_names: BTreeMap<String, String>,
    #[serde(default)]
    pub run_approval: RunApproval,
    /// The system prompt each new chat starts with (Settings → Models).
    #[serde(default)]
    pub system_prompt: String,
    /// Read aloud's voice for each language (`en`, `zh`) and its speed,
    /// for the Read aloud model; cleared when that model changes.
    #[serde(default)]
    pub voices: BTreeMap<String, String>,
    #[serde(default)]
    pub speed: Option<f32>,
    /// The sidebar's width as last dragged, 200 to 440 px.
    #[serde(default)]
    pub sidebar_width: Option<f32>,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct ChatMeta {
    pub id: String,
    pub title: String,
    pub model: Option<ModelRef>,
    #[serde(default)]
    pub system: String,
    #[serde(default)]
    pub effort: Option<String>,
    /// None follows the current model's personal default.
    #[serde(default)]
    pub ablate: Option<bool>,
    /// LoRA strengths set for this chat, for the model they were set on.
    #[serde(default)]
    pub loras: Option<ChatLoras>,
    /// Seconds since the epoch.
    pub updated: u64,
}

/// A chat's own LoRA strengths: each adapter its model loads, 0 to 2; one
/// left out keeps the model's strength (host/API.md, `loras`).
#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct ChatLoras {
    pub model: ModelRef,
    pub list: Vec<LoraStrength>,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct LoraStrength {
    pub file: String,
    pub strength: f32,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FileEntry {
    pub blob: String,
    pub size: u64,
    pub modified: u64,
    /// Upright dimensions in the sealed index, so chat layout needn't open every picture.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pixels: Option<[u32; 2]>,
    /// A command left it executable, so the next one can start it.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub exec: bool,
}

/// Read the header without decoding pixels. The viewer also uses this for older files.
pub fn picture_dimensions(file: impl std::io::BufRead + std::io::Seek) -> Option<[u32; 2]> {
    use image::ImageDecoder;
    use image::metadata::Orientation::{Rotate90, Rotate90FlipH, Rotate270, Rotate270FlipH};
    let mut decoder = image::ImageReader::new(file).with_guessed_format().ok()?.into_decoder().ok()?;
    let (w, h) = decoder.dimensions();
    let turned = matches!(decoder.orientation().ok()?, Rotate90 | Rotate90FlipH | Rotate270 | Rotate270FlipH);
    Some(if turned { [h, w] } else { [w, h] })
}

#[derive(Default, Serialize, Deserialize)]
pub struct State {
    /// The client's certificate and key, DER as base64.
    #[serde(default)]
    pub identity: Option<(String, String)>,
    #[serde(default)]
    pub hosts: Vec<Pin>,
    #[serde(default)]
    pub settings: Settings,
    #[serde(default)]
    pub chats: Vec<ChatMeta>,
    #[serde(default)]
    pub files: BTreeMap<String, FileEntry>,
    /// Folders made with New folder…, kept while nothing is in them.
    #[serde(default)]
    pub folders: std::collections::BTreeSet<String>,
}

/// The client's private key doesn't outlive the state in memory.
impl Drop for State {
    fn drop(&mut self) {
        if let Some((_, key)) = &mut self.identity {
            zeroize::Zeroize::zeroize(key);
        }
    }
}

impl State {
    /// Whether `path` is a folder: one with files in it, or an empty one kept.
    fn is_folder(&self, path: &str) -> bool {
        let prefix = format!("{path}/");
        self.folders.contains(path)
            || self.files.range(prefix.clone()..).next().is_some_and(|(k, _)| k.starts_with(&prefix))
            || self.folders.range(prefix.clone()..).next().is_some_and(|k| k.starts_with(&prefix))
    }

    /// Whether a file or a folder has this path.
    pub fn taken(&self, path: &str) -> bool {
        self.files.contains_key(path) || self.is_folder(path)
    }

    /// `path`, or `name-2.ext` and so on where that is taken.
    fn free_name(&self, path: &str) -> String {
        if !self.taken(path) {
            return path.to_string();
        }
        let (stem, ext) = match path.rsplit_once('.') {
            Some((s, e)) if !s.is_empty() && !s.ends_with('/') && !e.contains('/') => (s, format!(".{e}")),
            _ => (path, String::new()),
        };
        (2..).map(|n| format!("{stem}-{n}{ext}")).find(|p| !self.taken(p)).unwrap_or_default()
    }

    /// Fails if a file can't be at `path`.
    fn check_file_path(&self, path: &str) -> Result<()> {
        if self.is_folder(path) {
            bail!("{path} is a folder.");
        }
        self.check_parents(path)
    }

    /// Fails if a folder of `path` is a file.
    fn check_parents(&self, path: &str) -> Result<()> {
        let mut p = path;
        while let Some((parent, _)) = p.rsplit_once('/') {
            if self.files.contains_key(parent) {
                bail!("{parent} is a file.");
            }
            p = parent;
        }
        Ok(())
    }
}

pub fn now() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs()).unwrap_or(0)
}

/// The open store and its state, shared by the window and the agent.
pub struct Store {
    pub vault: Vault,
    state: Mutex<State>,
    /// Set by Lock: work still holding the store stops at its next step.
    closed: std::sync::atomic::AtomicBool,
    /// Counts changes made through `update`, for views that keep a list drawn from the state.
    changes: std::sync::atomic::AtomicU64,
}

impl Store {
    /// Marks the store locked, for work running off the window's thread.
    pub fn close(&self) {
        self.closed.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(std::sync::atomic::Ordering::SeqCst)
    }

    /// Changes so far: a list drawn from the state is current while this stays the same.
    pub fn generation(&self) -> u64 {
        self.changes.load(std::sync::atomic::Ordering::SeqCst)
    }

    pub fn open(vault: Vault) -> Result<Self> {
        let mut state: State = vault.read_state()?;
        // A file that took a folder's path (an older version's rename could)
        // moves to a free name: deleting it would delete the folder's files.
        for p in state.files.keys().filter(|p| state.is_folder(p)).cloned().collect::<Vec<_>>() {
            if let Some(e) = state.files.remove(&p) {
                let free = state.free_name(&p);
                state.files.insert(free, e);
            }
        }
        vault.remove_leftovers(&state.files.values().map(|e| e.blob.as_str()).collect());
        Ok(Self { vault, state: Mutex::new(state), closed: Default::default(), changes: Default::default() })
    }

    pub fn state(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|p| p.into_inner())
    }

    /// Changes the state and seals it at once.
    pub fn update<R>(&self, f: impl FnOnce(&mut State) -> R) -> Result<R> {
        let mut s = self.state();
        let r = f(&mut s);
        self.changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        self.vault.write_state(&*s)?;
        Ok(r)
    }

    /// Pair again replaces one pin. Keep the model each chat and task chose on that host.
    pub fn save_pin(&self, pin: &Pin, replacing: Option<&str>) -> Result<()> {
        self.update(|st| {
            st.hosts.retain(|h| h.fingerprint != pin.fingerprint && Some(h.fingerprint.as_str()) != replacing);
            st.hosts.push(pin.clone());
            if let Some(old) = replacing {
                st.settings.ablation_off = std::mem::take(&mut st.settings.ablation_off)
                    .into_iter()
                    .map(|mut r| {
                        if r.host == old {
                            r.host.clone_from(&pin.fingerprint);
                        }
                        r
                    })
                    .collect();
                let chats = st.chats.iter_mut().flat_map(|c| c.model.as_mut().into_iter().chain(c.loras.as_mut().map(|l| &mut l.model)));
                for r in st.settings.tasks.values_mut().chain(chats).filter(|r| r.host == old) {
                    r.host.clone_from(&pin.fingerprint);
                }
            }
        })
    }

    /// The client's identity, made on first use.
    pub fn identity(&self) -> Result<Identity> {
        if let Some((c, k)) = self.state().identity.clone() {
            return Ok(Identity { cert: STANDARD.decode(c)?, key: Zeroizing::new(STANDARD.decode(k)?) });
        }
        let id = Identity::generate()?;
        let saved = (STANDARD.encode(&id.cert), STANDARD.encode(&*id.key));
        self.update(|s| s.identity = Some(saved))?;
        Ok(id)
    }

    // ---- The file tree.

    /// Changes the file index and seals it, or leaves it as it was: refused
    /// by `f`, or not saved (a full disk), nothing has changed.
    fn update_files<R>(&self, f: impl FnOnce(&mut State) -> Result<R>) -> Result<R> {
        let mut s = self.state();
        let before = (s.files.clone(), s.folders.clone());
        let r = f(&mut s).and_then(|r| self.vault.write_state(&*s).map(|()| r));
        if r.is_err() {
            (s.files, s.folders) = before;
        }
        self.changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        r
    }

    pub fn read_file(&self, path: &str) -> Result<Zeroizing<Vec<u8>>> {
        check_rel(path)?;
        let blob = self.state().files.get(path).map(|e| e.blob.clone()).ok_or_else(|| anyhow!("No file {path}"))?;
        self.vault.read_blob(&blob)
    }

    /// Seals what `src` gives into a new blob, stopping at the next chunk once Lock closes the store.
    pub fn seal_blob(&self, src: impl std::io::Read) -> Result<(String, u64)> {
        self.vault.write_blob(UntilClosed { store: self, src })
    }

    /// Writes the file's plain bytes to `out` a piece at a time, stopping once Lock closes the store.
    pub fn copy_file(&self, path: &str, out: &mut impl std::io::Write) -> Result<()> {
        const PIECE: usize = 1 << 20;
        check_rel(path)?;
        let blob = self.state().files.get(path).map(|e| e.blob.clone()).ok_or_else(|| anyhow!("No file {path}"))?;
        let len = self.vault.blob_len(&blob)?;
        let mut at = 0;
        loop {
            if self.is_closed() {
                anyhow::bail!("The store was locked.");
            }
            let piece = self.vault.read_blob_range(&blob, at, PIECE)?;
            out.write_all(&piece)?;
            at += piece.len() as u64;
            if at >= len || piece.is_empty() {
                return Ok(());
            }
        }
    }

    pub fn write_file(&self, path: &str, bytes: &[u8]) -> Result<()> {
        self.check_file_path(path)?;
        let (blob, size) = self.vault.write_blob(bytes)?;
        self.replace_file(
            path,
            FileEntry { blob, size, modified: now(), pixels: picture_dimensions(std::io::Cursor::new(bytes)), exec: false },
        )
    }

    /// Whether a file may be written at `path`.
    pub fn check_file_path(&self, path: &str) -> Result<()> {
        check_rel(path)?;
        self.state().check_file_path(path)
    }

    /// `path`, or `name-2.ext` and so on where the store has it already.
    pub fn free_name(&self, path: &str) -> String {
        self.state().free_name(path)
    }

    /// Seals `bytes` under `path`, or the next free name; the name it took.
    pub fn write_new_file(&self, path: &str, bytes: &[u8]) -> Result<String> {
        self.check_file_path(&self.free_name(path))?;
        let (blob, size) = self.vault.write_blob(bytes)?;
        self.insert_file(
            path,
            FileEntry { blob, size, modified: now(), pixels: picture_dimensions(std::io::Cursor::new(bytes)), exec: false },
        )
    }

    /// Files a sealed blob under `path`, or the next free name; the name it
    /// took. Picked and taken in one step, so two jobs that end together
    /// never share one.
    pub fn add_new_file(&self, path: &str, blob: String, size: u64) -> Result<String> {
        // Streamed imports need at most one sealed chunk here. Unusually long headers fall back to the viewer.
        let pixels = if crate::tools::mime(path).starts_with("image/") {
            self.vault.read_blob_range(&blob, 0, crate::store::CHUNK).ok().and_then(|b| picture_dimensions(std::io::Cursor::new(&b[..])))
        } else {
            None
        };
        self.insert_file(path, FileEntry { blob, size, modified: now(), pixels, exec: false })
    }

    fn insert_file(&self, path: &str, entry: FileEntry) -> Result<String> {
        check_rel(path)?;
        let blob = entry.blob.clone();
        self.update_files(|s| {
            let path = s.free_name(path);
            s.check_file_path(&path)?;
            s.files.insert(path.clone(), entry);
            Ok(path)
        })
        .inspect_err(|_| self.drop_blobs(&[blob]))
    }

    /// Brings back what a command changed under `folder`, in one change of
    /// the index. What it deleted goes first: a file it turned into a
    /// folder, or a folder into a file, frees its path.
    pub fn apply_run(&self, folder: &str, deleted: &[String], changed: &BTreeMap<String, RunFile>) -> Result<()> {
        let join = |rel: &String| if folder.is_empty() { rel.clone() } else { format!("{folder}/{rel}") };
        let mut sealed: Vec<(String, FileEntry)> = Vec::new();
        let mut seal = || -> Result<()> {
            for (rel, RunFile { data: bytes, exec }) in changed {
                let path = join(rel);
                check_rel(&path)?;
                let (blob, size) = self.seal_blob(&bytes[..])?;
                let pixels = picture_dimensions(std::io::Cursor::new(bytes));
                sealed.push((path, FileEntry { blob, size, modified: now(), pixels, exec: *exec }));
            }
            Ok(())
        };
        if let Err(e) = seal() {
            self.drop_blobs(&sealed.into_iter().map(|(_, f)| f.blob).collect::<Vec<_>>());
            return Err(e);
        }
        if sealed.is_empty() && deleted.is_empty() {
            return Ok(());
        }
        let new: Vec<String> = sealed.iter().map(|(_, f)| f.blob.clone()).collect();
        let saved = self.update_files(|s| {
            let mut gone: Vec<String> = deleted.iter().filter_map(|rel| s.files.remove(&join(rel))).map(|f| f.blob).collect();
            for (path, entry) in sealed {
                // Empty folders kept there, which the command never saw.
                let under = format!("{path}/");
                if s.files.range(under.clone()..).next().is_none_or(|(f, _)| !f.starts_with(&under)) {
                    s.folders.retain(|f| *f != path && !f.starts_with(&under));
                }
                s.check_file_path(&path)?;
                gone.extend(s.files.insert(path, entry).map(|f| f.blob));
            }
            Ok(gone)
        });
        self.drop_blobs(saved.as_ref().unwrap_or(&new));
        saved.map(|_| ())
    }

    fn drop_blobs(&self, blobs: &[String]) {
        for b in blobs {
            let _ = self.vault.delete_blob(b);
        }
    }

    /// Files a sealed blob under `path`, in place of what was there.
    fn replace_file(&self, path: &str, mut entry: FileEntry) -> Result<()> {
        let blob = entry.blob.clone();
        let old = self
            .update_files(|s| {
                s.check_file_path(path)?;
                // New text in a script leaves it executable.
                entry.exec = s.files.get(path).is_some_and(|f| f.exec);
                Ok(s.files.insert(path.to_string(), entry))
            })
            .inspect_err(|_| self.drop_blobs(&[blob]))?;
        self.drop_blobs(&old.map(|f| f.blob).into_iter().collect::<Vec<_>>());
        Ok(())
    }

    /// Deletes a file, or a folder and everything in it. A full disk may
    /// have no room to save the index first: then the data goes first, which
    /// makes room.
    pub fn delete(&self, path: &str) -> Result<usize> {
        check_rel(path)?;
        let prefix = format!("{path}/");
        let mut s = self.state();
        let keys: Vec<String> = s.files.keys().filter(|k| *k == path || k.starts_with(&prefix)).cloned().collect();
        let before = s.folders.len();
        s.folders.retain(|f| f != path && !f.starts_with(&prefix));
        if keys.is_empty() && s.folders.len() == before {
            bail!("No file {path}");
        }
        let gone: Vec<String> = keys.iter().filter_map(|k| s.files.remove(k)).map(|f| f.blob).collect();
        self.changes.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        let first = self.vault.write_state(&*s);
        self.drop_blobs(&gone);
        if first.is_err() {
            self.vault.write_state(&*s).map_err(|e| anyhow!("Deleted, but the list of files couldn't be saved: {e}"))?;
        }
        Ok(gone.len())
    }

    /// Renames or moves a file or a folder.
    pub fn rename(&self, from: &str, to: &str) -> Result<()> {
        check_rel(from)?;
        check_rel(to)?;
        let prefix = format!("{from}/");
        if to == from || to.starts_with(&prefix) {
            bail!("Can't move a folder into itself.");
        }
        self.update_files(|s| {
            let keys: Vec<String> = s.files.keys().filter(|k| *k == from || k.starts_with(&prefix)).cloned().collect();
            let dirs: Vec<String> = s.folders.iter().filter(|f| *f == from || f.starts_with(&prefix)).cloned().collect();
            if keys.is_empty() && dirs.is_empty() {
                bail!("No file {from}");
            }
            // A free target, so nothing under it is taken either.
            if s.taken(to) {
                bail!("{to} already exists.");
            }
            s.check_parents(to)?;
            for d in &dirs {
                s.folders.remove(d);
                s.folders.insert(format!("{to}{}", &d[from.len()..]));
            }
            let moved: Vec<(String, FileEntry)> = keys.iter().map(|k| (format!("{to}{}", &k[from.len()..]), s.files[k].clone())).collect();
            for k in &keys {
                s.files.remove(k);
            }
            s.files.extend(moved);
            Ok(())
        })
    }

    /// Makes an empty folder, shown until it is deleted.
    pub fn make_folder(&self, path: &str) -> Result<()> {
        check_rel(path)?;
        self.update_files(|s| {
            if s.taken(path) {
                bail!("{path} already exists.");
            }
            s.folders.insert(path.to_string());
            Ok(())
        })
    }

    /// Files under `folder` ("" for all), path and size, sorted.
    pub fn list(&self, folder: &str) -> Vec<(String, u64)> {
        let prefix = if folder.is_empty() { String::new() } else { format!("{}/", folder.trim_end_matches('/')) };
        self.state()
            .files
            .iter()
            .filter(|(k, _)| k.starts_with(&prefix) || k.as_str() == folder)
            .map(|(k, e)| (k.clone(), e.size))
            .collect()
    }
}

/// A reader that fails once the store is closed, so sealing stops within a chunk of Lock.
struct UntilClosed<'a, R> {
    store: &'a Store,
    src: R,
}

impl<R: std::io::Read> std::io::Read for UntilClosed<'_, R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        if self.store.is_closed() {
            return Err(std::io::Error::other("The store was locked."));
        }
        self.src.read(buf)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn store() -> (tempfile::TempDir, Store) {
        let dir = tempfile::tempdir().unwrap();
        let vault = Vault::create(Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap();
        (dir, Store::open(vault).unwrap())
    }

    /// Store work in flight stops at its next chunk once Lock closes the store.
    #[test]
    fn lock_stops_sealing_and_copying_mid_file() {
        let (_dir, s) = store();
        let big = vec![7u8; 3 << 20];
        let (blob, size) = s.seal_blob(&big[..]).unwrap();
        s.add_new_file("big.bin", blob, size).unwrap();
        // Lock lands while the file is read: the reader closes the store after its first piece.
        struct LocksAfterFirst<'a>(&'a Store, &'a [u8]);
        impl std::io::Read for LocksAfterFirst<'_> {
            fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
                let n = buf.len().min(self.1.len());
                buf[..n].copy_from_slice(&self.1[..n]);
                self.1 = &self.1[n..];
                self.0.close();
                Ok(n)
            }
        }
        assert!(s.seal_blob(LocksAfterFirst(&s, &big)).is_err());
        let left = std::fs::read_dir(_dir.path().join(".lyrica-local/files")).unwrap().count();
        assert_eq!(left, 1, "only the first file's blob; the cut seal left nothing");
        let mut out = Vec::new();
        assert!(s.copy_file("big.bin", &mut out).is_err());
        assert!(out.is_empty(), "nothing decrypted after Lock");
    }

    #[test]
    fn pair_again_keeps_each_chats_model_after_reopening() {
        let (dir, s) = store();
        let pin = |fp: &str| Pin { fingerprint: fp.into(), name: "Studio".into(), addresses: vec!["studio.local".into()] };
        let model = |fp: &str, id: &str| ModelRef { host: fp.into(), model: id.into() };
        s.save_pin(&pin("old"), None).unwrap();
        s.update(|st| {
            st.settings.tasks.insert("conversation".into(), model("old", "default"));
            st.settings.ablation_off.insert(model("old", "first"));
            for (i, choice) in
                [Some(model("old", "first")), Some(model("old", "second")), Some(model("other", "first")), None].into_iter().enumerate()
            {
                st.chats.push(ChatMeta {
                    id: i.to_string(),
                    title: String::new(),
                    model: choice,
                    system: String::new(),
                    effort: None,
                    ablate: (i == 0).then_some(true),
                    loras: (i == 0).then(|| ChatLoras { model: model("old", "first"), list: vec![] }),
                    updated: 0,
                });
            }
        })
        .unwrap();
        s.save_pin(&pin("new"), Some("old")).unwrap();
        drop(s);

        let vault = Vault::unlock(Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap();
        let reopened = Store::open(vault).unwrap();
        let st = reopened.state();
        assert_eq!(st.hosts.len(), 1);
        assert_eq!(st.hosts[0].fingerprint, "new");
        assert!(st.settings.ablation_off.contains(&model("new", "first")));
        assert!(!st.settings.ablation_off.contains(&model("other", "first")));
        assert_eq!(st.chats[0].ablate, Some(true));
        assert_eq!(st.chats[1].ablate, None);
        assert_eq!(st.chats[0].loras.as_ref().map(|l| &l.model), Some(&model("new", "first")));
        assert_eq!(st.settings.tasks["conversation"], model("new", "default"));
        assert_eq!(st.chats[0].model, Some(model("new", "first")));
        assert_eq!(st.chats[1].model, Some(model("new", "second")));
        assert_eq!(st.chats[2].model, Some(model("other", "first")));
        assert_eq!(st.chats[3].model, None);
    }

    #[test]
    fn files_round_trip_and_move() {
        let (_d, s) = store();
        s.write_file("src/a.rs", b"fn a() {}").unwrap();
        s.write_file("src/b.rs", b"fn b() {}").unwrap();
        assert!(s.write_file("src", b"x").is_err(), "a file over a folder");
        assert!(s.write_file("src/a.rs/x", b"x").is_err(), "a folder over a file");
        assert!(s.write_file("../x", b"x").is_err());
        assert!(s.write_file("/etc/x", b"x").is_err());
        s.rename("src", "lib").unwrap();
        assert_eq!(&*s.read_file("lib/a.rs").unwrap(), b"fn a() {}");
        assert!(s.rename("lib", "lib/inner").is_err());
        assert_eq!(s.list("lib").len(), 2);
        assert_eq!(s.delete("lib").unwrap(), 2);
        assert!(s.list("").is_empty());
    }

    /// Two image jobs that end in the same second each keep their picture.
    #[test]
    fn pictures_saved_at_once_never_share_a_name() {
        let (_d, s) = store();
        let names: BTreeSet<String> = std::thread::scope(|t| {
            let jobs: Vec<_> = (0..8u8)
                .map(|i| {
                    (
                        i,
                        t.spawn({
                            let s = &s;
                            move || s.write_new_file("images/x.png", &[i]).unwrap()
                        }),
                    )
                })
                .collect();
            jobs.into_iter()
                .map(|(i, j)| {
                    let p = j.join().unwrap();
                    assert_eq!(s.read_file(&p).unwrap()[..], [i]);
                    p
                })
                .collect()
        });
        assert_eq!(names.len(), 8);
        assert!(names.contains("images/x.png") && names.contains("images/x-2.png"));
    }

    /// A full disk can't save the index: what fails changes nothing and
    /// leaves nothing behind, and Delete still removes the data.
    #[test]
    fn a_change_that_cant_be_saved_leaves_the_files_as_they_were() {
        let (dir, s) = store();
        s.write_file("a", b"a").unwrap();
        s.write_file("b", b"b").unwrap();
        // A folder in the index's place refuses every save.
        let sealed = dir.path().join(".lyrica-local");
        std::fs::remove_file(sealed.join("state")).unwrap();
        std::fs::create_dir(sealed.join("state")).unwrap();
        let blobs = || std::fs::read_dir(sealed.join("files")).unwrap().count();
        assert!(s.rename("a", "c").is_err());
        assert!(s.write_file("a", b"new").is_err());
        assert!(s.write_new_file("d", b"d").is_err());
        assert!(s.apply_run("", &["b".into()], &[("a".to_string(), RunFile::default())].into()).is_err());
        assert_eq!(s.list("").iter().map(|(p, _)| p.as_str()).collect::<Vec<_>>(), ["a", "b"]);
        assert_eq!((&*s.read_file("a").unwrap() as &[u8], blobs()), (&b"a"[..], 2));
        assert!(s.delete("a").unwrap_err().to_string().starts_with("Deleted, but"));
        assert_eq!((s.list("").len(), blobs()), (1, 1));
        assert!(std::fs::read_dir(&sealed).unwrap().flatten().all(|e| !e.file_name().to_string_lossy().ends_with(".tmp")));
    }

    /// A crash part way through an import leaves nothing behind once the
    /// store opens again, and what the index names stays; so do two files
    /// and a folder an older version let share one path.
    #[test]
    fn opening_removes_what_a_crash_left_and_keeps_every_file() {
        let (dir, s) = store();
        s.write_file("src/a.rs", b"a").unwrap();
        let (blob, size) = s.vault.write_blob(&b"clash"[..]).unwrap();
        s.update(|st| st.files.insert("src".into(), FileEntry { blob, size, modified: 0, pixels: None, exec: false })).unwrap();
        // Sealed, but the crash came before it had a name; and one cut short.
        s.vault.write_blob(&b"lost"[..]).unwrap();
        let files = dir.path().join(".lyrica-local/files");
        std::fs::write(files.join("0123.tmp"), b"half").unwrap();
        drop(s);
        let open = || Store::open(Vault::unlock(Vault::folder(dir.path()).unwrap(), "correct horse battery").unwrap()).unwrap();
        let s = open();
        assert_eq!(std::fs::read_dir(&files).unwrap().count(), 2);
        assert_eq!(&*s.read_file("src-2").unwrap(), b"clash");
        assert_eq!(&*s.read_file("src/a.rs").unwrap(), b"a");
        drop(s);
        // Without its index, the store's files are left alone.
        std::fs::rename(dir.path().join(".lyrica-local/state"), dir.path().join("state")).unwrap();
        open();
        assert_eq!(std::fs::read_dir(&files).unwrap().count(), 2);
    }

    /// A file never takes a folder's path, nor a folder another's: deleting
    /// the one would delete the other's files.
    #[test]
    fn renaming_onto_a_taken_name_is_refused_and_changes_nothing() {
        let (_d, s) = store();
        s.write_file("src/a.rs", b"a").unwrap();
        s.write_file("lib/b.rs", b"b").unwrap();
        s.write_file("notes", b"n").unwrap();
        s.make_folder("empty").unwrap();
        for (from, to) in [("notes", "src"), ("notes", "empty"), ("lib", "src"), ("empty", "src"), ("lib", "notes"), ("lib", "notes/lib")] {
            assert!(s.rename(from, to).is_err(), "{from} to {to}");
        }
        assert!(s.write_file("empty", b"x").is_err(), "a file over an empty folder");
        let paths: Vec<_> = s.list("").into_iter().map(|(p, _)| p).collect();
        assert_eq!(paths, ["lib/b.rs", "notes", "src/a.rs"]);
        s.rename("notes", "src/notes").unwrap();
        assert_eq!(s.delete("src/notes").unwrap(), 1);
        assert_eq!(s.list("src").len(), 1);
    }
}
