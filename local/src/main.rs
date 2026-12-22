//! Lyrica Local: a native client for Lyrica model hosts that keeps every
//! chat and file sealed in its own folder (local/README.md).

mod agent;
mod dropped;
mod host;
mod icons;
mod pairing;
mod repair;
mod sandbox;
mod shared;
mod slots;
mod speak;
mod state;
mod store;
mod theme;
mod tls;
mod tools;
mod ui;

use std::path::PathBuf;

/// The binary's folder: the AppImage's when run as one. A program started
/// from another AppImage has that one's `APPIMAGE` too, so it counts only
/// when this binary runs from the folder it was mounted at (`APPDIR`).
fn folder() -> anyhow::Result<PathBuf> {
    let exe = std::env::current_exe()?.canonicalize()?;
    let mounted = std::env::var_os("APPDIR").and_then(|d| PathBuf::from(d).canonicalize().ok()).is_some_and(|d| exe.starts_with(d));
    let exe = std::env::var_os("APPIMAGE").filter(|_| mounted).map_or(exe, PathBuf::from);
    Ok(exe.canonicalize()?.parent().ok_or_else(|| anyhow::anyhow!("No folder"))?.to_path_buf())
}

static SOUND_COOKIE: std::sync::OnceLock<Option<zeroize::Zeroizing<Vec<u8>>>> = std::sync::OnceLock::new();

/// The sound server's cookie, read before confinement (none on PipeWire).
pub fn sound_cookie() -> Option<Vec<u8>> {
    SOUND_COOKIE.get().and_then(|c| c.as_ref()).map(|c| c.to_vec())
}

/// Reads the sound server's cookie, as `main` does before confinement.
fn read_sound_cookie() {
    let _ = SOUND_COOKIE.set(pulseaudio::cookie_path_from_env().and_then(|p| std::fs::read(p).ok()).map(zeroize::Zeroizing::new));
}

fn main() {
    // No core dumps, and a panic names only where it happened, never what
    // was being shown. First, so the command helper has both too.
    let _ = rustix::process::setrlimit(rustix::process::Resource::Core, rustix::process::Rlimit { current: Some(0), maximum: Some(0) });
    std::panic::set_hook(Box::new(|info| {
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        eprintln!("Lyrica Local stopped on an internal error at {at}.");
    }));
    if let Some(mode) = std::env::args().nth(1).filter(|a| a.starts_with("--sandbox-")) {
        #[cfg(debug_assertions)]
        if mode == "--sandbox-selftest" {
            let outside = std::env::args().nth(2).unwrap_or_default();
            match sandbox::selftest(&outside) {
                Ok(()) => std::process::exit(0),
                Err(e) => {
                    eprintln!("{e}");
                    std::process::exit(1)
                }
            }
        }
        sandbox::helper_main(&mode);
    }
    let folder = match folder() {
        Ok(f) => f,
        Err(e) => {
            eprintln!("The app's folder can't be found: {e}");
            std::process::exit(1)
        }
    };
    // Nothing outside the folder: no shader caches in the home folder.
    // SAFETY: no other thread exists yet.
    unsafe {
        std::env::set_var("MESA_SHADER_CACHE_DISABLE", "true");
        std::env::set_var("__GL_SHADER_DISK_CACHE", "0");
    }
    if let Err(e) = sandbox::start_runner() {
        eprintln!("{e}");
    }
    // Other processes of the user can't read this one's memory (the key,
    // decrypted text) through ptrace or /proc.
    let _ = rustix::process::set_dumpable_behavior(rustix::process::DumpableBehavior::NotDumpable);
    // The sound server's cookie lives in the home folder, which the app
    // can't read once confined: read it now, keep it in memory.
    read_sound_cookie();
    let landlock_off = std::env::args().any(|a| a == "--no-landlock");
    if !landlock_off && let Err(e) = sandbox::confine_app(&folder) {
        eprintln!("{e} Start with --no-landlock to run without folder confinement.");
        std::process::exit(1);
    }
    let options = eframe::NativeOptions {
        viewport: egui::ViewportBuilder::default()
            .with_title("Lyrica Local")
            .with_inner_size([1280.0, 800.0])
            .with_min_inner_size([900.0, 560.0]),
        persist_window: false,
        ..Default::default()
    };
    let r = eframe::run_native("Lyrica Local", options, Box::new(move |cc| Ok(Box::new(ui::App::new(cc, folder, landlock_off)))));
    if let Err(e) = r {
        eprintln!("The window couldn't open: {e}");
        std::process::exit(1);
    }
}
