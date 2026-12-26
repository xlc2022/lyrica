//! The sealed store in `<binary folder>/.lyrica-local/` (local/README.md,
//! "The folder"). Everything in it but `store` (the
//! salt and the sealed data key) is sealed with XChaCha20-Poly1305 under one
//! random data key; the passphrase only seals that key, through Argon2id.

use std::io::{Read, Write};
use std::sync::{Mutex, MutexGuard};

use anyhow::{Context, Result, anyhow, bail};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as B64;
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use chacha20poly1305::aead::{Aead, KeyInit, Payload};
use chacha20poly1305::{XChaCha20Poly1305, XNonce};
use serde::{Deserialize, Serialize, de::DeserializeOwned};
use zeroize::Zeroizing;

pub const STORE_DIR: &str = ".lyrica-local";
/// Plain bytes per sealed file chunk.
pub const CHUNK: usize = 64 * 1024;
const NONCE: usize = 24;
const TAG: usize = 16;
const SEALED_CHUNK: usize = NONCE + CHUNK + TAG;

/// Argon2id costs: RFC 9106 §4's second recommended option (64 MiB, 3
/// passes, 4 lanes), above OWASP's minimum (19 MiB, 2 passes, 1 lane).
#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Debug)]
pub struct Kdf {
    pub m: u32,
    pub t: u32,
    pub p: u32,
}
pub const KDF: Kdf = Kdf { m: 64 * 1024, t: 3, p: 4 };

#[derive(Serialize, Deserialize)]
struct Header {
    v: u32,
    kdf: Kdf,
    salt: String,
    wrapped: String,
}

type Key = Zeroizing<[u8; 32]>;

fn derive(pass: &str, salt: &[u8], kdf: Kdf) -> Result<Key> {
    // A changed header can't make every start allocate without bound.
    anyhow::ensure!(kdf.m <= 1 << 20 && kdf.t <= 16 && kdf.p <= 16, "The store's header asks for more than the app allows.");
    let params = argon2::Params::new(kdf.m, kdf.t, kdf.p, Some(32)).map_err(|e| anyhow!("{e}"))?;
    let argon = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params);
    let mut out = Zeroizing::new([0u8; 32]);
    argon.hash_password_into(pass.as_bytes(), salt, out.as_mut()).map_err(|e| anyhow!("{e}"))?;
    Ok(out)
}

fn seal(key: &[u8; 32], ad: &str, plain: &[u8]) -> Vec<u8> {
    let cipher = XChaCha20Poly1305::new(key.into());
    let mut nonce = [0u8; NONCE];
    rand::fill(&mut nonce);
    let ct = cipher
        .encrypt(&XNonce::from(nonce), Payload { msg: plain, aad: ad.as_bytes() })
        .expect("XChaCha20-Poly1305 seals any length this store writes");
    let mut out = Vec::with_capacity(NONCE + ct.len());
    out.extend_from_slice(&nonce);
    out.extend_from_slice(&ct);
    out
}

fn open(key: &[u8; 32], ad: &str, sealed: &[u8]) -> Result<Zeroizing<Vec<u8>>> {
    if sealed.len() < NONCE + TAG {
        bail!("A sealed record is cut short.");
    }
    let cipher = XChaCha20Poly1305::new(key.into());
    let plain = cipher
        .decrypt(
            &XNonce::try_from(&sealed[..NONCE]).map_err(|_| anyhow::anyhow!("short record"))?,
            Payload { msg: &sealed[NONCE..], aad: ad.as_bytes() },
        )
        .map_err(|_| anyhow!("A sealed record doesn't open: damaged or moved."))?;
    Ok(Zeroizing::new(plain))
}

fn random_id() -> String {
    let mut b = [0u8; 16];
    rand::fill(&mut b);
    b.iter().map(|x| format!("{x:02x}")).collect()
}

/// Opens a new file only its owner can read (0600), whatever the umask:
/// the store's files, and plain copies the app writes out.
pub fn create_private(dir: &Dir, name: impl AsRef<std::path::Path>) -> std::io::Result<cap_std::fs::File> {
    use cap_std::fs::OpenOptionsExt;
    dir.open_with(name, cap_std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600))
}

/// Makes `name` in `dir` a folder only its owner can open (0700), or
/// tightens it if it is there already.
fn private_dir(dir: &Dir, name: &str) -> Result<()> {
    use cap_std::fs::{DirBuilderExt, PermissionsExt};
    if dir.exists(name) {
        dir.set_permissions(name, cap_std::fs::Permissions::from_mode(0o700))?;
    } else {
        dir.create_dir_with(name, cap_std::fs::DirBuilder::new().mode(0o700))?;
    }
    Ok(())
}

/// Writes `bytes` as `name` in `dir` through a temporary name and a rename,
/// so a crash leaves the old file or the new one; the folder is synced so
/// the rename itself survives a power cut.
fn write_atomic(dir: &Dir, name: &str, bytes: &[u8]) -> Result<()> {
    let tmp = format!("{name}.{}.tmp", random_id());
    let r = create_private(dir, &tmp)
        .and_then(|mut f| f.write_all(bytes).and_then(|()| f.sync_all()))
        .and_then(|()| dir.rename(&tmp, dir, name));
    if let Err(e) = r {
        // Left there, it would hold the space a full disk needs.
        let _ = dir.remove_file(&tmp);
        return Err(e.into());
    }
    // The new file is in place: a failed sync here must not read as "not
    // written", or a caller would undo a change that the disk now holds.
    let _ = dir.open(".").and_then(|d| d.sync_all());
    Ok(())
}

/// How many whole `u32 length || sealed` frames a chat file holds, at most
/// `keep`, and where they end, by seeking from length to length. A frame an
/// append left unfinished (a crash, a power cut) isn't counted.
fn frames(f: &mut cap_std::fs::File, keep: usize) -> Result<(usize, u64)> {
    use std::io::{Seek, SeekFrom};
    let end = f.metadata()?.len();
    let (mut at, mut n) = (0u64, 0usize);
    let mut len = [0u8; 4];
    while n < keep && at + 4 <= end {
        f.seek(SeekFrom::Start(at))?;
        f.read_exact(&mut len)?;
        let next = at + 4 + u64::from(u32::from_le_bytes(len));
        if next > end {
            break;
        }
        at = next;
        n += 1;
    }
    Ok((n, at))
}

/// Takes the store for this window, until the file returned is closed: a
/// second one would write its own older state over the first's.
fn lock(dir: &Dir) -> Result<cap_std::fs::File> {
    use rustix::fs::{FlockOperation, flock};
    let held = dir.open(".")?;
    // Work this window's Lock left running still holds the store for a moment.
    let until = std::time::Instant::now() + std::time::Duration::from_secs(2);
    let mut got = flock(&held, FlockOperation::NonBlockingLockExclusive);
    while got == Err(rustix::io::Errno::WOULDBLOCK) && std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_millis(50));
        got = flock(&held, FlockOperation::NonBlockingLockExclusive);
    }
    match got {
        Ok(()) => Ok(held),
        Err(rustix::io::Errno::WOULDBLOCK) => {
            bail!("Lyrica Local is already open for this folder. Close the other window, or choose another folder.")
        }
        Err(e) => Err(e).context("This disk can't keep a second window out. Choose a folder on a local disk."),
    }
}

/// An open store: its folder and the data key.
pub struct Vault {
    dir: Dir,
    key: Key,
    /// One change to the chat files at a time: a record is sealed for the
    /// place it was counted to have.
    chats: Mutex<()>,
    _lock: cap_std::fs::File,
}

impl Vault {
    /// `.lyrica-local` inside `folder`, made if missing.
    pub fn folder(folder: &std::path::Path) -> Result<Dir> {
        let parent = Dir::open_ambient_dir(folder, ambient_authority()).context("The app's folder can't be opened.")?;
        // Only the user may open the store: not even its size, file count
        // or times show to another account (a store made before this is
        // tightened here).
        private_dir(&parent, STORE_DIR)?;
        let dir = parent.open_dir(STORE_DIR)?;
        for sub in ["chats", "files"] {
            private_dir(&dir, sub)?;
        }
        Ok(dir)
    }

    pub fn exists(dir: &Dir) -> bool {
        dir.exists("store")
    }

    pub fn create(dir: Dir, pass: &str) -> Result<Self> {
        let held = lock(&dir)?;
        if Self::exists(&dir) {
            bail!("A store is already here.");
        }
        check_new(pass)?;
        let mut key = Zeroizing::new([0u8; 32]);
        rand::fill(key.as_mut());
        let vault = Self { dir, key, chats: Mutex::new(()), _lock: held };
        vault.wrap(pass)?;
        Ok(vault)
    }

    pub fn unlock(dir: Dir, pass: &str) -> Result<Self> {
        let held = lock(&dir)?;
        let key = Self::unwrap(&dir, pass)?;
        Ok(Self { dir, key, chats: Mutex::new(()), _lock: held })
    }

    /// The data key, unsealed by the passphrase.
    fn unwrap(dir: &Dir, pass: &str) -> Result<Key> {
        let header: Header = serde_json::from_slice(&dir.read("store").context("No store here.")?)?;
        if header.v != 1 {
            bail!("A store from a newer version.");
        }
        let salt = B64.decode(header.salt)?;
        let wrapped = B64.decode(header.wrapped)?;
        let kek = derive(pass, &salt, header.kdf)?;
        let raw = open(&kek, "lyrica-local/store", &wrapped).map_err(|_| anyhow!("Wrong passphrase."))?;
        let key: [u8; 32] = raw.as_slice().try_into().map_err(|_| anyhow!("A damaged store."))?;
        Ok(Zeroizing::new(key))
    }

    /// Seals the same data key under `new`, with a new salt, in one rename.
    pub fn change_passphrase(&self, current: &str, new: &str) -> Result<()> {
        if Self::unwrap(&self.dir, current)?.as_ref() != self.key.as_ref() {
            bail!("Wrong passphrase.");
        }
        check_new(new)?;
        self.wrap(new)
    }

    fn wrap(&self, pass: &str) -> Result<()> {
        let mut salt = [0u8; 16];
        rand::fill(&mut salt);
        let kek = derive(pass, &salt, KDF)?;
        let header =
            Header { v: 1, kdf: KDF, salt: B64.encode(salt), wrapped: B64.encode(seal(&kek, "lyrica-local/store", self.key.as_ref())) };
        write_atomic(&self.dir, "store", &serde_json::to_vec(&header)?)
    }

    // ---- The state document: settings, identity, hosts, chat list, file index.

    pub fn read_state<T: DeserializeOwned + Default>(&self) -> Result<T> {
        if !self.dir.exists("state") {
            return Ok(T::default());
        }
        let plain = open(&self.key, "lyrica-local/state", &self.dir.read("state")?)?;
        Ok(serde_json::from_slice(&plain)?)
    }

    pub fn write_state<T: Serialize>(&self, state: &T) -> Result<()> {
        let plain = Zeroizing::new(serde_json::to_vec(state)?);
        write_atomic(&self.dir, "state", &seal(&self.key, "lyrica-local/state", &plain))
    }

    // ---- Chats: one append-only file of sealed records each.

    pub fn new_id() -> String {
        random_id()
    }

    fn chat_name(id: &str) -> Result<String> {
        if id.len() != 32 || !id.bytes().all(|b| b.is_ascii_hexdigit()) {
            bail!("Not a chat or file id.");
        }
        Ok(id.to_string())
    }

    fn chats(&self) -> MutexGuard<'_, ()> {
        self.chats.lock().unwrap_or_else(|p| p.into_inner())
    }

    pub fn append_chat<T: Serialize>(&self, id: &str, record: &T) -> Result<()> {
        let _one = self.chats();
        let chats = self.dir.open_dir("chats")?;
        let name = Self::chat_name(id)?;
        let mut f = {
            use cap_std::fs::OpenOptionsExt;
            chats.open_with(&name, cap_std::fs::OpenOptions::new().read(true).create(true).append(true).mode(0o600))?
        };
        // The record's place: counted from the frames' lengths, nothing
        // opened (each append used to open the whole chat).
        let (seq, end) = frames(&mut f, usize::MAX)?;
        if f.metadata()?.len() > end {
            f.set_len(end)?;
        }
        let plain = Zeroizing::new(serde_json::to_vec(record)?);
        let sealed = seal(&self.key, &format!("chat:{id}:{seq}"), &plain);
        let mut frame = (sealed.len() as u32).to_le_bytes().to_vec();
        frame.extend_from_slice(&sealed);
        // A record that didn't fit (a full disk) leaves nothing behind.
        if let Err(e) = f.write_all(&frame).and_then(|()| f.sync_data()) {
            let _ = f.set_len(end);
            return Err(e.into());
        }
        Ok(())
    }

    /// Keeps a chat's first `keep` records and drops the rest (Regenerate,
    /// Edit). Each record stays sealed under its own place, so what is kept
    /// opens as before; the rest is cut from the file's end.
    pub fn truncate_chat(&self, id: &str, keep: usize) -> Result<()> {
        let _one = self.chats();
        let chats = self.dir.open_dir("chats")?;
        let name = Self::chat_name(id)?;
        if !chats.exists(&name) {
            return Ok(());
        }
        let mut f = chats.open_with(&name, cap_std::fs::OpenOptions::new().read(true).write(true))?;
        let (_, end) = frames(&mut f, keep)?;
        f.set_len(end)?;
        f.sync_data()?;
        Ok(())
    }

    fn read_chat_raw(&self, id: &str) -> Result<Vec<Zeroizing<Vec<u8>>>> {
        let _one = self.chats();
        let chats = self.dir.open_dir("chats")?;
        let name = Self::chat_name(id)?;
        if !chats.exists(&name) {
            return Ok(Vec::new());
        }
        let bytes = chats.read(&name)?;
        let (mut at, mut out) = (0usize, Vec::new());
        while let Some(head) = bytes.get(at..at + 4) {
            let len = u32::from_le_bytes(head.try_into()?) as usize;
            // An append cut short: the next one drops it (`frames`).
            let Some(sealed) = bytes.get(at + 4..at + 4 + len) else { break };
            out.push(open(&self.key, &format!("chat:{id}:{}", out.len()), sealed)?);
            at += 4 + len;
        }
        Ok(out)
    }

    pub fn read_chat<T: DeserializeOwned>(&self, id: &str) -> Result<Vec<T>> {
        self.read_chat_raw(id)?.iter().map(|r| Ok(serde_json::from_slice(r)?)).collect()
    }

    /// Whether a chat's file ends in a record that isn't whole. `read_chat` leaves it out, and the next append removes it.
    pub fn cut_short(&self, id: &str) -> Result<bool> {
        let _one = self.chats();
        let chats = self.dir.open_dir("chats")?;
        let name = Self::chat_name(id)?;
        if !chats.exists(&name) {
            return Ok(false);
        }
        let mut f = chats.open(&name)?;
        let (_, end) = frames(&mut f, usize::MAX)?;
        Ok(f.metadata()?.len() > end)
    }

    pub fn delete_chat(&self, id: &str) -> Result<()> {
        let _one = self.chats();
        let chats = self.dir.open_dir("chats")?;
        let name = Self::chat_name(id)?;
        if chats.exists(&name) {
            chats.remove_file(&name)?;
        }
        Ok(())
    }

    // ---- Files: sealed in 64 KiB chunks, each bound to its blob, place and end.

    /// Seals everything `src` yields into a new blob, returning its id and
    /// plain length.
    pub fn write_blob(&self, mut src: impl Read) -> Result<(String, u64)> {
        let files = self.dir.open_dir("files")?;
        let id = random_id();
        let tmp = format!("{id}.tmp");
        let mut out = create_private(&files, &tmp)?;
        // A seal cut short (a read error, Lock) leaves no partial file behind.
        let r = (|| -> Result<u64> {
            let mut buf = Zeroizing::new(vec![0u8; CHUNK]);
            let (mut index, mut total) = (0u64, 0u64);
            let mut filled = read_full(&mut src, &mut buf)?;
            loop {
                let mut next = Zeroizing::new(vec![0u8; CHUNK]);
                let next_filled = if filled == CHUNK { read_full(&mut src, &mut next)? } else { 0 };
                let last = next_filled == 0;
                out.write_all(&seal(&self.key, &chunk_ad(&id, index, last), &buf[..filled]))?;
                total += filled as u64;
                index += 1;
                if last {
                    break;
                }
                buf = next;
                filled = next_filled;
            }
            out.sync_all()?;
            Ok(total)
        })();
        drop(out);
        let total = match r {
            Ok(t) => t,
            Err(e) => {
                let _ = files.remove_file(&tmp);
                return Err(e);
            }
        };
        files.rename(&tmp, &files, &id)?;
        Ok((id, total))
    }

    /// The plain length of a blob, from its size on disk.
    pub fn blob_len(&self, id: &str) -> Result<u64> {
        let sealed = self.dir.open_dir("files")?.metadata(Self::chat_name(id)?)?.len();
        let full = sealed / SEALED_CHUNK as u64;
        let rest = sealed % SEALED_CHUNK as u64;
        Ok(full * CHUNK as u64 + rest.saturating_sub((NONCE + TAG) as u64))
    }

    /// Plain bytes `[offset, offset + len)` of a blob, opening only the
    /// chunks they fall in.
    pub fn read_blob_range(&self, id: &str, offset: u64, len: usize) -> Result<Zeroizing<Vec<u8>>> {
        use std::io::{Seek, SeekFrom};
        let total = self.blob_len(id)?;
        let end = (offset + len as u64).min(total);
        let mut out = Zeroizing::new(Vec::with_capacity((end.saturating_sub(offset)) as usize));
        if total == 0 {
            // An empty blob is still one sealed chunk: a file cut short fails here.
            let mut sealed = vec![0u8; NONCE + TAG];
            self.dir.open_dir("files")?.open(Self::chat_name(id)?)?.read_exact(&mut sealed)?;
            open(&self.key, &chunk_ad(id, 0, true), &sealed)?;
            return Ok(out);
        }
        if offset >= end {
            return Ok(out);
        }
        let last_index = if total == 0 { 0 } else { (total - 1) / CHUNK as u64 };
        let mut f = self.dir.open_dir("files")?.open(Self::chat_name(id)?)?;
        let mut i = offset / CHUNK as u64;
        while i * (CHUNK as u64) < end {
            f.seek(SeekFrom::Start(i * SEALED_CHUNK as u64))?;
            let want = if i == last_index { (total - i * CHUNK as u64) as usize + NONCE + TAG } else { SEALED_CHUNK };
            let mut sealed = vec![0u8; want];
            f.read_exact(&mut sealed)?;
            let plain = open(&self.key, &chunk_ad(id, i, i == last_index), &sealed)?;
            let start = offset.saturating_sub(i * CHUNK as u64) as usize;
            let stop = ((end - i * CHUNK as u64) as usize).min(plain.len());
            out.extend_from_slice(&plain[start..stop]);
            i += 1;
        }
        Ok(out)
    }

    pub fn read_blob(&self, id: &str) -> Result<Zeroizing<Vec<u8>>> {
        let len = self.blob_len(id)?;
        self.read_blob_range(id, 0, len as usize)
    }

    /// Removes what a crash or a power cut left half written: temporary
    /// files, and sealed files that aren't among `named`, the index's.
    /// Without an index (its file is gone) nothing is known to be left over.
    pub fn remove_leftovers(&self, named: &std::collections::HashSet<&str>) {
        if !self.dir.exists("state") {
            return;
        }
        let sweep = |dir: &Dir, gone: &dyn Fn(&str) -> bool| {
            for e in dir.entries().into_iter().flatten().flatten() {
                if let Some(name) = e.file_name().to_str().filter(|n| gone(n)) {
                    let _ = dir.remove_file(name);
                }
            }
        };
        sweep(&self.dir, &|n| n.ends_with(".tmp"));
        if let Ok(files) = self.dir.open_dir("files") {
            sweep(&files, &|n| n.ends_with(".tmp") || (Self::chat_name(n).is_ok() && !named.contains(n)));
        }
    }

    pub fn delete_blob(&self, id: &str) -> Result<()> {
        let files = self.dir.open_dir("files")?;
        let name = Self::chat_name(id)?;
        if files.exists(&name) {
            files.remove_file(&name)?;
        }
        Ok(())
    }
}

fn chunk_ad(id: &str, index: u64, last: bool) -> String {
    format!("file:{id}:{index}:{}", u8::from(last))
}

fn read_full(src: &mut impl Read, buf: &mut [u8]) -> Result<usize> {
    let mut n = 0;
    while n < buf.len() {
        match src.read(&mut buf[n..])? {
            0 => break,
            k => n += k,
        }
    }
    Ok(n)
}

fn check_new(pass: &str) -> Result<()> {
    if pass.is_empty() {
        bail!("Passphrase is empty.");
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp() -> (tempfile::TempDir, Dir) {
        let t = tempfile::tempdir().unwrap();
        let dir = Vault::folder(t.path()).unwrap();
        (t, dir)
    }

    const PASS: &str = "correct horse battery";

    /// Another account on the machine can't open the store, list its
    /// files or read their sizes, whatever the umask; an older, looser
    /// store is tightened when it opens.
    #[test]
    fn only_the_user_can_open_the_store() {
        use std::os::unix::fs::PermissionsExt;
        let t = tempfile::tempdir().unwrap();
        let mode = |p: &std::path::Path| std::fs::metadata(p).unwrap().permissions().mode() & 0o777;
        std::fs::create_dir(t.path().join(STORE_DIR)).unwrap();
        std::fs::set_permissions(t.path().join(STORE_DIR), std::fs::Permissions::from_mode(0o755)).unwrap();
        let v = Vault::create(Vault::folder(t.path()).unwrap(), PASS).unwrap();
        let id = Vault::new_id();
        v.append_chat(&id, &serde_json::json!({ "text": "hi" })).unwrap();
        v.write_state(&serde_json::json!({})).unwrap();
        let (blob, _) = v.write_blob(&b"data"[..]).unwrap();
        let root = t.path().join(STORE_DIR);
        for d in [root.clone(), root.join("chats"), root.join("files")] {
            assert_eq!(mode(&d), 0o700, "{d:?}");
        }
        for f in [
            root.join("store"),
            root.join("state"),
            root.join("chats").join(Vault::chat_name(&id).unwrap()),
            root.join("files").join(&blob),
        ] {
            assert_eq!(mode(&f), 0o600, "{f:?}");
        }
    }

    /// Regenerate and Edit cut a chat back: what is kept still opens, and
    /// what comes after it is sealed in the cut records' places.
    #[test]
    fn a_chat_cut_back_keeps_its_start_and_takes_new_records() {
        let (_t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let id = Vault::new_id();
        for t in ["one", "two", "three"] {
            v.append_chat(&id, &serde_json::json!({ "text": t })).unwrap();
        }
        v.truncate_chat(&id, 1).unwrap();
        v.append_chat(&id, &serde_json::json!({ "text": "two again" })).unwrap();
        let got: Vec<serde_json::Value> = v.read_chat(&id).unwrap();
        assert_eq!(got.iter().map(|r| r["text"].as_str().unwrap()).collect::<Vec<_>>(), ["one", "two again"]);
    }

    #[test]
    fn a_chat_round_trips_and_none_of_its_text_is_on_disk() {
        let (t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let id = Vault::new_id();
        v.append_chat(&id, &serde_json::json!({"text": "the secret recipe for ramen"})).unwrap();
        v.append_chat(&id, &serde_json::json!({"text": "second"})).unwrap();
        v.write_state(&serde_json::json!({"chats": [{"title": "Ramen secrets"}]})).unwrap();
        let got: Vec<serde_json::Value> = v.read_chat(&id).unwrap();
        assert_eq!(got[0]["text"], "the secret recipe for ramen");
        assert_eq!(got.len(), 2);
        for entry in walk(t.path()) {
            let bytes = std::fs::read(&entry).unwrap();
            for needle in [&b"ramen"[..], b"Ramen", b"secret", b"second"] {
                assert!(!bytes.windows(needle.len()).any(|w| w == needle), "{entry:?} holds plain text");
            }
        }
    }

    #[test]
    fn a_wrong_passphrase_fails_and_a_change_keeps_everything() {
        let (t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let id = Vault::new_id();
        v.append_chat(&id, &serde_json::json!({"n": 1})).unwrap();
        let (blob, _) = v.write_blob(&b"file text"[..]).unwrap();
        let reopen = || Vault::folder(t.path()).unwrap();
        v.change_passphrase(PASS, "a brand new passphrase").unwrap();
        assert!(v.change_passphrase("not the one now", "whatever whatever").is_err());
        drop(v);
        assert!(Vault::unlock(reopen(), "wrong passphrase!!").is_err());
        assert!(Vault::unlock(reopen(), PASS).is_err());
        let v2 = Vault::unlock(reopen(), "a brand new passphrase").unwrap();
        assert_eq!(v2.read_chat::<serde_json::Value>(&id).unwrap()[0]["n"], 1);
        assert_eq!(v2.read_blob(&blob).unwrap().as_slice(), b"file text");
    }

    /// A second window on the same folder is refused, so it can't write its
    /// older list of chats and files over the first's.
    #[test]
    fn a_store_opens_in_one_window_at_a_time() {
        let (t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let again = || Vault::unlock(Vault::folder(t.path()).unwrap(), PASS);
        assert!(again().err().unwrap().to_string().contains("already open"));
        drop(v);
        again().unwrap();
    }

    /// A crash or a power cut part way through an append costs that record,
    /// never the chat.
    #[test]
    fn a_chat_whose_last_append_was_cut_short_still_opens_and_grows() {
        let (t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let id = Vault::new_id();
        for n in ["one", "two", "three"] {
            v.append_chat(&id, &serde_json::json!({ "text": n })).unwrap();
        }
        let path = t.path().join(STORE_DIR).join("chats").join(&id);
        let whole = std::fs::read(&path).unwrap();
        let texts = || v.read_chat::<serde_json::Value>(&id).unwrap().iter().map(|r| r["text"].to_string()).collect::<Vec<_>>().join(" ");
        // Inside the last record, then inside its length.
        for cut in [5, 58] {
            std::fs::write(&path, &whole[..whole.len() - cut]).unwrap();
            assert_eq!(texts(), r#""one" "two""#);
            assert!(v.cut_short(&id).unwrap());
            v.append_chat(&id, &serde_json::json!({ "text": "again" })).unwrap();
            assert_eq!(texts(), r#""one" "two" "again""#);
            assert!(!v.cut_short(&id).unwrap());
        }
    }

    /// Two appends at once each get a place of their own.
    #[test]
    fn records_added_at_once_all_open() {
        let (_t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let id = Vault::new_id();
        std::thread::scope(|s| {
            for _ in 0..4 {
                s.spawn(|| (0..10).for_each(|n| v.append_chat(&id, &serde_json::json!({ "n": n })).unwrap()));
            }
        });
        assert_eq!(v.read_chat::<serde_json::Value>(&id).unwrap().len(), 40);
    }

    #[test]
    fn blobs_read_by_range_across_chunks_and_resist_tampering() {
        let (t, dir) = temp();
        let v = Vault::create(dir, PASS).unwrap();
        let data: Vec<u8> = (0..(CHUNK * 2 + 1000)).map(|i| (i % 251) as u8).collect();
        let (id, len) = v.write_blob(&data[..]).unwrap();
        assert_eq!(len, data.len() as u64);
        assert_eq!(v.blob_len(&id).unwrap(), data.len() as u64);
        assert_eq!(v.read_blob(&id).unwrap().as_slice(), &data[..]);
        let mid = v.read_blob_range(&id, CHUNK as u64 - 10, 30).unwrap();
        assert_eq!(mid.as_slice(), &data[CHUNK - 10..CHUNK + 20]);
        let (exact, _) = v.write_blob(&data[..CHUNK]).unwrap();
        assert_eq!(v.read_blob(&exact).unwrap().len(), CHUNK);
        let (empty, _) = v.write_blob(&b""[..]).unwrap();
        assert!(v.read_blob(&empty).unwrap().is_empty());
        // Cutting the last chunk off makes the new last one fail its mark.
        let path = t.path().join(STORE_DIR).join("files").join(&id);
        let bytes = std::fs::read(&path).unwrap();
        std::fs::write(&path, &bytes[..SEALED_CHUNK * 2]).unwrap();
        assert!(v.read_blob(&id).is_err());
        // Any blob cut to nothing fails too, rather than reading as empty.
        std::fs::write(&path, b"").unwrap();
        assert!(v.read_blob(&id).is_err());
        assert!(v.read_blob_range(&id, 0, 0).is_err());
    }

    fn walk(p: &std::path::Path) -> Vec<std::path::PathBuf> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(p).unwrap() {
            let e = e.unwrap().path();
            if e.is_dir() {
                out.extend(walk(&e));
            } else {
                out.push(e);
            }
        }
        out
    }
}
