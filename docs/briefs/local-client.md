# Brief: a local client in Rust

**Status:** Brief, waiting on the operator's approval. Nothing is built.

**Thread:** "Build a standalone Rust local client". **Branch:** the brief
on `claude/project-thread-38r6hf`; the build on its own `claude/*` branch.

**Read first:** host/PAIRING.md (all of it); host/API.md, "Errors",
"Priority", "OpenAI-compatible: `/v1`", "`GET /host/v1/status`",
"Models", "Recipes", "Sending files", "Making images", "Headless Koharu"
and "Job progress"; PRINCIPLES.md 2 and 8; DESIGN.md, "Models and
endpoints".

## Why

The operator wants one small program that uses their model hosts without
lyricad: several chats, image text translation, image generation and
simple coding tasks, all inside one folder on their own machine, and
nothing sent to a cloud model or a cloud service for any purpose.

Principle 1 (the operator's own use, now) and principle 2 (one operator,
simple boundaries that the structure enforces). The client is not a
harness interface: it has no memory, no persona proposals and no sleep,
so principle 10 does not apply to it. The operator said it needs no
memory system at this time.

## What it is

- One Rust binary, `lyrica-local`, in a new top-level folder `local/`
  (a Cargo crate; its component doc is `local/README.md`).
- It runs in one folder, **its folder**: the folder it is started in, or
  `--dir <path>`. Everything it reads and writes is in that folder.
- It talks only to model hosts it has paired with, on port 7236, by the
  host's mutual-TLS API. It has no other network code: no web search, no
  fetch, no update check, no telemetry, no crash reporter.
- Linux first (x86_64 and aarch64). macOS and Windows wait for a need,
  because the folder confinement below uses Linux features.

## Scope

In:

1. **Pairing** with one or more hosts, and unpairing.
2. **Chats**: many chats, each with its own model, saved encrypted in its
   folder; streamed answers; thinking level where the model has one; an
   optional system prompt per chat.
3. **Image generation**: create and edit, on a confirmed recipe, with
   progress. Results are saved in its folder.
4. **Image text translation**: read a picture's lines with Headless
   Koharu, translate them with a chat model, letter the picture, and save
   the result in its folder.
5. **Simple coding tasks**: in a chat, the model can list, read, search,
   write and edit files in its folder, and run a command there in a
   sandbox with no network.

Out (each waits for a need): memory, recall, sleep, persona files,
subagents, MCP servers, web access, video, speech, upscaling, host
management (downloads, settings, pins, recipes), any cloud model, and the
host's API access listener.

## Pairing and auth without lyricad

The client is one more paired client of the host, exactly as
host/PAIRING.md describes. The host needs no change: `/v1` and
`/host/v1` already answer any pinned client certificate.

- **Its key.** At first start in a folder, the client makes an ECDSA
  P-256 key and a self-signed certificate (`rcgen`). They are kept in its
  store (below), sealed like the chats. Each folder is a separate client
  with its own key, so the host's dashboard lists it on its own and can
  revoke it on its own.
- **Pair.** `lyrica-local pair <address> <code>` (or the same in the
  interface). It normalises the code as PAIRING.md says and refuses a bad
  one without contacting the host. It opens TLS 1.3, takes the host's
  SPKI fingerprint from the certificate presented, sends `POST /pair/v1`
  with `name` "Lyrica local on <machine name>", checks the host's proof
  in constant time, and only then pins the host's fingerprint, with the
  host's name and the address. The test vector in PAIRING.md is a unit
  test.
- **Every later connection** presents the client certificate and checks
  the host's SPKI fingerprint against the pin before anything is sent. A
  different fingerprint closes the connection and shows "This host's
  identity changed. Pair it again." No fallback, no re-pin.
- **TLS.** `rustls` with TLS 1.3 only, a custom server certificate
  verifier that accepts only the pinned SPKI (and, during pairing,
  records it), the client certificate always sent, and session
  resumption off (`Resumption::disabled()`), as PAIRING.md requires.
  HTTP through `reqwest` with that preconfigured `rustls` config. The
  build checks these crate APIs against their current docs.
- **Unpair.** `lyrica-local unpair <host>` sends `DELETE /pair/v1`, reads
  `401 unpaired` as done, and forgets the pin even if the host can't be
  reached.
- **Addresses** are where to look, as in PAIRING.md: a host may have
  several (LAN, tailnet name), tried in order, all checked against one
  pin.

## Where chats are stored

- In its folder, in `.lyrica-local/`. The model's file tools can't see
  or touch that folder (below).
- **No plaintext.** Each chat is one append-only file of records, each
  record sealed with XChaCha20-Poly1305 (`chacha20poly1305`). The key
  comes from a passphrase typed at start, through Argon2id (`argon2`;
  parameters from the RustCrypto docs and OWASP's current guidance,
  checked at build), with a random salt kept in `.lyrica-local/store`.
  The client key, the host pins and the chat list (titles too) are
  sealed the same way. No passphrase, no access: nothing to recover.
- Images and translated pictures are the operator's files and are saved
  in plain form in its folder (`images/`), as any file the operator makes
  there. The chat records only their file names.
- Nothing else is written: no log of message text, no temp files outside
  the store (writes go to a sealed file, then rename), core dumps off
  (`RLIMIT_CORE` 0), and a panic prints no message content. Errors show
  the host's `error.code` and `message`, never a prompt or an answer.
- The key stays in memory only while the client runs, zeroed on exit
  (`zeroize`).

## How the folder is confined

Three layers, each enough on its own for the case it covers:

1. **Paths.** Every path a tool takes is relative to its folder. An
   absolute path, `..`, or `.lyrica-local` is refused. Files are opened
   through `cap-std`, which opens beneath the folder (`openat2` with
   `RESOLVE_BENEATH` on Linux), so a symlink can't lead out.
2. **Landlock** on the whole process, at start, after the passphrase:
   read and write only in its folder; read only in `/usr`, `/lib`,
   `/etc` and `/dev/tty`-style devices it needs; TCP connect only to port
   7236 (Landlock ABI 4, Linux 6.7+). On a kernel without Landlock the
   client refuses to start unless `--no-landlock` is given, and then says
   on every start that only layer 1 holds. No quiet fallback.
3. **Commands** (the `run` tool) run under `bwrap`: its folder bound read
   and write as the working folder, `/usr` and friends read only, a fresh
   `/tmp`, no network (`--unshare-net`), no other home, `.lyrica-local`
   hidden by an empty tmpfs over it, a time limit (default 2 minutes) and
   an output cap. Without `bwrap` on the PATH there is no `run` tool, and
   the chat says so.

Local only, structurally: the only network the process may open is TCP
to port 7236, to hosts whose key it has pinned; sandboxed commands have
no network at all; images sent to a host are always inline (`data:` or
form parts), never a URL for the host to fetch.

## Coding tools

Given to a chat model with `tools` (only a model whose capabilities have
`tools`):

| Tool | Does |
|---|---|
| `list` | Files under a path, with sizes, at most 1,000 entries. |
| `read` | A text file, or a line range of it, at most 256 KiB. |
| `search` | Lines matching a pattern (Rust's `regex`, which runs in linear time) or plain text. |
| `write` | Writes a whole file. |
| `edit` | Replaces one exact string in a file; refused if it occurs zero or several times. |
| `run` | Runs a command in the sandbox above. Asks first, unless the chat is set to Auto. |

Writes don't ask: the folder is the boundary, and the operator chose it.
The agent loop is plain: send, stream, run the tool calls, send the
results, until the model stops or 50 steps pass.

## Images and translation

- **Create and edit**: `POST /host/v1/images/create` and `.../edit` with
  a recipe chosen from `GET /host/v1/recipes?state=confirmed`, sent as a
  form (host/API.md "Sending files"), tagged with `X-Lyrica-Job` and
  polled on `GET /host/v1/jobs/<token>` for progress. Saved as
  `images/<time>-<n>.png`.
- **Translate**: `POST /host/v1/koharu/read` with `as` chosen by the
  operator (`comic` or `picture`, never guessed). For `comic` the lines
  have text; for `picture` each line comes as a crop, read by a chat
  model with vision. A chat model translates the numbered lines into the
  language asked (one request, lines in, `{ line, to }` out), then
  `POST /host/v1/koharu/letter` letters them. Saved beside the source as
  `<name>.<language>.png`. A refusal for missing glyphs is shown with the
  host's words, and one retry asks the model to rewrite those lines.

## Host routes it uses

| Route | For |
|---|---|
| `POST /pair/v1`, `DELETE /pair/v1` | Pairing and unpairing. |
| `GET /host/v1/status` | Name, state (paused), version, whether Headless Koharu is there. |
| `GET /host/v1/models` | Chat models with their capabilities, context length and reasoning levels. |
| `POST /v1/chat/completions` | Chats, coding, reading crops, translating lines; streamed. |
| `GET /host/v1/recipes?state=confirmed` | Image recipes and what each does. |
| `POST /host/v1/images/create`, `/edit` | Images. |
| `POST /host/v1/koharu/read`, `/letter` | Image text translation. |
| `GET /host/v1/jobs/<token>` | Progress of an image job or a waiting chat. |

Nothing else. It sends no `X-Lyrica-Priority`, so it runs at `chat` like
lyricad. Main is fresh-install only: the client targets the host API on
main, and hosts must have run `install.sh` again. An older host's
unknown-field refusals are shown as they come.

## Interface

A terminal interface (`ratatui`), plus a few subcommands for scripts.
The operator approves the mockup before it is built; UI review judges it.

```
┌ Chats ───────────┬ Fix the build ─ Qwen4 35B · mystria ───────────┐
│ ▸ Fix the build  │ > why does cargo test fail?                     │
│   Menu in Korean │ The test reads a file outside the folder …      │
│   Poster ideas   │ ▸ read src/lib.rs                               │
│                  │ ▸ run cargo test   [Allow] [Deny]               │
│ + New            │                                                 │
├──────────────────┴─────────────────────────────────────────────────┤
│ Message                                          Ctrl-P commands   │
└────────────────────────────────────────────────────────────────────┘
```

- Left: chats, newest first; `n` new, `r` rename, `d` delete (asks).
- Right: the chat, with tool calls folded to one line each.
- `Ctrl-P` opens a command list: Model, Host, System prompt, Thinking,
  Auto run, Create image, Edit image, Translate image, Pair host, Hosts.
- Subcommands: `pair`, `unpair`, `hosts`, `image create`, `translate`,
  for use without the interface.

Labels and messages follow docs/ux.md section 4 (terse, no chat voice),
though the client is not part of the web interface.

## How it is built and checked

- A CI job builds `local/` and runs `cargo test` and `cargo clippy`
  only when `local/` changes.
- Tests: the PAIRING.md vector; a pin mismatch closes the connection
  before a byte is sent (against a test TLS server); path refusals
  (absolute, `..`, symlink out, `.lyrica-local`); a sealed chat round
  trip, and a wrong passphrase failing; a store file containing none of
  a message's text.
- One manual run against a real host (mystria): pair, chat, a coding
  task, an image, a translation.

## Docs it touches

`local/README.md` (new, the component doc); AGENTS.md's folder table;
host/PAIRING.md, which says "Lyrica server" where it means any paired
client; DESIGN.md, "Models and endpoints", one paragraph on the client;
docs/guides/, a short section on installing and pairing it (the Operator
docs thread). This brief is deleted when the build merges.

## Open questions for the operator

1. The terminal interface above, or a plain line-by-line prompt with `/`
   commands (smaller, no layout)? Recommended: the terminal interface,
   for switching between several chats.
2. Linux only for now? Recommended: yes.
3. Passphrase at every start, as above? Recommended: yes; a keyring can
   come later.

## Handoff

Done: this brief. Next: the operator's approval and answers above, then
the build on its own branch, then PR review (host boundary, security)
and UI review (the terminal interface).
