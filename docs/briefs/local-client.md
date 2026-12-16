# Brief: a local desktop client in Rust

**Status:** Brief, waiting on the operator's approval and a mockup.
Nothing is built.

**Thread:** "Build a standalone Rust local client". **Branch:** the brief
on `claude/project-thread-38r6hf`; the build on its own `claude/*` branch.

**Read first:** host/PAIRING.md (all of it); host/API.md, "Errors",
"Priority", "OpenAI-compatible: `/v1`", "`GET /host/v1/status`",
"Models", "Recipes", "Sending files", "Making images", "Headless Koharu"
and "Job progress"; docs/ux.md §§2–4 and §7; web/src/app.css (the
tokens); PRINCIPLES.md 2 and 8.

## Why

The operator wants one small desktop app that uses their model hosts
without lyricad: several chats, image generation, image text translation
and simple coding tasks, all inside one folder on their own machine, and
nothing sent to a cloud model or a cloud service for any purpose.

Principle 1 (the operator's own use, now) and principle 2 (one operator,
simple boundaries that the structure enforces). The client is not a
harness interface: the operator said it needs no memory system at this
time and no internet access, so it has no memory, recall, sleep or
persona, and principle 10 does not apply to it.

## What it is

- A native desktop app, **Lyrica Local**: one Rust binary with its own
  GUI (`egui` through `eframe`), and no web view or browser engine of any
  kind. Source in a new top-level folder `local/` (a Cargo crate); its
  component doc is `local/README.md`.
- **Its folder** is the folder the binary is in. Everything it writes,
  settings, chats and images included, lives there and nowhere else; it
  reads files only from there too (plus the system's read-only libraries
  and fonts).
- It talks only to model hosts it has paired with, on port 7236, by the
  host's mutual-TLS API. It has no other network code: no web search, no
  fetch, no update check, no telemetry, no crash reporter.
- Linux first (x86_64). Other systems wait for a need, because the folder
  confinement below uses Linux features.

## Packaging

- **One binary** is the release form. Everything Rust is linked in, with
  the interface's fonts (IBM Plex Sans and Mono) and icons built in. At
  run time it loads only the system's display and GPU libraries (Wayland
  or X11, and OpenGL or Vulkan), as any native Linux program does.
- **On NixOS** neither the program loader (`/lib64/ld-linux-x86-64.so.2`)
  nor those libraries are on the usual paths, so a plain binary can't
  start. NixOS's `programs.nix-ld` puts a loader there and lists the
  libraries it may find; the flake's NixOS module gets an option
  (`services.lyrica.localClient.enable`) that turns it on with exactly
  the libraries the binary loads (glibc, libgcc, Wayland, libxkbcommon,
  the X11 libraries, libGL/EGL, Vulkan's loader, fontconfig and
  FreeType). The same binary then runs from any folder. A store-wrapped
  package is not used: its binary would sit in the read-only `/nix/store`,
  which can't be its folder.
- An **AppImage** only if a distribution turns out to lack a library the
  binary needs; its folder is then the AppImage's own folder
  (`$APPIMAGE`), never its mount.
- A CI job builds the binary on `local/` changes and attaches it to the
  run; releases stay by hand until there is a need.

## What it reuses

- **The interface design.** The look is the web interface's, drawn
  natively: the colour tokens of `web/src/app.css` (both themes, the
  accent, the status colours), IBM Plex Sans and Mono with tabular
  figures, the type scale and spacing of docs/ux.md §2, the 16 px line
  icons of `web/src/icons.tsx` (their SVG paths rasterized and tinted,
  stroked as the web strokes them), the radius, borderless secondary buttons, the drawer with its title and
  Close, and the layout of sidebar, conversation and message box. A small
  `theme.rs` holds these values, each with the CSS variable it copies, so
  a change in the web's tokens is easy to follow.
- **Its own small chat loop, not pi-rust's.** pi-rust (MIT;
  github.com/yannelli/pi-rust, read at f1bd8bd) was weighed: its
  `pi-agent` crate is about 4,000 lines and needs about 4,000 more of
  `pi-ai` (message types, streams, transcript, JSON schema) with the
  cloud providers, OAuth, catalogue and telemetry cut out. The client
  needs one thing from it: stream an OpenAI chat answer from the host,
  run the tools it calls, send the results back, repeat. That is about
  250 lines in `local/src/agent.rs`, so nothing is vendored. No cloud
  code is in the binary.

## Scope

In:

1. **Pairing** with one or more hosts, and unpairing.
2. **Chats**: many chats, each with its own model, saved encrypted in
   its folder; streamed answers; thinking level where the model has one;
   an optional system prompt per chat; images shown in the chat.
3. **Images**: create and edit on a confirmed recipe, with progress, from
   the chat (a tool) or from the Images view. Saved in its folder.
4. **Image text translation**: read a picture's lines with Headless
   Koharu, translate them with a text model, letter the picture, and
   show the original and the result side by side, with each line's
   translation editable and lettered again on its own.
5. **Simple coding tasks**: in a chat, the model can list, read, search,
   write and edit files in its folder, and run a command there in a
   sandbox with no network.
6. **Settings drawer**: a model per task, the hosts, run approval and
   the passphrase.
7. **Files and the viewer**: every file sealed in the store; a Files
   view with Import… and Export…; a viewer for text, pictures, clips and
   sound like the web's.

Out (each waits for a need): memory, recall, sleep, persona files,
subagents, MCP servers, internet access of any kind, making video
(viewing clips is in), speech,
upscaling, host management (downloads, model settings, pins, recipes),
any cloud model, and the host's API access listener.

## Pairing and auth without lyricad

The client is one more paired client of the host, exactly as
host/PAIRING.md describes. Pairing needs no host change: `/v1` and
`/host/v1` already answer any pinned client certificate. The one host
change is `forget` (What a host keeps).

- **Its key.** At first start in a folder, the client makes an ECDSA
  P-256 key and a self-signed certificate (`rcgen`), sealed in its store
  (below). Each folder is a separate client with its own key, so the
  host's dashboard lists it on its own and can revoke it on its own.
- **Pair.** Settings → Hosts → **Pair host…** takes an address and the
  dashboard's code. The client normalises the code as PAIRING.md says
  and refuses a bad one without contacting the host. It opens TLS 1.3,
  takes the host's SPKI fingerprint from the certificate presented, sends
  `POST /pair/v1` with `name` "Lyrica Local on <machine name>", checks the
  host's proof in constant time, and only then pins the host's
  fingerprint, with the host's name and the address. The test vector in
  PAIRING.md is a unit test.
- **Every later connection** presents the client certificate and checks
  the host's SPKI fingerprint against the pin before anything is sent. A
  different fingerprint closes the connection and shows "Host identity
  changed. Pair again." No fallback, no re-pin.
- **TLS.** `rustls` with TLS 1.3 only, a custom server certificate
  verifier that accepts only the pinned SPKI (and, while pairing,
  records it), the client certificate always sent, and session
  resumption off (`Resumption::disabled()`), as PAIRING.md requires;
  HTTP through `reqwest` with that preconfigured config. The build checks
  these APIs against the crates' current docs.
- **Unpair** sends `DELETE /pair/v1`, reads `401 unpaired` as done, and
  forgets the pin even if the host can't be reached.
- **Addresses** are where to look, as in PAIRING.md: a host may have
  several (LAN, tailnet name), tried in order, all checked against one
  pin.

## Where chats and files are stored

- In its folder (the binary's), in `.lyrica-local/`. The model's file
  tools can't see or touch that folder (below). Nothing goes to `~`,
  `~/.config`, `~/.cache` or `/tmp`: the GPU driver's shader cache is
  pointed into `.lyrica-local/` or turned off, and the toolkit's saved
  window state is turned off.
- **No plaintext.** Each chat is one append-only file of records, each
  sealed with XChaCha20-Poly1305 (`chacha20poly1305`) under a random
  32-byte data key. The client key, the host pins, the settings and the
  chat list (titles too) are sealed the same way. Without the passphrase
  nothing can be read or recovered.
- **The passphrase.** At first start in a folder the window asks for a
  new passphrase, typed twice (at least 12 characters). Argon2id
  (`argon2`; its parameters from the RustCrypto docs and OWASP's current
  guidance, checked at build) turns it and a random salt into a key that
  seals the data key in `.lyrica-local/store`. Each start asks for it
  once. **Change passphrase…** (Settings → Folder) asks for the current
  one and the new one twice, then seals the same data key under the new
  one with a new salt, in one atomic rename, so no chat is rewritten and
  a crash leaves either the old or the new passphrase working. Five
  wrong passphrases in a row wait a minute before the next try.
- **Files too** (the operator's choice): images, translated pictures
  and the files coding tasks work on are kept in the store, never in
  plain form on disk. See "Files", below.
- Nothing else is written: no log of message text, no temp files outside
  the store (writes go to a sealed file, then rename), core dumps off
  (`RLIMIT_CORE` 0), and a panic shows no message content. Errors show
  the host's `error.code` and `message`, never a prompt or an answer.
- The key stays in memory only while the app runs, zeroed on exit
  (`zeroize`).

## Files

All of the client's files live in a sealed file store inside
`.lyrica-local/`, so the binary's folder holds only the binary and that
folder.

- **Layout.** Each file is a blob named by a random id
  (`.lyrica-local/files/<id>`), sealed in 64 KiB chunks
  (XChaCha20-Poly1305 with the chunk's number and a last-chunk mark in
  the associated data, so chunks can't be reordered, dropped or cut
  short). A sealed index maps each path (`images/lighthouse-1.png`,
  `parser/src/lib.rs`) to its blob, size and time. Names, sizes by path
  and the tree are only in the sealed index; the disk shows only blob
  ids and their sizes.
- **Files view** (sidebar, after Translate): the tree as the web's Files
  panel shows it (Files | Images segmented, folder crumbs, a row per
  entry, ⋯ with Export…, Rename…, Move to…, Delete…). Images open in the
  viewer.
- **Import…** lists the plain files in the binary's folder (the only
  place Landlock lets the app read), seals the chosen ones into the
  store under a chosen folder, and has **Delete originals** (on by
  default; its tooltip says that deleting a plain file may leave its
  data on an SSD until the drive reuses the space).
- **Export…** writes a plain copy of a file or folder into the binary's
  folder; its dialog says the copy is not encrypted.
- Images and translated pictures are saved into the store
  (`images/`, `translations/`), and a chat records their paths.
- Deleting a file or a chat removes its blobs and its index entry.

## The viewer

Files stay sealed, so the client must show them itself: the web's file
viewer (docs/ux.md, "A file opened from a library"), drawn natively. A
file is decrypted into memory only while it is shown.

- **Header**: the file's path in mono, then its facts muted ("Image ·
  1536×1024 PNG · 2.1 MB · 14:02"; a clip adds its length), then at the
  right **Preview | Source** (Markdown, HTML and SVG), **Actual size** (a
  picture or clip larger than its room: the web's toggle and tooltip),
  **Export…**, **Copy** (a text file's text up to 512 KB; otherwise
  **Copy path**), the ⋯ (Rename…, Move to…, Delete…) and **Close**.
- **Text**: shown as text in IBM Plex Mono with line numbers, coloured by
  its language (`syntect`, its grammars built in), read-only, with
  find (Ctrl-F). Markdown renders as prose in a column of at most 760 px
  (drawn by the client from `pulldown-cmark` events), headings at 22, 15 and 14 px as docs/ux.md §2
  says, images only from the store (never fetched); Source shows the
  text. (`inlyne` was weighed: it is a separate viewer program with its
  own window that fetches remote images, so it can't sit inside this
  one.)
- **Pictures** (PNG, JPEG, WebP, GIF; SVG through `resvg`, both pure
  Rust): fitted to the room, never enlarged, unless Actual size is on; a
  click on a fitted picture larger than its room shows its own pixels
  with the point clicked under the pointer, and a click there fits it
  again; scroll to pan. Previous and Next on the picture's edges and the
  Left and Right keys step through the folder or the Images grid, with
  "Image 2 of 8" in the facts.
- **Clips**: MP4 with H.264 video (`openh264`, which builds Cisco's
  OpenH264 source into the binary, BSD-2) and AAC or Opus sound
  (`symphonia`, pure Rust, played through `cpal`); the MP4 is read from
  the store chunk by chunk, so a long clip never sits decrypted whole.
  Controls as the web's: play and pause (Space), a scrub bar with the
  time in mono, mute and volume, Actual size. A clip in another format
  shows "No preview for this kind of file." with **Export…**.
- **Sound files** (WAV, MP3, FLAC, Ogg, through `symphonia`): the same
  controls without a picture.
- **PDF**: pages drawn by `hayro` (a pure-Rust PDF rasterizer, the one
  `gpui-pdf` draws with), each page rendered when it scrolls into view
  and dropped from memory when it leaves; fitted to the width, with
  zoom (Ctrl-plus and minus, Actual size), the page number and count in
  the facts. No forms or text selection to begin with.
- **HTML**: **Preview | Source**. Preview is drawn by Blitz (DioxusLabs;
  `blitz-dom` with Stylo for CSS, Taffy for layout, Parley for text,
  `blitz-html` to parse, `blitz-paint` to draw, into a bitmap through a
  CPU renderer), the engine Fulgur builds on. Blitz runs no JavaScript,
  and `blitz-net` is left out: a page's images and stylesheets come only
  from the store, beside the file, and nothing is fetched. Links are not
  followed, except to another file in the store, which opens in the
  viewer. Blitz is in beta, so a muted line under the header says
  "Preview without scripts; some layouts differ." Fulgur itself (HTML to
  PDF) isn't needed: the viewer shows pages, it doesn't print them.
- **Anything else**: "No preview for this kind of file." with
  **Export…**.
- Images in a chat open in the same viewer; the chat's Images grid and
  the Files view step through it as the web's does.

## What a host keeps

The operator's rule: the harness's privacy and security rules apply to the
client too, with nothing kept on the host side. What a host holds of
the client's work today (host/API.md; host/src/comfy.ts, http.ts):

- **On disk, nothing of the content.** Job forms are parsed in memory,
  ComfyUI's input and output are on a tmpfs and blanked after each job,
  results go back over the connection, and no host log holds prompt or
  result text. The host keeps only the pairing record (the client's
  fingerprint, its name, when paired and last seen) and usage counts
  (requests, tokens, seconds, no text). The client's name carries the
  machine's name; the operator can name it otherwise when pairing.
- **In memory, for a while:**
  - the model server's prompt cache (llama.cpp's KV slots and its RAM
    cache, vLLM's prefix cache) holds the chat's tokens after a reply,
    until other work overwrites it or the model unloads;
  - Headless Koharu keeps a scan (the picture and its lines) for 15
    minutes, at most 8;
  - job progress is kept while a job runs, with no text.

Proposed, a small host change in the build PR: **`POST /host/v1/forget`**
for a paired client, which erases the prompt-cache slots that served
that client's requests (llama.cpp's `POST /slots/<id>?action=erase`,
the host tracking which slots its requests used) and lets go of the
client's Headless Koharu scans. The client calls it when a chat is
deleted, when the store locks and when the app quits. Until a request
reaches the server, nothing is cached; after `forget`, nothing of the
client's work stays in the host's memory except what other work has not
yet replaced in GPU memory that no server reads. A vLLM model's prefix
cache can't be erased per request, so a chat on a vLLM model says so in
its model picker's tooltip.

Stated plainly (principle 7): a host's memory can be swapped to disk if
its machine has unencrypted swap; that is the host operator's to
encrypt, as for the harness.

## How the folder is confined

Three layers, each enough for the case it covers:

1. **Paths.** The model's tools and the interface name files by their
   path in the sealed store, never on disk: a path is relative, and an
   absolute one or `..` is refused, so no tool can name anything outside
   the store. The store's own files are opened through `cap-std`, beneath
   `.lyrica-local/` (`openat2` with `RESOLVE_BENEATH` on Linux), so a
   symlink can't lead out. The interface has no system file dialog;
   Import… reads only the binary's folder.
2. **Landlock** on the whole process and its children, at start, before
   the window opens: read and write only in its folder; read only in the
   system folders it needs (`/usr`, `/etc`, `/nix/store`, fonts, the GPU
   devices); the display socket; TCP connect only to port 7236 and no TCP
   bind (Landlock ABI 4, Linux 6.7 or later). On a kernel without it the
   app refuses to start unless started with `--no-landlock`, and then
   says so in the window on every start. No quiet fallback.
3. **Commands** (the `run` tool) run in a child that the core sandboxes
   itself, so no `bwrap` is needed: the same binary started as a helper
   in new user, mount, PID and network namespaces (an empty network
   namespace: no network at all). The helper makes a root of its own on
   a private tmpfs (capped at 2 GiB by default; the system folders bound
   read-only, a new `/proc`, a few devices, no `/run` or home, because
   Landlock doesn't cover `connect()` on a Unix socket; no `/dev/tty`
   and its own session, so no controlling terminal), receives the chat's files
   decrypted over a pipe from the app and writes them there, applies
   Landlock (read and write in `/work` and a fresh `/tmp` only, the
   system read only, nothing of the binary's folder), then runs the
   command with `/work` as its working folder, a time limit (2 minutes
   by default) and an output cap, and kills whatever the command left
   running. Afterwards it sends back the files the
   command made or changed, which the app seals into the store, and the
   tmpfs goes with the namespace. Plain text exists only in that tmpfs's
   memory, for the run. Where unprivileged user namespaces are turned off
   (some Ubuntu setups), there is no `run` tool, and the chat says why.

Local only, structurally: the only network the process may open is TCP
to port 7236, to hosts whose key it has pinned; commands have no network;
images go to a host inline (`data:` or form parts), never as a URL for
the host to fetch; there is no browser engine to load anything.

## Coding tools

Given to a chat model whose capabilities have `tools`:

| Tool | Does |
|---|---|
| `list` | Files under a path in the store, with sizes, at most 1,000 entries. |
| `read` | A text file, or a line range of it, at most 256 KiB. |
| `search` | Lines matching a pattern (Rust's `regex`, linear time) or plain text. |
| `write` | Writes a whole file. |
| `edit` | Replaces one exact string in a file; refused if it occurs zero or several times. |
| `run` | Runs a command in the sandbox above. Asks first, unless Settings says otherwise. |
| `image` | Creates or edits an image on the task's recipe; shown in the chat. |

Writes don't ask: the folder is the boundary, and the operator chose it.

## Images and translation

- **Create and edit**: `POST /host/v1/images/create` and `.../edit` with
  the recipe the task's setting names, sent as a form (host/API.md
  "Sending files"), tagged with `X-Lyrica-Job` and polled on
  `GET /host/v1/jobs/<token>` for progress. Saved as
  `images/<time>-<n>.png`.
- **Translate**: `POST /host/v1/koharu/read` with `as` chosen by the
  operator (**Comic** or **Picture**, never guessed). A comic's lines come
  with text; a picture's come as crops, read by the Look at images model.
  The Translation model turns the numbered lines into the language asked
  (lines in, `{ line, to }` out); `POST /host/v1/koharu/letter` letters
  them. Saved beside the source as `<name>.<language>.png`. Editing one
  line's translation letters that line again on the same scan (within
  the host's 15 minutes; after that, read again). A refusal for missing
  glyphs shows the host's words, and one retry asks the model to rewrite
  those lines.

## Host routes it uses

| Route | For |
|---|---|
| `POST /pair/v1`, `DELETE /pair/v1` | Pairing and unpairing. |
| `GET /host/v1/status` | Name, state (paused), version, whether Headless Koharu is there. |
| `GET /host/v1/models` | Text models with their capabilities, context length and thinking levels. |
| `POST /v1/chat/completions` | Chats, coding, reading crops, translating lines; streamed. |
| `GET /host/v1/recipes?state=confirmed` | Image recipes and what each does. |
| `POST /host/v1/images/create`, `/edit` | Images. |
| `POST /host/v1/koharu/read`, `/letter` | Image text translation. |
| `GET /host/v1/jobs/<token>` | Progress of an image job or a waiting chat. |
| `POST /host/v1/forget` (new) | Erases the client's prompt-cache slots and scans. |

Nothing else. It sends no `X-Lyrica-Priority`, so it runs at `chat` like
lyricad. Main is fresh-install only: the client targets the host API on
main, and hosts must have run `install.sh` again.

## Interface

The web interface's layout and look, drawn natively and cut down. The
mockup (https://claude.ai/artifact/A7WCFP2RkUTX1TeeHMT4Db; eight screens:
a chat with a coding task, the Settings drawer, Translate, Images, Files
with Import, the viewer, Unlock and First start)
waits on the operator's approval and UI review.

- **Sidebar** (as the web sidebar): the app's name, **New chat**, then
  **Images** and **Translate** as two views, then the chats, newest
  first, each with the web's ⋯ menu (Rename…, Delete…). The folder's
  path, in mono, at the foot, with **Settings**.
- **Chat**: the web's conversation and message box. The header has the
  chat's title, the model picker (the web's) and the thread drawer's
  gear. Tool calls fold to one line each, as the web's tool runs. A `run`
  that asks shows the web's approval card. Images appear inline and open
  in the web's viewer.
- **Images**: a prompt box with Fast or Quality, size, count and an
  optional source image for an edit; results in the web's image grid,
  each opening in the viewer.
- **Translate**: a picture from the folder, **Comic | Picture**, the
  language, then the original and the lettered result side by side, and
  under them the numbered lines, each with its source text and an
  editable translation; **Letter** applies edited lines.
- **Settings drawer** (as the web's drawer: title, Close at top right,
  sections), with:
  - **Models**, a select per task in the web's words: **Conversation**
    (new chats; each chat can change its own in its header),
    **Look at images**, **Translation** (the text model that writes
    translations), **Fast images**, **Quality images**, **Image edits**
    and **Image translation** (the Headless Koharu pipeline). Each lists
    only what can do the task, from every paired host, with the host's
    name muted.
  - **Hosts**: each paired host with a status dot and word, its address
    in mono and a ⋯ (Unpair…); **Pair host…** at the foot.
  - **Commands**: **Run approval**, Ask or Allow.
  - **Folder**: the binary's folder in mono (fixed), **Change
    passphrase…** (a small dialog: Current, New, Repeat) and **Lock**
    (closes the store until the passphrase is typed again).
- **Unlock** (each start and after Lock): the app's name, the folder in
  mono, one Passphrase field and **Unlock**; at first start, **New
  passphrase** and **Repeat** with **Create**.

Words follow docs/ux.md §4: terse, no chat voice, effect first.

## How it is built and checked

- A CI job, on `local/` changes only: `cargo test`, `cargo clippy` and
  the release build.
- Tests: the PAIRING.md vector; a pin mismatch closes the connection
  before a byte is sent (against a test TLS server); path refusals
  (absolute, `..`, a symlink out, `.lyrica-local`); a sealed chat round
  trip, a wrong passphrase failing, and a passphrase change keeping
  every chat readable under the new one and none under the old; a store file containing none of a
  message's text; a command in the sandbox failing to open a TCP
  connection and to read outside the folder; a run of the app writing
  nothing outside its folder (checked with a fresh `HOME`).
- One manual run against a real host (mystria): pair, chat, a coding
  task, an image, a translation; screenshots at 1280 px for UI review.

## Keeping it current

The operator asked that handoffs and instructions keep the client up to
date with every change, UI changes included. This brief's PR already adds
the rule "Keep Lyrica Local in step" to AGENTS.md, the review list in
docs/workflow.md, the checklist in docs/ux.md §10 and the agent's
instructions in docs/briefs/lyrica-project.md. The build makes it concrete:

- **AGENTS.md**'s rule points at `local/README.md`: a PR that changes anything the client
  depends on updates `local/` in the same PR, or says in its body why
  the client needs nothing. That covers host/PAIRING.md, the host routes
  and fields in the table above (host/API.md marks each with "Used by
  Lyrica Local"), the shared look (the tokens in `web/src/app.css`,
  `web/src/icons.tsx`, docs/ux.md §§2–4 and §7), task names in
  `web/src/ModelsFrame.tsx`, and image or translation behaviour the web
  interface changes. A new web control that the client also has (a task,
  a setting, an image option) is added to both, or the PR says why not.
- **A test holds the look together**: `local/` keeps each copied token in
  `theme.rs` beside the CSS variable it copies, and a test reads
  `web/src/app.css` and fails when a value differs. An icon copied from
  `icons.tsx` is checked the same way.
- **docs/ux.md** gets a Lyrica Local section in its catalogue, so a UI
  change finds the client's copy of the same control.
- **Reviews**: PR review checks the rule as it checks doc drift; UI
  review judges the client's screens as it does the web's.

## Docs it touches

`local/README.md` (new, the component doc); AGENTS.md's folder table, Checks
and the keep-current rule (above); docs/briefs/lyrica-project.md; host/API.md's
"Used by Lyrica Local" marks; host/PAIRING.md, which says "Lyrica server" where it means any
paired client; DESIGN.md, "Models and endpoints", one paragraph on the
client; docs/ux.md, a short catalogue section for the client's controls;
docs/guides/, installing and pairing it (the Operator docs thread). This
brief is deleted when the `forget` follow-up merges.

## Open questions for the operator

1. Linux only for now? Recommended: yes.
2. Passphrase at every start? Recommended: yes; a keyring can come
   later.

## Handoff

Done, on branch `claude/project-thread-38r6hf` (the build PR): `local/`
with chats, coding with confined commands, Images, Translate, Files and
the viewer (pictures, SVG, code, Markdown, text, PDF, HTML, clips,
sound), the sealed store and passphrase change, pairing, Settings; the
NixOS option `services.lyrica.localClient.enable` (nix-ld libraries); a
CI job for `local/`; the docs listed above.

Decisions that changed during the build (local/README.md has the
current state):

- Markdown is drawn by the client itself over `pulldown-cmark`, in files
  and chat replies: `egui_commonmark` has no bold face and drew bullets
  off the text's line.
- Code colours come from egui's own highlighter with the web's `--hl-*`
  colours; syntect was dropped.
- TLS is rustls on aws-lc-rs with post-quantum key exchange
  (X25519MLKEM768); ring was dropped.
- Sound plays through a pure-Rust PulseAudio client (PipeWire serves the
  same socket); cpal was dropped because it links ALSA. The PulseAudio
  cookie is read before Landlock closes the home folder.
- Clips decode with OpenH264 built from source, with flushing turned off
  so clips with B-frames play.
- No fontconfig: fonts are read directly, IBM Plex from the binary plus
  the first system CJK font found.
- Images go to the host as JSON with base64, as lyricad sends them.
- Commands run through a helper process started before Landlock, so each
  command gets its own namespaces and Landlock again.
- The chat loop is the client's own; pi-rust was not needed.
- The icons pause and mute were added to `web/src/icons.tsx` too, and
  its comment names the icons the client copies.
- Icons are the web's SVG paths rasterized and tinted (egui's SVG
  loader), not stroked segment by segment: the joins matched the web's
  only that way.
- The per-chat system prompt is built: Chat actions → System prompt….

Next, in a follow-up PR: the host route `POST /host/v1/forget` (the
client already calls it on chat delete, Lock and quit, and ignores
the answer), which erases the llama.cpp slots that served the client
and its Headless Koharu scans, with host/API.md; and the vLLM tooltip in
the model picker. It is separate because it is host code and llama.cpp's
slot use and RAM cache need checking on a real host first. Then a run
against a real host and the Operator docs guide.
