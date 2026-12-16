# Lyrica Local

Lyrica Local is a Linux desktop client for [model hosts](../host/README.md).
It connects directly to a paired host for chat, file editing, image
generation and translation. It keeps chats and imported files in an
encrypted store beside the executable. There is no dependency on
`lyricad`, cloud services, a browser engine or cross-chat memory.

[Install and pair](../docs/guides/local-client.md) ·
[File storage](#the-folder) · [Confinement](#confinement) ·
[Host data](#what-a-host-keeps) · [Development checks](#checks)

## Build and run

```sh
cd local
cargo build --release
mkdir -p ~/lyrica-local
cp target/release/lyrica-local ~/lyrica-local/
~/lyrica-local/lyrica-local
```

The build needs Rust (stable), a C and C++ compiler and CMake (OpenH264
and aws-lc are built from source into the binary). The binary links only
glibc, libgcc and libstdc++, and opens the display libraries at run time:
Wayland or X11 (libxkbcommon, libX11, libXcursor, libXrandr, libXi,
libxcb) and EGL or GL through libglvnd. It reads fonts itself and plays
sound in Rust, so it needs no fontconfig, FreeType or ALSA.

- **Linux 6.7 or later** (Landlock ABI 4, which confines TCP ports). On an
  older kernel the app stops and says so; `--no-landlock` runs it without
  folder confinement, and the window then shows a warning.
- **Commands** (`run`) need unprivileged user namespaces. Where the
  system blocks them (Ubuntu's AppArmor default), `run` is left out of
  the model's tools and Settings says why.
- **NixOS**: turn on `services.lyrica.localClient.enable` (the flake's
  `nixosModules.default`, or `nixosModules.local-client` on a desktop
  without lyricad). It turns on `programs.nix-ld` with exactly the
  libraries above (nix/local-client-module.nix). The binary then runs
  from any folder; a package in `/nix/store` isn't offered, since the
  store is read-only and can't be the app's folder.

First start asks for a passphrase (12 characters or more) and creates
the store; each later start asks for it again. **Settings → Hosts → Pair
host…** pairs with a model host by its address and the pairing code its
dashboard shows (host/PAIRING.md), then **Models** picks a model per task.

## The folder

```
<binary's folder>/
  lyrica-local            the binary (or the AppImage, whose own folder counts)
  .lyrica-local/          the sealed store
    store                 header: format, Argon2id salt and settings, the wrapped key
    state                 sealed: identity key, paired hosts, settings, chat and file index
    chats/<id>            sealed, append-only records, one per message
    files/<blob>          sealed file contents, 64 KiB chunks
  anything else           plain files the user put there, to Import or after Export
```

- **Sealing**: Argon2id (64 MiB, 3 passes, 4 lanes) turns the passphrase
  into a key that unwraps a random store key; every record and chunk is
  XChaCha20-Poly1305 with its own nonce and its path as associated data,
  so a record moved or swapped doesn't open. Changing the passphrase
  rewraps the store key only. Keys are zeroed when the store locks.
- **Nothing in plain text on disk**: no logs of message text, no temp
  files, no window or shader caches (`persist_window` off,
  `MESA_SHADER_CACHE_DISABLE`), core dumps off, and a panic prints only
  where it happened. A file is decrypted into memory only while it's
  shown or sent.
- **Files** are sealed into the store with **Import…** (from plain files
  in the folder, deleting the originals by default and any folders that
  leaves empty) and copied out with **Export…** (a plain copy beside the
  binary, `-2` added to a name that's taken).

## Confinement

- **The app**: Landlock, applied at start, lets the process read and
  write only its folder, read the system's library, font, GPU and
  configuration paths, and open TCP connections only to port 7236 (the
  model hosts). Unix sockets aren't covered, which is how sound reaches
  the desktop's sound server.
- **Commands**: a helper started before Landlock (a confined process
  can't mount) runs each command in new user, mount, network and PID
  namespaces: no network at all, and a root of its own on a tmpfs (the
  system folders bound read-only, a new `/proc`, a few devices, no `/run`
  or home folder, so no outside Unix socket can be reached; no `/dev/tty`
  and a session of its own, so no terminal), with
  `/tmp/work` holding a copy of the files the command works on, Landlock
  again (write only to `/tmp`), 120 s and 64 KiB of output at most.
  When the command ends, anything it left running is killed. Changed and new files
  come back into the store; nothing else does. **Run approval** (Ask or
  Allow) decides whether each command waits for a click.
- `cargo test` runs the sandbox's self-test (`tests/sandbox.rs`): the
  command can't read outside, can't open a TCP connection (to the
  internet or to a host) or reach a Unix socket outside, times out, and
  leaves nothing running.

## Hosts

The client pairs as another client of each host, the same way lyricad
does (host/PAIRING.md): its own identity key, a pinned host key per
host, mutual TLS 1.3 (rustls on aws-lc-rs, X25519MLKEM768 key exchange
preferred). It calls only these routes (host/API.md marks each "Used by
Lyrica Local"):

| Route | For |
|---|---|
| `POST /pair/v1`, `DELETE /pair/v1` | Pairing and unpairing |
| `GET /host/v1/status` | Name, state and version |
| `GET /host/v1/models` | Models with their kind and capabilities |
| `GET /host/v1/recipes?state=confirmed` | Image recipes |
| `POST /v1/chat/completions` | Chats, coding, reading crops, translating lines (streamed) |
| `POST /host/v1/images/create`, `/edit` | Images (JSON with base64) |
| `GET /host/v1/jobs/<token>` | An image job's progress |
| `POST /host/v1/koharu/read`, `/letter` | Image text translation |

### What a host keeps

Nothing of the content on disk: job forms are parsed in memory, ComfyUI's
input and output are on a tmpfs and blanked after each job, and no host
log holds prompt or result text. The host keeps the pairing record (the
client's fingerprint, name, when paired and last seen) and usage counts.
In memory, a model server's prompt caches hold a chat's tokens after a
reply, and Headless Koharu keeps a scan for 15 minutes. The client calls
`POST /host/v1/forget` when a chat is deleted, on Lock and on quit: the
host erases the prompt slots of each llama.cpp model that served the
client and drops its scans (host/API.md, "Forget"). Copies llama.cpp
saved in its RAM prompt cache stay until newer prompts push them out or
the model unloads, and a vLLM model's prefix cache can't be erased; the
model picker's tooltip for a vLLM model says "The host keeps a chat's text in memory after the chat is deleted, until the model unloads." A host without the route answers 404, which the client
ignores. A host's memory can still be swapped to disk if its machine has
unencrypted swap; that is the host operator's to encrypt.

## Inside

| File | What it does |
|---|---|
| `src/main.rs` | Start: the command helper, sound cookie, Landlock, the window |
| `src/store.rs` | The sealed store |
| `src/state.rs` | Settings, hosts, chats and the file index on top of the store |
| `src/tls.rs`, `src/pairing.rs`, `src/host.rs` | Pinned mutual TLS, pairing, the host client |
| `src/agent.rs`, `src/tools.rs` | The chat loop and its tools (list, read, search, write, edit, run, image) |
| `src/sandbox.rs` | Landlock for the app, the command helper and its namespaces |
| `src/theme.rs`, `src/icons.rs` | The web's tokens, fonts and icons |
| `src/ui/` | The window: sidebar, chat, Images, Translate, Files, Settings, the viewer |

The viewer shows text (line numbers, the web's code colours on egui's
highlighter, Ctrl-F), Markdown (the client's own renderer over
`pulldown-cmark`, also used for chat replies), pictures and SVG, PDF (`hayro`), HTML
(Blitz: no scripts, nothing fetched; resources only from the store beside
the page), MP4 clips with H.264 (`mp4`, OpenH264) and sound (`symphonia`;
MP3, AAC, FLAC, Ogg Vorbis, WAV), played over the PulseAudio socket
(PipeWire serves it too) by the pure-Rust `pulseaudio` client. The sound
server's cookie, if any, is read before confinement and kept in memory.

## Keeping it in step

The look is copied, not shared: `theme.rs` keeps each token beside the
CSS variable it copies, and a test reads `web/src/app.css` and fails when
a value differs; `icons.rs` is checked against `web/src/icons.tsx` the
same way. A change to pairing, a host route or field in the table above,
the shared look, a model task or a control the client also has updates
this folder in the same PR (AGENTS.md, "Keep Lyrica Local in step").

## Checks

```sh
cd local
cargo fmt --check
cargo clippy --all-targets -- -D warnings
cargo test                 # unit tests and the sandbox self-test
cargo build --release
```

CI runs these on any change under `local/`; pull requests skip the release
build, which runs on main (docs/ci.md).
