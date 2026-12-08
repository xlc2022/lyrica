# Brief: Lettering, a headless image translator on the model host

**Status:** Brief only. The security audit of the Koharu crates has
reported and its findings are folded in (section "Security"); building can
start.

**Thread:** "Build a headless image translator from Koharu". **Branch:**
`claude/project-thread-86kq2m`. **Model:** Opus. Needs PR review (the host,
downloads, the cloud boundary) and UI review (one new host model row).

**Read first:** AGENTS.md; DESIGN.md, "Models and endpoints" and "Images";
docs/models.md, "Image translation" (`image.translate`); docs/contracts.md,
`translateImage` and the `image` tool's `translate` action; host/README.md
and host/API.md ("Image models", "Downloads"); host/speech/Dockerfile and
host/comfyui/Dockerfile (how a pinned backend is built); the audit
`/mnt/project-files/audits/koharu-0.117.0-privacy.md` (project files, not
in the repo); the test notes `/mnt/project-files/translate-test/tools/notes.md`.

## Why

The operator reads manga, notes and signs in Chinese, Japanese and Korean
and wants them in English, in place, from a thread (principle 1). The
`image.translate` task today sends exact replacements to a diffusion edit
model, which handles one bubble at a time, writes English sideways over
vertical text and takes about 17 to 80 s a crop. On the operator's test
pages, Koharu (MIT OR Apache-2.0, Rust) translated whole manga pages cleanly
in about 4.4 s a page on a 3090, using 1.7 GB of GPU memory. Its shipped
desktop app is unusable for private content (always-on Sentry session
replay, screenshots, machine ID; see the audit), but its backend crates are
separable from the app. The operator chose to build Lyrica's own headless
service from those crates rather than run the app.

## What Koharu's backend does and doesn't do (from the tests)

- **Comics: very good.** Detects bubbles and text (koharu-layout-highres),
  reads them (Hayai OCR), cleans them (LaMa), picks a lettering style
  (YuzuMarker font detection) and typesets the English to fit.
- **Signs, photos, covers: not usable as is.** It missed green road signs
  entirely, garbled one sign, erased and retyped a logo, and letters
  everything in a comic font.
- **Names** come out transliterated, not the series' own names. A glossary
  fixes that, and only the translator can apply it.

So Lettering takes Koharu's detection, OCR, cleaning and typesetting, and
leaves the translating to Lyrica.

## What

### 1. The service: `lettering`, a container on the model host

A small Rust server of our own (`host/lettering/`, a few hundred lines)
built against a pinned subset of Koharu's crates. It sits on the host's
internal `models` network like `speech`: no route out, reached only through
`host-api`.

- **Source:** Koharu at tag `0.117.0`, commit
  `d72fc4d7` (full hash pinned in the Dockerfile), fetched once at build
  time the way host/comfyui/Dockerfile fetches ComfyUI. The repo keeps only
  our server, its `Cargo.lock` and our patches (`host/lettering/patches/`),
  not 60k lines of copied code (principle 8; deleting code is progress).
  Moving to a newer Koharu is a reviewed bump of one commit hash and the
  patches.
- **Crates kept:** koharu-scene, -pipeline, -ml, -renderer, -runtime,
  -config, -torch, -torch-sys, -leptonica, -bindgen.
- **Crates removed before the build**, and checked absent from the binary:
  koharu (app), koharu-desktop (Tauri, CEF), koharu-sentry, koharu-agent
  (MCP; our API replaces it), koharu-canvas, koharu-psd, koharu-llm,
  koharu-llama(-sys), koharu-diffusion(-sys). The `sentry` crate must not
  appear in `Cargo.lock`.
- **Patches**, each small and named for what it removes:
  1. pipeline: drop the `translate` stage and its `koharu-llm`/`rig`
     dependency; translations come in as scene edits.
  2. pipeline: strip the `sentry.op` span fields (`src/event.rs`).
  3. ml: drop the diffusion inpainters (Qwen-Image, FLUX Klein) and their
     `koharu-diffusion` dependency; LaMa only. Diffusion clean-up, if
     wanted later, goes through the host's ComfyUI, which already has it.
  4. runtime: no downloads at run time. Models resolve from the host's
     models folder (read-only mount) by the files the host downloaded and
     checked; libtorch and Koharu's C shim come from the image. Any path
     that would fetch fails with an error instead.
  5. scene: the project store is plaintext SQLite (`src/store.rs`);
     sessions open in memory only (SQLite `:memory:`), never a file.
  6. config: drop the `age`-based secrets module (two crypto advisories,
     and Lettering holds no secrets).
  7. renderer: drop the font catalog download (below).
- **Build:** `cargo build --locked --offline` after `cargo fetch --locked`,
  so every crate is checked against `Cargo.lock`'s checksums; `serde_json`
  is raised to 1.0.157 or later in our lock (RUSTSEC-2026-0649/0650).
  Koharu's prebuilt libtorch and C shim releases are **not** used: libtorch
  comes from PyTorch's official 2.15.0 CUDA wheel (pinned with
  `--require-hashes`), and the shim (koharu-rs/torch `shim/`, about 1,900
  lines, MIT OR Apache-2.0) is compiled in the Dockerfile from a pinned
  commit against that libtorch and the PyTorch v2.15.0 source tree (fetched
  by sha256). The image is built in CI and
  pinned by digest like the others. CUDA first (the host's existing CUDA 13
  base); ROCm and CPU later if wanted.
- **Run time:** read-only root, tmpfs `/tmp`, user 10001, no network,
  `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` and `HF_HUB_OFFLINE=1` as a second
  lock. Logs carry stage names, timings and counts only: never OCR text,
  translations or file names (the hard rule on plaintext).
- **GPU:** one more server kind for placement, like `speech`, about 1.7 GB
  at peak. It unloads its models after the host's usual idle time, and a
  job waits for the GPU through the host's scheduler.

### 2. Host API

Two routes on `host-api`, at `image` priority, cancelled when the client
disconnects. Images go in and out as they do for edits today.

- `POST /host/v1/lettering/read` `{ image }` →
  `{ blocks: [{ id, box, vertical, text, kind }] }`: detection and OCR.
  `kind` is `dialogue`, `narration` or `sfx`.
- `POST /host/v1/lettering/letter`
  `{ image, blocks: [{ box, vertical?, to, font? }] }` → the PNG:
  segmentation inside each box, LaMa clean-up, typesetting of `to` level,
  whatever the source direction. A block with no `to` is left untouched.
  Taking boxes, not ids, keeps the service stateless (nothing kept between
  calls) and lets boxes come from somewhere else (section 4).
- `/host/v1/models` and status report the lettering service and its models
  like the speech models; the dashboard lists them in the image models
  table (one row, "Lettering", with its parts).
- A starter downloads its models with their sha256s, by the usual download
  rules and record.

### 3. Lyrica: she translates, the host letters

The `image.translate` task gains a second kind of model: a host's
Lettering service, listed in Image translation beside edit recipes.
No new tool (the tool budget) and no new task.

- `image` tool, new action `read` (`image`): the host reads the picture
  and she gets numbered lines (text, direction, kind). Recorded as
  `image.translate`.
- `translate` with Lettering: `lines` carry the read line's number and her
  English (`{ line, to }`); the tool sends the boxes back with her text to
  `letter`. Her own model does the translating, inside her turn, so the
  thread's local-only switch, the cloud boundary and her memory of the
  series' names all apply with no new path (the boundary rule: model calls
  only through `core/models`, never from the host). A glossary is just her
  context: names she has learned or been told.
- With an edit recipe instead, `translate` works as today.
- The translate-image skill says when to read first, and to keep lines
  that are already English.

### 4. Pictures that aren't comics (second PR)

Koharu's detector misses signs. For a photo, a sign or a cover, she reads
the picture herself with her `vision` model (Look at images) and passes
lines with boxes; `letter` then cleans and letters only those boxes, in a
plain sans font (Noto Sans and Noto Sans CJK), keeping the original
colour. Lines already in English, logos and arrows are left alone by
leaving them out. Whether LaMa's clean-up is good enough on photos, or
these go to the host's ComfyUI edit model for clean-up, is decided by a
test on the operator's sign and cover pictures before the second PR.

## OCR choice

Licences are not a constraint: the operator has said Lyrica will never be
commercial, so non-commercial model licences are acceptable. OCR is chosen
on quality. Koharu ships three recognisers:

| Model | Languages | Licence | Note |
| --- | --- | --- | --- |
| Hayai OCR v2.7 Supernova (default) | ja, zh, ko, en | Apache-2.0 | Top of JMangaBench (model card); crops only, so it needs the detector |
| Manga OCR AR | ja (manga) | CC BY-NC-SA 4.0 | Experimental |
| Baberu OCR | per its card | Apache-2.0 | DINOv2-based |

**Agreed test before defaults are picked (the operator, 2026-12-08):**

- Comics: Hayai OCR against Manga OCR AR on the operator's five manga
  pages. Hayai is the likely default (it read the test pages cleanly and
  also reads zh, ko and en).
- Signs, documents and photos: Qwen3.5 4B (her `vision` model) against
  PaddleOCR-VL as the reader. Koharu's comic layout model missed the
  street signs, so detection there needs either a scene-text detector
  (PaddleOCR's detector) or boxes from the vision model; the same test
  decides which.

The service takes the recogniser as a setting, so a swap is one line. If
PaddleOCR wins for pictures, its detector and reader join the Lettering
container as a second, non-Koharu stage; that is decided with the
section 4 test, not in the first PR.

## Models and files

All pinned by Hugging Face commit in Koharu's source and downloaded by the
host with a recorded sha256:

| Part | Repository @ commit | Licence |
| --- | --- | --- |
| Detector | mayocream/koharu-layout-highres @ 68077eb0 | Apache-2.0 |
| OCR | JustANormalTinkerer/hayai-ocr-v2.7-supernova @ b00317ed | Apache-2.0 |
| Clean-up | mayocream/lama-manga @ f91c85b2 | MIT |
| Font style | mayocream/yuzumarker-fontdetection @ c58f09e7 | MIT |
| libtorch + shim | koharu-rs/torch release (tag from koharu-torch-sys) | BSD-3-Clause / MIT OR Apache-2.0 |

**Fonts:** Koharu's font catalog (`mayocream/fonts`) holds commercial fonts
(Adobe, Helvetica and others) with no licence for redistribution. Lettering
does not download it. It ships open fonts in the image instead: Noto Sans,
Noto Sans CJK and Noto Serif (OFL), plus OFL comic lettering fonts chosen
for the dialogue, narration and SFX styles. The YuzuMarker style picks
among those.

**Notices:** Koharu's LICENSE-MIT and LICENSE-APACHE, and the BSD-3-Clause
notice that koharu-pipeline declares, go into the image under
`/usr/share/doc/lettering/` and into `host/lettering/NOTICE`.

## Security

The operator asked to be certain the code backing this is secure. The
security audit of 0.117.0 (`/mnt/project-files/audits/koharu-0.117.0-security.md`,
project files) found the following; each is answered here.

| Finding | Severity | Answer |
| --- | --- | --- |
| koharu-runtime downloads libtorch, a custom C shim, llama.cpp, stable-diffusion.cpp, CUDA wheels and ROCm as unhashed archives and loads them with `libloading` | High | Patch 4: no run-time downloads. llama.cpp and stable-diffusion.cpp are gone with their crates. libtorch from the official hashed wheel, the shim built from source, both in the image. |
| Libraries and models load from `~/.cache/koharu/store`, which the same user can write | High | Libraries live under `/opt/lettering` in a read-only, root-owned image; models come from the host's models folder mounted read-only; the service runs as 10001. |
| `serde_json` 1.0.154 (RUSTSEC-2026-0649/0650) | Medium | Raised in our lock. |
| `koharu-config`'s `age` secrets (two crypto advisories) | Medium | Patch 6 drops it. |
| Hosted LLM providers (ChatGPT, Copilot, Grok, LM Studio) | Medium | `koharu-llm` is not built at all (patch 1). |
| Plaintext SQLite projects | Medium | Patch 5: in memory only. |
| About 460 `unsafe` FFI sites | Review | Only torch (54, plus hand-written `Send`/`Sync`), runtime (43, most removed by patch 4) and renderer (8) remain. The build PR reviews each remaining site line by line, lists them in the PR, and runs the service's tests under AddressSanitizer once. |
| MCP server | Info | Not built; the host API replaces it. |
| OCR text and model output are outside text | Info | `read` results reach her as outside text in the tool result, like a fetched page. |
| `sentry.op` span fields; implicit HF token | Info | Patch 2; `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` (and no network). |

Confirmed fine by the audit: zip and tar extraction, the `image` crate's
allocation cap (koharu-renderer `pixels.rs`), no subprocesses, no regexes,
rustls, sandboxed minijinja, HF models pinned by commit (Lettering adds a
per-file sha256). koharu-leptonica has no `unsafe`. Archive and PDF import
lived in the dropped desktop crate and are out of bounds here.

Also settled by the design:
- No network in the container, so no telemetry, update check or download
  can leave the host, even after a future Koharu bump.
- Inputs are images Lyrica already holds; the service never opens a path
  from a request, and refuses images over the host's size limit.

## Docs the build updates

host/README.md and host/API.md (the service and routes); docs/models.md
and docs/contracts.md (`image.translate` with Lettering, the `read`
action); DESIGN.md, "Images"; docs/ux.md (the Lettering row in the
host's image models); the translate-image skill; the operator guide for
model hosts (via the Operator docs thread). This brief's status and
handoff.

## Tests

- Unit: the tool's `read` → `translate` round trip against a fake host,
  including a local-only thread (no cloud call) and a refused line number.
- Host: the routes against a stub server; the container starts with no
  network and fails cleanly when a model file is missing.
- One measured run on the operator's five manga pages on a GPU host
  (lunasa), compared with the Koharu app's output in the test sheets.

## Out of bounds

- Koharu's desktop app, MCP server, gallery, sign-ins, LLM providers and
  diffusion inpainters.
- Translation on the host.
- Video, PDF or archive import (one picture in, one out).

## Open questions

- The OCR and detector picks, from the agreed test (above).
- Section 4's clean-up for photos: LaMa or ComfyUI edit, by test.

## Handoff

Done: this brief, with the security audit folded in. Next: build sections
1 and 2 (host) and 3 (Lyrica) in one PR, with the `unsafe` review in its
description; run the agreed OCR test; then section 4 in a second PR.
