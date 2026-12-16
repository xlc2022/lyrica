//! Files dropped on the window from outside the app's folder
//! (local/README.md, "Dropped files"). Landlock keeps the app to its own
//! folder, so the helper started before confinement reads them. The
//! helper isn't confined, so its guard lives here, in the helper: only
//! where a person keeps their own files, nothing hidden, regular files
//! only, links never followed inside a folder, and caps on count and size.

use std::io::Read;
use std::path::{Component, Path, PathBuf};

use anyhow::{Result, bail};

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
pub fn read(path: &str) -> Result<Vec<(String, Vec<u8>)>> {
    let p = Path::new(path);
    if !p.is_absolute() {
        bail!("Not a dropped path.");
    }
    let real = p.canonicalize()?;
    if let Some(why) = refused(&real, &roots()) {
        bail!("{why}");
    }
    let name = real.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
    let mut out = Vec::new();
    let mut total = 0u64;
    walk(&real, &name, &mut out, &mut total)?;
    Ok(out)
}

fn walk(p: &Path, name: &str, out: &mut Vec<(String, Vec<u8>)>, total: &mut u64) -> Result<()> {
    // The dropped item itself was resolved; what is inside it is never followed.
    let meta = std::fs::symlink_metadata(p)?;
    if meta.is_dir() {
        let mut entries: Vec<_> = std::fs::read_dir(p)?.filter_map(|e| e.ok()).collect();
        entries.sort_by_key(|e| e.file_name());
        for e in entries {
            let n = e.file_name().to_string_lossy().into_owned();
            if n.starts_with('.') {
                continue;
            }
            walk(&e.path(), &format!("{name}/{n}"), out, total)?;
        }
    } else if meta.is_file() {
        if out.len() >= MAX_FILES {
            bail!("A drop takes at most {MAX_FILES} files.");
        }
        *total += meta.len();
        if *total > MAX_BYTES {
            bail!("A drop takes at most 2 GiB.");
        }
        let mut data = Vec::with_capacity(meta.len() as usize);
        // Read no more than it said it held, should it grow meanwhile.
        std::fs::File::open(p)?.take(meta.len()).read_to_end(&mut data)?;
        out.push((name.to_string(), data));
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
}
