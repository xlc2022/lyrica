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
- **Commands** (`run`) need unprivileged user namespaces and the same
  Landlock, also with `--no-landlock`. Where the system blocks or lacks
  them (Ubuntu's AppArmor default, an older kernel), `run` is left out of
  the model's tools and Settings says why.
- **NixOS**: turn on `services.lyrica.localClient.enable` (the flake's
  `nixosModules.default`, or `nixosModules.local-client` on a desktop
  without lyricad). It turns on `programs.nix-ld` with exactly the
  libraries above (nix/local-client-module.nix). The binary then runs
  from any folder; a package in `/nix/store` isn't offered, since the
  store is read-only and can't be the app's folder.

First start asks for a passphrase (any length) and creates
the store; each later start asks for it again. **Settings → Hosts → Pair
host…** pairs with a model host by its addresses and the pairing code its
dashboard shows (host/PAIRING.md), then **Models** picks a model per task.

## The folder

```
<binary's folder>/
  lyrica-local            the binary (or the AppImage it runs from, whose own folder counts)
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
  binary). An import, a drop or an export whose name is taken gets `-2`
  added, never replacing the file there; a new name is picked and taken
  in one step, so two jobs that end together never share one. What a
  crash or a power cut left half written is removed at the next unlock.
  A change to the files that can't be saved (a full disk) leaves them as
  they were. Delete is the exception: it removes the data first if the
  file list has no room, then saves the list in the space this frees.
  Import, Export and drops
  run off the window's thread, one at a time, with a row at the foot
  of the sidebar that names the work and its item count; each file is
  sealed as it is read, so a drop holds one file's chunk in memory, not
  the whole drop.
- **One window**: the app locks the `.lyrica-local` folder (`flock`)
  while it is unlocked. A second one on the same folder says "Lyrica
  Local is already open for this folder. Close the other window, or
  choose another folder."
- **Chats** append without reading the chat back: adding a record reads
  only the record headers to count them, so a long chat doesn't slow each
  message. A record a full disk, a crash or a power cut left unfinished is
  dropped, and the rest of the chat opens as before; the chat says "The
  end of this chat wasn't saved whole and is left out. Sending a message
  will remove it." The window lays out
  only the messages in sight, keeping each one's last height for the
  rest; the Files list is rebuilt only when the
  store changes. **Settings → Models → System prompt** is saved when the
  field loses focus, when Settings closes and at Lock, not on each key.

## Confinement

- **The app**: Landlock, applied at start, lets the process read and
  write only its folder, read the system's library, font, GPU and
  configuration paths (with the `/run` folder of the system's DNS service
  where `/etc/resolv.conf` links into it), and open TCP connections only
  to port 7236 (the model hosts). Unix sockets aren't covered, which is how sound reaches
  the desktop's sound server; it also means the app could connect to
  any socket under `XDG_RUNTIME_DIR` (D-Bus, an SSH or GPG agent,
  PipeWire), which the desktop needs it to reach. The app and the
  command helper aren't dumpable (no core dumps, no ptrace or
  `/proc/<pid>/mem` for other processes of the user), and a panic names
  only the source line.
- **The store** (`.lyrica-local/` and its `chats/` and `files/`) is
  0700 and every file in it 0600, whatever the umask; a looser store is
  tightened when it opens. A plain copy from **Export…** is 0600.
- **Lock** and Quit stop a running reply as **Stop** does, keeping what it
  wrote. Lock stops an import, export or drop at its next 64 KiB chunk (or
  1 MiB piece of an export) and waits for it, at most 2 s, before the key
  goes; if a slow read inside the helper blocks longer than 2 s, Lock
  proceeds without waiting further and the thread releases its handle once
  the read unblocks. A seal cut short leaves no partial file, and a job's result that
  arrives after Lock is dropped. It wipes, besides the key, the passphrase fields, the client's
  private key, each chat's text and the search results as they are
  freed. Text the window's own caches drew and text put on the clipboard
  with Copy aren't wiped.
- **Commands**: a helper started before Landlock (a confined process
  can't mount) runs each command in new user, mount, network and PID
  namespaces: no network at all, and a root of its own on a tmpfs (the
  system folders bound read-only, a new `/proc`, a few devices, no `/run`
  or home folder, so no outside Unix socket can be reached; no `/dev/tty`
  and a session of its own, so no terminal), with
  `/tmp/work` holding a copy of the files the command works on, Landlock
  again (write only to `/tmp`), 120 s and 50 KiB of output at most (of
  longer output, the first and last half). `HOME` is `/tmp/home`, apart
  from the work folder, so the caches of tools such as Go and npm go with
  the sandbox and are never saved.
  When the command ends, anything it left running is killed; **Stop**, Lock
  and Quit end a running command and all it started. Changed and new files
  (at most 10,000 files and 256 MiB total; files the command left as they
  were don't count)
  come back into the store, and one it left executable stays so for the
  next command; nothing else does. **Run approval** (Ask or
  Allow) decides whether each command waits for a click.
- **Dropped files**: files dropped on the window from inside the folder
  are read by the app (links skipped, the same caps as below, never the
  store's own folder). Files from outside it are read by the same
  helper, which isn't confined, so its own rule decides what it reads
  (`src/dropped.rs`): only under the home folder, `/media`, `/mnt`,
  `/run/media` or `/tmp` once links are resolved, nothing whose path has
  a hidden part (so not `~/.ssh` or `~/.config`), only the user's own
  files under `/tmp`, regular files only,
  links inside a dropped folder never followed, at most 1,000 files and
  2 GiB a drop. The checked path is opened once with no link allowed
  anywhere on it (`openat2`, `RESOLVE_NO_SYMLINKS`), and everything after
  that is read through the open handles, so swapping a folder for a link
  after the check doesn't reach past the rule. The helper reads; it never writes or deletes. It
  streams each file to the app over its pipe in framed chunks (a file
  that shrinks while read is refused, never padded into the store), and
  the app seals each chunk as it arrives; the original stays where it
  was. A compromised app could still ask it for any file that passes the
  rule, so the rule is the boundary: keep secrets in hidden folders.
- `cargo test` runs the sandbox's self-test (`tests/sandbox.rs`): the
  command can't read outside, can't open a TCP connection (to the
  internet or to a host) or reach a Unix socket outside, times out, and
  leaves nothing running.

## Hosts

Every paired host is asked for its state, models and recipes each 30
seconds, so a change made on it shows without a restart. A message whose model isn't
known asks its host first.

The client pairs as another client of each host, the same way lyricad
does (host/PAIRING.md): its own identity key, a pinned host key per
host, mutual TLS 1.3 (rustls on aws-lc-rs, X25519MLKEM768 key exchange
preferred). **Pair again…** replaces a changed pin in saved chats and
task settings together. Each keeps its model ID. The client calls only
these routes (host/API.md marks each "Used by
Lyrica Local"):

| Route | For |
|---|---|
| `POST /pair/v1`, `DELETE /pair/v1` | Pairing and unpairing (a pairing cancelled while it ran is undone at its host; a host that can't be told is unpaired here anyway, with a reminder to revoke it on its dashboard) |
| `GET /host/v1/status` | Name, state and version |
| `GET /host/v1/models` | Models with their kind and capabilities. A matching `capabilities.ablate` enables the copy default and chat override; a chat model's `loras` are the adapters Thread settings offers; a `speak` model's `speak.voices` are Read aloud's voices. The chat header and task pickers use the host’s `displayName` when present. Search also matches the original ID, which stays in the tooltip and saved selection. |
| `GET /host/v1/recipes?state=confirmed` | Image recipes |
| `POST /v1/chat/completions` | Chats, coding, reading crops, translating lines (streamed). Supported chats send `ablate` from the chat override or copy default, initially true, and `loras` with the chat's own strengths for the model they were set on. |
| `POST /host/v1/images/create`, `/edit`, `/upscale` | Images (JSON with base64): the Images view, and the image tool's create, edit (with a mask and references) and upscale |
| `POST /v1/audio/speech` | Read aloud: a few sentences at a time as 24 kHz PCM, played over the sound server as it streams in |
| `GET /host/v1/jobs/<token>` | An image job's progress |
| `POST /host/v1/koharu/read`, `/letter` | Image text translation |

### What a host keeps

The host keeps a pairing record (fingerprint, name and timestamps) and
usage counts. It processes model inputs in memory. ComfyUI uses temporary
storage for uploads and outputs. Headless Koharu normally retains a scan
for 15 minutes. Encrypt swap on the host because the kernel can write
memory to disk.

On chat deletion, lock or quit, the app sends
[`POST /host/v1/forget`](../host/API.md#forget) to each paired host.
The host asks llama.cpp to erase the slots, and vLLM to drop the caches, of
the models that served the client, and asks Headless Koharu to drop its scans. The models stay loaded.
The client ignores a 404 response from a host without this route.

Lock and Quit first stop every reply, Images job and Translate job (and
wait for each to let go of its connection), then ask every host at once,
all within 3 seconds, so nothing new reaches a host after it forgets.

The request cannot remove copies in llama.cpp's RAM prompt cache or the
prefix cache of a Maya model or the last conversation of a Strata model. The picker warns about both in the tooltip and
below a selected model in the chat header and Settings. It warns about a vLLM
model in the same places when its entry has no `forgets`: the host is older,
or the model is for dictation. See [host data](../docs/guides/local-client.md#host-data)
for the limits of cleanup.

## Inside

| File | What it does |
|---|---|
| `src/main.rs` | Start: the command helper, sound cookie, Landlock, the window |
| `src/store.rs` | The sealed store |
| `src/state.rs` | Settings, hosts, chats and the file index on top of the store |
| `src/tls.rs`, `src/pairing.rs`, `src/host.rs` | Pinned mutual TLS, pairing, the host client |
| `src/agent.rs`, `src/tools.rs` | The chat loop and its tools (list, read, search, write, edit, run, image, look, read_text and translate; image is the web's image tool's create, edit and upscale, each offered when its Settings → Models task has a recipe; look needs a Look at images model and is the web's `look`, `extension/src/look.ts`; read_text and translate need an Image translation model and do what the web agent's `image` tool's read and translate actions do, `extension/src/images.ts`). `read` on a picture shows it to a model that sees pictures, else points to look, as the web's read does (`extension/src/vision.ts`). Older pictures leave the request in 8 MiB pages past 24 MiB, as `leaveOutOldImages` does; a tool's pictures follow the tool results as a user message, after a short assistant message. A user's pictures are named by path in the message, so `look` and the image tool can be given them; without vision or `look`, the model is told that it can't see them. User messages in a row are sent as one, and tool-call arguments that aren't a JSON object as `{}`, because strict templates and servers refuse them. `edit` keeps a file's Windows line endings, which `read` leaves out. A tool result holds at most 50 KiB, or fewer for a small context (a quarter of it). Translate's text step and read_text's reader send the user's refusal ablation for that model and leave thinking out of the answer |
| `src/repair.rs` | Tool-call repair, as `extension/src/repair.ts`: a call written as text (Qwen XML or Hermes JSON, outside code, not an echo of what the model was given) runs, other harnesses' tool names run as the client's (told so in the result), a JSON string where the schema wants an object or array is parsed; an unknown tool's error lists the tools |
| `src/slots.rs` | llama.cpp slots per chat (`id_slot`), as `extension/src/model-share.ts` picks them: the chat's own when free, else an unused one, else the free one used longest ago; for a model serving two or more at once |
| `src/sandbox.rs` | Landlock for the app, the command helper and its namespaces |
| `src/theme.rs`, `src/icons.rs` | The web's tokens, fonts and icons |
| `src/shared.rs` | The words shared with the web (`web/src/shared.json`) |
| `src/speak.rs` | Read aloud, as lyricad's `daemon/src/speech.ts`: an answer's words without code, tables, pictures or addresses; sentences in English and Mandarin, the first sent alone and the rest grouped by paragraph and language; each language's chosen voice; the PCM played over the PulseAudio socket |
| `src/dropped.rs` | What the helper may read of files dropped from outside the folder |
| `src/ui/` | The window: sidebar, chat, Images, Translate, Files, Settings, the viewer |

The viewer shows text (line numbers, the web's code colours on egui's
highlighter, Ctrl-F), Markdown (the client's own renderer over
`pulldown-cmark`, also used for chat replies; a store picture in a table
is a link in its cell, where the web draws it), pictures and SVG, PDF (`hayro`), HTML
(Blitz: no scripts, nothing fetched; resources only from the store beside
the page), MP4 clips with H.264 (`mp4`, OpenH264) and sound (`symphonia`;
MP3, AAC, FLAC, Ogg Vorbis, WAV), played over the PulseAudio socket
(PipeWire serves it too) by the pure-Rust `pulseaudio` client. The sound
server's cookie, if any, is read before confinement and kept in memory.
PDF, HTML and clips are read on threads of their own (a clip's headers
too), so a slow file doesn't hold the window; a reader that stops on an
internal error shows "The viewer stopped on an internal error. Close the file and
open it again." in place
of the file. A clip is drawn upright, by the quarter turn in its track's
header. The sealed file index stores each new picture’s upright dimensions
when available. Older pictures and those with unusually long headers use
a cached header read. Chats and Markdown reserve space before decoding
pictures. SVGs load with the page. A single background reader decrypts
pictures as they come into view, including in file lists. Lock and cache
eviction drop pending reads. Pictures are kept for redraw up to
256 MiB of estimated decoded CPU+VRAM memory (at most 64 pictures), the
least recently drawn going first, checked at the end of every window pass.
The pictures on screen always stay, even past that. A picture with a side
past the GPU's texture limit is drawn from a copy scaled to it, and an SVG
at 4096 pixels at most. As on the web, text over 512 KiB has no preview
("No preview for this kind of file."), and a larger Markdown, HTML or SVG
file no Source; HTML and SVG still show.

## Keeping it in step

The web interface is the reference. Three things hold the client to it:

- **The look is checked.** `theme.rs` keeps each token beside the CSS
  variable it copies, and a test reads `web/src/app.css` and fails when a
  value differs; `icons.rs` is checked against `web/src/icons.tsx` the
  same way.
- **Shared words are one file.** Task names, host state words and the
  other words both apps show live in `web/src/shared.json`. The web
  imports it; `shared.rs` builds it into the binary and a test fails when
  a word the client uses is missing. A word both apps show goes there,
  never into either side's code.
- **Each control names its original** in the table below. A PR that adds
  or changes a client control updates its row and matches that web
  control's behaviour (search, keyboard, Escape, states), or records the
  difference in docs/ux.md's Lyrica Local section. A web PR that changes
  a control in this table, pairing, a host route above, the look or a
  model task updates this folder in the same PR (AGENTS.md, "Keep Lyrica
  Local in step").

### What copies what

| Client control | Client file | Web original |
|---|---|---|
| Sidebar: name, New chat, views, Search, chats, rename in place, row menu with R and D, pulsing working dot, hosts' state at the foot, width drag | `ui/sidebar.rs` | `web/src/Shell.tsx` (sidebar, thread menu, Search, `Divider`), the status panel in `web/src/Shell.tsx` |
| Chat header: title, model picker, Chat actions | `ui/chat.rs` | `web/src/Thread.tsx` header, `ModelBadge` in `web/src/Settings.tsx` |
| LoRAs in Thread settings: a typed strength "of 2" per adapter the chat's model loads | `ui/settings.rs` (`lora_strengths`), `ui/chat.rs` | `LoraStrengths` in `web/src/LoraStrengths.tsx` in the thread drawer, `web/src/Settings.tsx` |
| Refusal ablation | `ui/chat.rs`, `ui/settings.rs`, `ui/sidebar.rs` | Thread settings in `web/src/Settings.tsx` and the copy default in `web/src/TextModels.tsx`. Local keeps the latter under Settings → Models for the selected conversation model. Both preferences are sealed with the app state. |
| Thinking | `ui/chat.rs` | Thinking in `ThreadSettings`, `web/src/Settings.tsx` |
| Messages, Markdown, code blocks with Copy, inline pictures | `ui/chat.rs`, `ui/markdown.rs` | `web/src/Messages.tsx`, `web/src/CodeBlock.tsx`, `web/src/CopyButton.tsx`, `.inline-img` in `web/src/app.css` |
| Message actions: Copy, Edit, Regenerate, Read aloud (Stop reading while it plays; its row stays shown) | `ui/chat.rs`, `speak.rs` | `MessageActions` in `web/src/Rewind.tsx`, `ReadAloudButton` in `web/src/Voice.tsx` |
| Call line under a working reply | `ui/chat.rs` | `callLine` in `web/src/CallStats.tsx` |
| Context N% | `ui/chat.rs` | `web/src/ContextMeter.tsx` (no compaction: the chat stops at 95%, also between a turn's tool calls; text the host hasn't counted yet counts as a token per four bytes) |
| Thinking and tool-call folds | `ui/chat.rs` | the marker in `web/src/Messages.tsx` |
| Run approval card | `ui/chat.rs` | `PermissionPrompt` in `web/src/Messages.tsx` |
| Message box, Send, Stop, attach, queued follow-ups | `ui/chat.rs` | `web/src/Composer.tsx` (no Steer now) |
| Settings drawer | `ui/settings.rs` | `DrawerClose`, `DrawerForm` in `web/src/ui.tsx` |
| Settings → Models (a model per task) | `ui/settings.rs` | Models → Tasks, `web/src/Models.tsx`; `TaskSelect` in `web/src/Settings.tsx` |
| Read aloud's Voice (per language) and Speed, under its picker | `ui/settings.rs` (`voice_rows`) | `VoiceDrawer` in `web/src/ModelsFrame.tsx` (Local keeps one choice, for the Read aloud model, and clears it when that model changes) |
| Settings → Hosts, state words | `ui/settings.rs` | Hosts and endpoints, `stateOf` in `web/src/Models.tsx` |
| Pair host…, Pair again…: Addresses, Pairing code, Fingerprint | `ui/settings.rs`, `host.rs` (`pair`, `addresses`) | `AddHost` in `web/src/Models.tsx` |
| A model's short name: name · quantisation, without folders, extension or shard suffix (docs/ux.md §4) | `ui/mod.rs` (`short`) | `shortModel` in `web/src/ModelLabel.tsx` |
| Files: Files \| Images \| Videos, Search files, sort, New folder…, crumbs, rows, row menu (Attach to chat, Export…, Copy path, Rename…, Move to…, Delete…), selection bar | `ui/files.rs` | the Files panel, `web/src/Files.tsx`; `SortSelect` in `web/src/MediaTools.tsx` |
| Dropping files on the window | `ui/mod.rs` (`dropped_here`, `drop_hint`), `ui/files.rs` (`import_dropped`), `dropped.rs` | the Files panel's and the composer's drop, `web/src/Files.tsx`, `web/src/Composer.tsx` |
| Picture picker (Attach, Edit an image…, Image from the store) | `ui/files.rs` (`pick_picture`) | the composer's image picker, `web/src/Composer.tsx` |
| Files → Images and Videos, the Images view's grid (one `grid`) | `ui/files.rs`, `ui/images.rs` | `MediaGrid` in `web/src/Files.tsx` |
| Viewer, its ⋯ (Copy path, Rename…, Delete…) | `ui/viewer.rs`, `ui/media.rs`, `ui/pdf.rs`, `ui/html.rs` | `web/src/Viewer.tsx` |
| Dialogs, times, sizes | `ui/widgets.rs` | `ConfirmDialog`, `clock` in `web/src/ui.tsx`; `size` in `web/src/Transfer.tsx` |
| Images → Negative prompt | `ui/images.rs`, `tools.rs` | `ImageModels.tsx` shows the same effective recipe value. Local overrides it for one create or edit, as the web image tool does. Host management stays in the web app. |
| Images view: prompt box, Fast \| Quality, shape, count | `ui/images.rs` | Client only (the web makes images through the agent's image tool) |
| Translate view | `ui/translate.rs` | Client only (the web translates through the agent's image tool, `extension/src/images.ts`) |
| Unlock, Lock, Change passphrase…, Import…, Export… | `ui/mod.rs`, `ui/settings.rs`, `ui/files.rs` | Client only (the sealed store) |
| Run approval, Ask \| Allow | `ui/settings.rs` | Client only (the web's permission modes cover more tools) |
| System prompt…, Settings → Models → System prompt | `ui/mod.rs`, `ui/settings.rs` | Client only |

Web only, on purpose: **Videos** (clips take minutes of a host's GPU and
the web's video work runs through the agent's image tool and its
Making cards) and **Dictation** (the client records no sound). Their
tasks aren't in Settings → Models.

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
