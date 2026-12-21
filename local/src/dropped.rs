//! Files dropped on the window from outside the app's folder
//! (local/README.md, "Dropped files"). Landlock keeps the app to its own
//! folder, so the helper started before confinement reads them. The
//! helper isn't confined, so its guard lives here, in the helper: only
//! where a person keeps their own files, nothing hidden, regular files
//! only, no link anywhere once the path is checked, and caps on count and
//! size.

use std::ffi::CString;
use std::io::Read;
use std::os::fd::{AsFd, OwnedFd};
use std::path::{Component, Path, PathBuf};

use anyhow::{Result, bail};
use rustix::fs::{CWD, Dir, FileType, Mode, OFlags, ResolveFlags, fstat, openat2};

/// At most this many files from one drop.
pub const MAX_FILES: usize = 1000;
/// At most this many bytes from one drop, all files together.
pub const MAX_BYTES: u64 = 2 << 30;

/// The folders a dropped path may come from, after its links are resolved.
fn roots() -> Vec<PathBuf> {
    let mut v: Vec<PathBuf> = ["/media", "/mnt", "/run/media", "/tmp"].iter().map(PathBuf::from).collect();
    if let Some(home) = std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.is_absolute() && h != Path::new("/")) {
        v.push(home);
    }
    v.iter().filter_map(|r| r.canonicalize().ok()).collect()
}

/// Why `path` (already resolved) can't be read, if it can't.
pub fn refused(path: &Path, roots: &[PathBuf]) -> Option<&'static str> {
    let Some(root) = roots.iter().find(|r| path.starts_with(r) && path != r.as_path()) else {
        return Some("Only files in the home folder, /media, /mnt or /tmp can be dropped.");
    };
    let rel = path.strip_prefix(root).unwrap_or(path);
    let hidden = rel.components().any(|c| matches!(c, Component::Normal(n) if n.to_string_lossy().starts_with('.')));
    if hidden {
        return Some("Hidden files and folders can't be dropped.");
    }
    None
}

/// The files at a dropped path, named from the dropped item down
/// (`photos/a.png` for a dropped folder `photos`). Runs in the helper.
///
/// The app asks for the path and can change the folders on it, so the
/// checked path is opened once with no link anywhere on it, and from
/// then on everything is read through that handle, never by path again.
///
/// Each file goes to `emit` as it is read: its name, its length and a
/// reader of exactly that many bytes, so a drop is never held in memory
/// whole (it was copied three times over the helper's pipe).
pub fn read(path: &str, emit: &mut Emit) -> Result<()> {
    let p = Path::new(path);
    if !p.is_absolute() {
        bail!("Not a dropped path.");
    }
    let real = p.canonicalize()?;
    if let Some(why) = refused(&real, &roots()) {
        bail!("{why}");
    }
    let fd = open_unlinked(CWD, &real, ResolveFlags::empty())?;
    // /tmp is shared by every account: only the user's own files from there.
    let only_mine = real.starts_with("/tmp").then(|| rustix::process::getuid().as_raw());
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let (mut count, mut total) = (0usize, 0u64);
    walk(fd, &name, emit, &mut count, &mut total, only_mine)
}

/// Where each dropped file goes: its name, length and contents.
pub type Emit<'a> = dyn FnMut(&str, u64, &mut dyn Read) -> Result<()> + 'a;

/// Opens `path` read only, refusing a link on any part of it, and
/// without blocking on a pipe or device.
fn open_unlinked<P: rustix::path::Arg>(dir: impl AsFd, path: P, extra: ResolveFlags) -> std::io::Result<OwnedFd> {
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::NOCTTY;
    let resolve = ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS | extra;
    Ok(openat2(dir, path, flags, Mode::empty(), resolve)?)
}

fn walk(fd: OwnedFd, name: &str, emit: &mut Emit, count: &mut usize, total: &mut u64, only_mine: Option<u32>) -> Result<()> {
    let st = fstat(&fd)?;
    if only_mine.is_some_and(|uid| st.st_uid != uid) {
        bail!("Only your own files in /tmp can be dropped.");
    }
    match FileType::from_raw_mode(st.st_mode) {
        FileType::Directory => {
            let mut names: Vec<CString> = Vec::new();
            for e in Dir::read_from(&fd)? {
                let n = e?.file_name().to_owned();
                if !n.to_bytes().starts_with(b".") {
                    names.push(n);
                }
            }
            names.sort();
            for n in names {
                // A link inside the folder is skipped, never followed.
                let child = match open_unlinked(&fd, n.as_c_str(), ResolveFlags::BENEATH) {
                    Ok(c) => c,
                    Err(e) if e.raw_os_error() == Some(rustix::io::Errno::LOOP.raw_os_error()) => continue,
                    Err(e) => return Err(e.into()),
                };
                walk(child, &format!("{name}/{}", n.to_string_lossy()), emit, count, total, only_mine)?;
            }
        }
        FileType::RegularFile => {
            if *count >= MAX_FILES {
                bail!("A drop takes at most {MAX_FILES} files.");
            }
            *count += 1;
            let len = st.st_size.max(0) as u64;
            *total += len;
            if *total > MAX_BYTES {
                bail!("A drop takes at most 2 GiB.");
            }
            // Exactly the length it said it held: no more should it grow
            // meanwhile, and a file that shrank is an error.
            let mut r = Exact(std::fs::File::from(fd).take(len), len);
            emit(name, len, &mut r)?;
        }
        _ => {}
    }
    Ok(())
}

/// A reader that fails if its source ends before `len` bytes.
struct Exact<R>(R, u64);
impl<R: Read> Read for Exact<R> {
    fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
        let n = self.0.read(buf)?;
        if n == 0 && self.1 > 0 && !buf.is_empty() {
            return Err(std::io::Error::new(std::io::ErrorKind::UnexpectedEof, "A dropped file got shorter while it was read."));
        }
        self.1 -= n as u64;
        Ok(n)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_a_persons_own_visible_files_pass() {
        let roots = vec![PathBuf::from("/home/ada"), PathBuf::from("/tmp")];
        assert_eq!(refused(Path::new("/home/ada/Pictures/cat.png"), &roots), None);
        assert_eq!(refused(Path::new("/tmp/scan.jpg"), &roots), None);
        assert!(refused(Path::new("/home/ada/.ssh/id_ed25519"), &roots).is_some());
        assert!(refused(Path::new("/home/ada/work/.git/config"), &roots).is_some());
        assert!(refused(Path::new("/home/ada"), &roots).is_some());
        assert!(refused(Path::new("/etc/passwd"), &roots).is_some());
        assert!(refused(Path::new("/proc/self/environ"), &roots).is_some());
        assert!(refused(Path::new("/home/adam/x.png"), &roots).is_some());
    }

    #[test]
    fn a_folder_is_read_without_links_or_hidden_files() {
        let dir = std::env::temp_dir().join(format!("lyrica-drop-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("photos/inner")).unwrap();
        std::fs::write(dir.join("photos/a.png"), b"a").unwrap();
        std::fs::write(dir.join("photos/inner/b.png"), b"bb").unwrap();
        std::fs::write(dir.join("photos/.hidden"), b"no").unwrap();
        std::os::unix::fs::symlink("/etc/hostname", dir.join("photos/link")).unwrap();
        let mut got: Vec<(String, Vec<u8>)> = Vec::new();
        read(dir.join("photos").to_str().unwrap(), &mut |n, _, r| {
            let mut d = Vec::new();
            r.read_to_end(&mut d)?;
            got.push((n.to_string(), d));
            Ok(())
        })
        .unwrap();
        let names: Vec<_> = got.iter().map(|(n, d)| (n.as_str(), d.len())).collect();
        assert_eq!(names, [("photos/a.png", 1), ("photos/inner/b.png", 2)]);
        std::fs::remove_dir_all(&dir).unwrap();
    }

    #[test]
    fn a_link_swapped_in_after_the_check_is_refused() {
        // The state a swap leaves: a middle part of the checked path is now a link.
        let dir = tempfile::Builder::new().prefix("lyrica-drop-").tempdir_in("/tmp").unwrap();
        std::fs::create_dir(dir.path().join("real")).unwrap();
        std::fs::write(dir.path().join("real/file"), b"secret").unwrap();
        std::os::unix::fs::symlink(dir.path().join("real"), dir.path().join("link")).unwrap();
        let err = open_unlinked(CWD, dir.path().join("link/file"), ResolveFlags::empty()).unwrap_err();
        assert_eq!(err.raw_os_error(), Some(rustix::io::Errno::LOOP.raw_os_error()));
        assert!(open_unlinked(CWD, dir.path().join("real/file"), ResolveFlags::empty()).is_ok());
    }
}
