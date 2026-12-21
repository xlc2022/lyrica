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
pub fn read(path: &str) -> Result<Vec<(String, Vec<u8>)>> {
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
    let mut out = Vec::new();
    let mut total = 0u64;
    walk(fd, &name, &mut out, &mut total, only_mine)?;
    Ok(out)
}

/// Opens `path` read only, refusing a link on any part of it, and
/// without blocking on a pipe or device.
fn open_unlinked<P: rustix::path::Arg>(dir: impl AsFd, path: P, extra: ResolveFlags) -> std::io::Result<OwnedFd> {
    let flags = OFlags::RDONLY | OFlags::CLOEXEC | OFlags::NOFOLLOW | OFlags::NONBLOCK | OFlags::NOCTTY;
    let resolve = ResolveFlags::NO_SYMLINKS | ResolveFlags::NO_MAGICLINKS | extra;
    Ok(openat2(dir, path, flags, Mode::empty(), resolve)?)
}

fn walk(fd: OwnedFd, name: &str, out: &mut Vec<(String, Vec<u8>)>, total: &mut u64, only_mine: Option<u32>) -> Result<()> {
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
                walk(child, &format!("{name}/{}", n.to_string_lossy()), out, total, only_mine)?;
            }
        }
        FileType::RegularFile => {
            if out.len() >= MAX_FILES {
                bail!("A drop takes at most {MAX_FILES} files.");
            }
            let len = st.st_size.max(0) as u64;
            *total += len;
            if *total > MAX_BYTES {
                bail!("A drop takes at most 2 GiB.");
            }
            let mut data = Vec::with_capacity(len as usize);
            // Read no more than it said it held, should it grow meanwhile.
            std::fs::File::from(fd).take(len).read_to_end(&mut data)?;
            out.push((name.to_string(), data));
        }
        _ => {}
    }
    Ok(())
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
        let got = read(dir.join("photos").to_str().unwrap()).unwrap();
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
