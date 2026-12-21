# Brief: Headless Koharu, a headless image translator on the model host

**Status:** Iterating on GPU runs. The host service, its wiring, the image
tool's `read` and `translate`, the UI, and the initial picture-lettering
fixes are merged (#1386–#1398); awaiting the next Lunasa GPU run for the
remaining lit-sign smudges and follow-ups (see Handoff). Renamed from
"Lettering" at the operator's request: users see **Headless Koharu**, the
code says `koharu`.

**Thread:** "Build a headless image translator from Koharu". **Branch:**
`claude/project-thread-86kq2m`. **Model:** Opus. Needs PR review (the host,
downloads, the cloud boundary) and UI review (one new host model row).

**Read first:** AGENTS.md; DESIGN.md, "Models and endpoints" and "Images";
docs/models.md, "Image translation" (`image.translate`); docs/contracts.md,
the `image` tool; host/README.md and host/API.md ("Image models",
"Downloads"); host/speech-qwen/Dockerfile (how a pinned backend is built);
the audits `/mnt/project-files/audits/koharu-0.117.0-privacy.md` and
`koharu-0.117.0-security.md` (project files, not in the repo); the test
notes `/mnt/project-files/translate-test/tools/notes.md`; the approved
mockup `/mnt/project-files/mockups/image-translation-pipelines.html`.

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

So Headless Koharu takes Koharu's detection, OCR, cleaning and typesetting, and
leaves the translating to Lyrica.

## What

### 1. The service: `koharu`, a container on the model host

A small Rust server of our own (`host/koharu/`, a few hundred lines)
built against a pinned subset of Koharu's crates. It sits on the host's
internal `models` network like `speech`: no route out, reached only through
`host-api`.

- **Source:** Koharu at tag `0.117.0`, commit
  `d72fc4d7` (full hash pinned in the Dockerfile), fetched once at build
  time the way host/comfyui/Dockerfile fetches ComfyUI. The repo keeps only
  our server, its `Cargo.lock` and our patches (`host/koharu/patches/`),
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
     and Headless Koharu holds no secrets).
  7. renderer: drop the font catalog download (below).
- **Build:** `cargo build --locked --offline` after `cargo fetch --locked`,
  so every crate is checked against `Cargo.lock`'s checksums; `serde_json`
  is raised to 1.0.157 or later in our lock (RUSTSEC-2026-0649/0650).
  Koharu's prebuilt libtorch and C shim releases are **not** used: libtorch
  comes from PyTorch's official 2.15.0 CUDA wheel (pinned with
  `--require-hashes`), and the shim (koharu-rs/torch `shim/`, about 1,900
  lines, MIT OR Apache-2.0) is compiled in the Dockerfile from a pinned
  commit against that libtorch and the PyTorch v2.15.0 source tree (fetched
  by sha256). CMake comes from PyPI by hash (the shim needs 3.27; bookworm
  has 3.25). The image is tagged by its folder's content (host/prebuilt.sh)
  and pulled by digest like the other prebuilt images; CI (prebuilt-images.yml)
  skips a tag already published. The operator asked that the first image
  not be built on GitHub's runners: it is built on Lunasa, sent over HTTP
  to rocketcress, and pushed to ghcr.io from there. CUDA only (PyTorch
  2.15's CUDA 13.2 libtorch, Turing and newer); ROCm and CPU later if
  wanted.
- **Run time:** read-only root, tmpfs `/tmp`, user 10001, no network,
  `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` and `HF_HUB_OFFLINE=1` as a second
  lock. Logs carry stage names, timings and counts only: never OCR text,
  translations or file names (the hard rule on plaintext).
- **GPU:** one model, `koharu` (kind `translate`, server `koharu`), placed
  by the host's scheduler on one GPU that allows **images**, about 2.5 GB.
  `/load {gpu}` picks the device once per process; unloading, or moving it
  to another GPU, exits the server and Docker starts it again, so nothing
  of a picture outlives a load.

### 2. Host API

Two routes on `host-api` (host/API.md, "Headless Koharu"), at `image`
priority:

- `POST /host/v1/koharu/read` `{ image, recognizer? }` →
  `{ scan, width, height, lines: [{ line, box, vertical, kind, text, language }] }`:
  detection and OCR. `kind` is `text` or `sfx`; `box` is x, y, width,
  height in pixels. The server keeps the scan (the picture and what it
  found) in memory for 15 minutes, at most 8 at once, oldest out first;
  never on disk.
- `POST /host/v1/koharu/letter` `{ scan, lines: [{ line, to }], language? }`
  → the PNG: segmentation inside each named line's box, LaMa clean-up,
  typesetting of `to` level, whatever the source direction. Lines left out
  stay untouched. A scan the server no longer holds answers 404
  `not_found`, and the caller reads again.
- Keeping the scan (rather than taking boxes back) lets Koharu's own
  segmentation masks and font styles carry from read to letter. Section 4
  adds boxes from elsewhere (below).
- `/host/v1/models` lists the model once every pinned file is in the
  models folder at its size. The image starters list it as a starter
  (`headless-koharu`, family Translation, does `translate`, a part per
  repository); installing it downloads the missing files at their pinned
  commits, checked against the hub's SHA-256, and makes no recipe. That
  list (`host/starters/koharu/headless-koharu.json`, read by
  `host/src/koharu.ts`) is the only one: the server's runtime,
  with the models folder read-only and no network, reads a file by its
  repository and name and fails loudly when it is missing (a second hash
  check there and a second list were dropped, the operator's call,
  2026-12-08).

### 3. Lyrica translates, the host letters

`image.translate` lists only translation pipelines (offerings with
`translates`, a host's Headless Koharu): edit recipes left it, as the
operator decided with the approved mockup. No new tool (the tool budget)
and no new task.

- `image` tool, action `read` (`image`): the first pipeline on the list
  reads the picture and returns numbered lines to the agent (text, direction, kind,
  language). Recorded as `image.translate`. The tool remembers, in memory
  and by image path, which pipeline holds the scan; never the text.
- `translate` (`image`, `lines: [{ line, to }]`): the agent's translations go back
  to that same pipeline only (no fallback: no other host holds the scan).
  Translation happens in the agent's turn, so the thread's local-only switch,
  the cloud boundary and memory of a series' names all apply
  with no new path. Seeds, masks and edit settings are refused.
- The image tool's guidelines say to read, check the OCR against the picture,
  correct errors, translate keeping names, letter by number, and check the result
  (a translate-image skill until section 4 folded it in).
- UI (approved mockup): Tasks and the thread drawer list only pipelines;
  Image models gets a **Translation** group (a row per pipeline, a block
  per host with its parts, Download the missing parts, Delete model…);
  Download image model's **Does** gains **Translate**; the host dashboard
  lists it among image models and on its GPU while loaded.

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
- Signs, documents and photos: Qwen3.5 4B (the `vision` model) against
  PaddleOCR-VL as the reader. Koharu's comic layout model missed the
  street signs, so detection there needs either a scene-text detector
  (PaddleOCR's detector) or boxes from the vision model; the same test
  decides which.

The service takes the recogniser as a setting, so a swap is one line. If
PaddleOCR wins for pictures, its detector and reader join the Headless Koharu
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

**Fonts:** Headless Koharu letters with Koharu's own font catalog
(`mayocream/fonts` @ 304901a8, a Hugging Face dataset: `index.json` and the
66 faces of the 29 families Koharu's config names, about 340 MB). The model
host downloads it as a part of the starter, pinned and checked like the
models, into `lyrica/huggingface/datasets/mayocream/fonts/`; the image holds
no fonts. The catalog holds commercial fonts with no licence to
redistribute them, so it is for the operator's own use and is never shipped
in an image (the operator's decision; Lyrica is not distributed). There is
no fallback font: a face that won't load fails the letter call, and a catalog
that didn't load is tried again on the next call (patch 06).

**Style detection** (YuzuMarker reading each line's lettering style, and the
letter picking a face to match) is off by default, as in Koharu's app, so
every line is lettered in CCWildWords: on, it read plain speech bubbles as
handwriting and mixed a hand font in. The model's `styles` setting on each
host turns it on (Image models, Headless Koharu, **Style detection**).

**Notices:** Koharu's LICENSE-MIT and LICENSE-APACHE, and the BSD-3-Clause
notice that koharu-pipeline declares, go into the image under
`/usr/share/doc/koharu-headless/` and into `host/koharu/NOTICE`.

## Security

The operator asked to be certain the code backing this is secure. The
security audit of 0.117.0 (`/mnt/project-files/audits/koharu-0.117.0-security.md`,
project files) found the following; each is answered here.

| Finding | Severity | Answer |
| --- | --- | --- |
| koharu-runtime downloads libtorch, a custom C shim, llama.cpp, stable-diffusion.cpp, CUDA wheels and ROCm as unhashed archives and loads them with `libloading` | High | Patch 4: no run-time downloads. llama.cpp and stable-diffusion.cpp are gone with their crates. libtorch from the official hashed wheel, the shim built from source, both in the image. |
| Libraries and models load from `~/.cache/koharu/store`, which the same user can write | High | Libraries live under `/opt/koharu` in a read-only, root-owned image; models come from the host's models folder mounted read-only; the service runs as 10001. |
| `serde_json` 1.0.154 (RUSTSEC-2026-0649/0650) | Medium | Raised in our lock. |
| `koharu-config`'s `age` secrets (two crypto advisories) | Medium | Patch 6 drops it. |
| Hosted LLM providers (ChatGPT, Copilot, Grok, LM Studio) | Medium | `koharu-llm` is not built at all (patch 1). |
| Plaintext SQLite projects | Medium | Patch 5: in memory only. |
| About 460 `unsafe` FFI sites | Review | Only torch (54, plus hand-written `Send`/`Sync`), runtime (43, most removed by patch 4) and renderer (8) remain. The build PR reviews each remaining site line by line, lists them in the PR, and runs the service's tests under AddressSanitizer once. |
| MCP server | Info | Not built; the host API replaces it. |
| OCR text and model output are outside text | Info | `read` results reach the agent as outside text in the tool result, like a fetched page. |
| `sentry.op` span fields; implicit HF token | Info | Patch 2; `HF_HUB_DISABLE_IMPLICIT_TOKEN=1` (and no network). |

Confirmed fine by the audit: zip and tar extraction, the `image` crate's
allocation cap (koharu-renderer `pixels.rs`), no subprocesses, no regexes,
rustls, sandboxed minijinja, HF models pinned by commit (the host checks each
download against the hub's hash). koharu-leptonica has no `unsafe`. Archive and PDF import
lived in the dropped desktop crate and are out of bounds here.

Also settled by the design:
- No network in the container, so no telemetry, update check or download
  can leave the host, even after a future Koharu bump.
- Inputs are images Lyrica already holds; the service never opens a path
  from a request, and refuses images over the host's size limit.

## Docs the build updates

host/README.md and host/API.md (the service and routes); docs/models.md
and docs/contracts.md (`image.translate` with Headless Koharu, the `read`
action); DESIGN.md, "Images"; docs/ux.md (the Headless Koharu row in the
host's image models); the image tool's guidelines; the operator guide for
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

## Section 4: pictures other than comics, and fixing one line

Built in the second PR. Decided by the operator on 2026-12-08 after the OCR
test on Lunasa: Hayai stays the comic reader; for signs, documents and
photos Qwen3.5 4B read best (it got a half-hidden sign that PaddleOCR-VL
missed; PaddleOCR-VL looped on manga), so it is the picture reader, and
Koharu's comic layout model, which missed the street signs, stays
comics-only. Nothing replaces Koharu's own OCR for comics.

**Two routes, one tool.** `image` action `read` takes a required `as`:
`comic` or `picture`. The agent picks from the request and the picture.
A wrong pick returns a bad read, not a silent switch.

- `comic`: as now (Koharu's detector, Hayai, lama-manga).
- `picture`: the host finds the lines with PaddleOCR's PP-OCRv5 server
  detector (ONNX, run by ONNX Runtime on the CPU inside the koharu
  container, `host/koharu/textfind/`, a `Detector::PpOcrV5` in patch 08;
  the library from the official `onnxruntime` 1.32.0 wheel, pinned by
  hash as libtorch is, with its telemetry off, the operator's rule) and
  answers them with their boxes and crops (PNG, base64). Pre- and
  post-processing follow the model's `inference.yml` (long side 960) and
  PaddleOCR's DBPostProcess: each region as its smallest turned rectangle
  grown by 1.5 of that rectangle's area over its perimeter. An upright box
  around a line tilted 20° in perspective came out two to three times its
  height, overlapping its neighbours. PaddleOCR's OCR pipeline runs the
  detector at the picture's own size up to 4000 pixels; on the CPU a
  12-megapixel photo took about 55 s and 9.7 GB that way, and the hutong
  sign's lines came out the same at 960, so 960 stays. Each line
  carries its turn and its glyphs' colour (the median of the inkiest half
  of its ink) into Koharu's layout (patch 09), which Koharu's own measure
  misread on photos; the scan is made
  in the same read, a block per line. Each block's mask is the line's
  glyphs: its region of the detector's map grown by the unclip distance
  (so a tilted line takes none of its neighbours'), an Otsu split of the
  region's core, the ink the side whose pixels reach the region's rim
  less (the ground surrounds the glyphs; where the two are within a tenth,
  the rim's majority), in parts
  that reach the core, or that the region holds whole, reach the line's
  own text (the core grown by 0.6 of the unclip distance, about where
  DBNet's 0.4 shrink put the text's edge) and touch no other line's
  pixels on the map: a glyph's stroke apart from the rest of it (the
  foot of 全 on a manual's title) was left on the page, while a kept
  English line under a Chinese one stays. The ground is split again, up to twice, and a part
  well apart from the rest (48 levels), at least 2% of the core and under
  10% of the rim joins the ink: a manual's line of black Latin and grey
  Chinese split once left the Chinese uncleaned. The mask then reaches
  0.3 of the unclip distance past the ink (`RIM`; the distance was 21
  pixels on a shop sign's 50 pixel glyphs, so 6 pixels), within the region and off other lines, before Koharu's
  fixed 3 pixel grow: a shop sign's raised letters left grey letter
  shapes where their bevel lay past the mask; with it, Lunasa's eight
  pictures came out clean and nothing else was eaten (#1400). The image tool has the thread's `vision` model
  (Look at images; Qwen3.5 4B) read each crop, one a call
  (extension/src/look.ts `readLines`). With no vision model, `read` stops
  and says so.
- Clean-up for a picture is a general LaMa (big-lama, Apache-2.0,
  safetensors), a new starter part; lama-manga smears photos. Only the
  lines sent for lettering are cleaned, so logos and text already in the target
  language stay.
  big-lama's weights are lama-manga's under a `model.generator.` prefix,
  so Koharu's LaMa loads them as a second inpainter variant.
- Letter is the same call for both.

**Fixing one line.** Lettering the same scan again with one line changed
already leaves every other line byte-identical (checked on Lunasa: the
page's difference stayed inside the one bubble). Koharu's placement sets
a text that its balloon holds at under `NEAR` of the chosen size to
`fit: none`, so it runs past the balloon rather than shrink (placement
`size.rs`, `reach`); that is what spilled "Everyone's so amazing!". So
`letter` takes, per line, an optional `size` (the text's size in pixels,
`translation.style.chars.size`) and `fit` (`shrink` to keep it inside its
room, `none` to let it run past), applied after placement, and its
`Koharu-Lettered` header says each line's drawn size, fit and whether it
overflows (the renderer's own `overflowed`), so the agent can catch a spill. The tool says when: a line that overflowed, or one the
person says is wrong, is lettered again alone, smaller or with more room.

A size given to a comic line that placement left on best fit (which grows
to fill its room past any size) also sets it to shrink, or the size was
ignored (Lunasa, 2026-12-08: 14 asked, 26.6 drawn). A picture's line
isn't placed as Koharu places a text outside a balloon, in the widest free
box around it at the page's size, which on a sign is the whole sign and
changes with every other line lettered: it is set in its own detected box,
grown by a quarter of its size each side but no further than where the
box of any other line on the page begins, lettered or kept (halfway
into an overlap, as a detector's loose boxes of stacked lines overlap;
`clear_of`, which turns each neighbour's own corners into the line's
frame: the upright page box around a turned neighbour cut a sign's
stacked tilted lines to nothing, at 4 to 6 pixels, on Lunasa), turned as its source is, at the size asked or its source's
measured one, shrinking to fit (`in_own_box` in the server), so its
report's `overflows` is against that box. A line that runs past its box at
its set size first grows into the free ground around it (`free_space`:
a strip at a time, up to its size each side, while 97% of the strip is
within tolerance of the ground read inside its own box past its glyphs,
then `clear_of` again), so a long translation wraps where the sign has
room: the operator's pick (2026-12-08) for lines that would otherwise
shrink. A ground read on the room's edge instead let a Hutong line grow
over the sky and its neighbours. Koharu stops shrinking at half
a text's size; a picture's line still running past its room is set again
at the size it shrank to, up to six times (`fit_down`), so it always fits
unless it can't at 4 pixels, and its report's `small` says when it drew
under half its set size: the operator's pick (2026-12-08) after a sign and
a menu each ran a dozen lines over their neighbours, over leaving the
overflow for Lyrica to fix line by line. A picture's line is measured
as one line along its box at the detector's turn (patch 09,
`line_typography`): Koharu's test for text standing in columns, meant
for a comic balloon, read a widely spaced 使用说明书 as five columns, at
7 pixels for its 30. It is lettered in Helvetica Neue LT Pro (55, 65 and 75 from Koharu's
font dataset, three more host font files), medium or bold as its source
is heavy, in its source's ink with no outline: the operator's pick
(2026-12-08) over Noto Sans and over the comic face, whose white outline
read as comic lettering on a sign. A translation with characters the face
has no glyph for is refused, line by line, rather than drawn as boxes or
in another face (the operator ruled out fallback fonts).

**Glossary.** The tool tells the agent to keep one glossary per series in
the workspace (`glossary/<series>.md`: source spelling, English, a note)
and translate with it. The agent can infer entries, search, or ask the
person, depending on what the person asks for. There is no built-in cue
to search. A correction from the person
updates the glossary first, then the pages it touches are lettered again.

**The skill goes.** translate-image's points move into the `image` tool's
guidelines in a few sentences (check the read against the picture, keep
lines short, names in the target's own letters (a refused line is
rewritten and sent again), read again when a scan has gone, no edit model instead, the
two routes (look first at an unseen picture, since a comic read as a
picture loses its balloons), the glossary, one-line fixes). Scans still last 15 minutes
(the operator, 2026-12-08).

**Lunasa test (2026-12-08):**

| | Qwen3.5 4B boxes | PP-OCRv5 server det |
| --- | --- | --- |
| Sign 2 | regions only, missed small English lines, unstable | all 14 lines, tight, stable |
| Manual | titles only, fine print misplaced, unstable | all 9 lines incl. fine print |
| Sign 1 (250 px) | mostly wrong places | all 12 lines, tight |
| Time | 2.5 to 8.4 s | 0.22 to 0.34 s (CPU) |

PP-OCRv5: PaddlePaddle/PP-OCRv5_server_det_onnx @ dcf248c4, Apache-2.0
(long side 960, DB thresh 0.3, box 0.6, unclip 1.5, from its
`inference.yml`). Our Rust port found the same 14 and 10 lines on the
sign and manual sheets (2.2 s in a debug build on the cloud CPU). Clean-up: big-lama
(AEmotionStudio/lama-inpainting @ d194c093, `big-lama.safetensors`,
sha256 12cb5eb5…8e16, 204,348,820 bytes, keys under `model.generator.`)
kept a sign panel and the manual's logo area clean where lama-manga
smeared them; both damage an arrow under an overlapping box, which
Koharu's glyph masks inside the box should avoid.

## Open questions

- On a two-tone sign, a line whose region crosses a panel's edge, or one
  under branches, can still take some of the edge or the leaves into its
  mask; Big-LaMa redraws them.

## Handoff

The first PR (#1386, bae083cc) is merged: the service, host wiring,
starter with Koharu's fonts, Style detection setting (off by default),
`read` and `translate`, the Translation group. ASan on Lunasa was clean.

Section 4 (above) is merged (#1388, 5b0a3e25; the crop decode fix
#1389). The Lunasa run on it (2026-12-08) found a comic or picture line's
`size` ignored, picture lines lettered across the whole sign and moving
each other, the comic face with a white outline on signs, and a
document line only partly cleaned (its grey Chinese lost to one Otsu
split); the fixes are on branch
`claude/koharu-picture-lettering-*`. #1391 merged (46d8678b); its Lunasa run failed every
picture letter: the runtime didn't pin the three Helvetica Neue files
(the runtime and the host each kept a list; now only the host does), and the server laid out on an async worker, where
loading a face (catalog.rs blocks on its own runtime) panics and drops the
call; it now letters on a blocking thread and a panic fails the call
loudly (#1393, 7fe7feb6). Its Lunasa run lettered every line and the
size check passed, but lines ran over kept lines and each other while
reporting no overflow, a title came out at 7 pixels, and the clean-up
left stray strokes; the fixes (`clear_of`, patch 09, strokes beside a
line's text) are on branch `claude/koharu-picture-overlap-*`, to be
checked on Lunasa on new signs and documents as well as the three it
found them on, so they aren't fitted to those. Lunasa's run on five new
pictures (Commons: a Beijing hutong road sign, the Universal Beijing
gantry, a JR Hakata notice, a Hong Kong shop sign, a Dutch-Chinese menu)
found lines spilling past half size, tilted lines in upright boxes, and
ink read off the ground; the fixes (`fit_down`, turned boxes, ink from
the line's own glyphs) are merged (#1396, 99077fc7). Lunasa's run on
all eight found lines drawn at 4 to 6 pixels where tilted lines stack,
a menu line keeping Chinese drawn as boxes, and grey letter-shaped smudges
left on a lit shop sign; the first two are fixed (#1397, 8a941f73), the
smudges not yet explained (the rim past the mask's 3 pixel grow measured
as plain ground; Big-LaMa needs Lunasa to test). Growing into free space
is merged (#1398, 7b8d1a2c). Lunasa's run on #1397 lettered all eight
with no overflow; it showed lines 2 and 4 of the HK sign leave the
smudges when cleaned alone.
Next: Lunasa again. Follow-ups outside it: the renderer should
pick the wgpu adapter on the CUDA device's PCI bus; a narrow bubble got
"Hi" set sideways.
