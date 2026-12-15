//! Lyrica Local: a native client for Lyrica model hosts that keeps every
//! chat and file sealed in its own folder (local/README.md).

mod agent;
mod host;
mod icons;
mod pairing;
mod sandbox;
mod state;
mod store;
mod theme;
mod tls;
mod tools;
mod ui;

use std::path::PathBuf;

/// The binary's folder: the AppImage's when run as one.
fn folder() -> anyhow::Result<PathBuf> {
    let exe = match std::env::var_os("APPIMAGE") {
        Some(p) => PathBuf::from(p),
        None => std::env::current_exe()?,
    };
    Ok(exe.canonicalize()?.parent().ok_or_else(|| anyhow::anyhow!("No folder"))?.to_path_buf())
}

fn main() {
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
    // No core dumps, and a panic names only where it happened, never what
    // was being shown.
    let _ = rustix::process::setrlimit(rustix::process::Resource::Core, rustix::process::Rlimit { current: Some(0), maximum: Some(0) });
    std::panic::set_hook(Box::new(|info| {
        let at = info.location().map(|l| format!("{}:{}", l.file(), l.line())).unwrap_or_default();
        eprintln!("Lyrica Local stopped on an internal error at {at}.");
    }));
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
    let landlock_off = std::env::args().any(|a| a == "--no-landlock");
    if !landlock_off {
        if let Err(e) = sandbox::confine_app(&folder) {
            eprintln!("{e} Start with --no-landlock to run without folder confinement.");
            std::process::exit(1);
        }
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
