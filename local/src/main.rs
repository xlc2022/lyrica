mod agent;
mod host;
mod pairing;
mod sandbox;
mod state;
mod store;
mod tls;
mod tools;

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
}
