# Third-Party Notices

Lyrica itself is licensed under the GNU Affero General Public License, version 3
or later (`AGPL-3.0-or-later`; see [LICENSE](LICENSE)) with an additional
permission under section 7 for `@anthropic-ai/claude-agent-sdk` (see
[LICENSE-EXCEPTION](LICENSE-EXCEPTION)).

Lyrica builds on and integrates with third-party software under their own
licenses. This file summarizes the licenses of the notable components across the
repository.

## Node.js workspace (`core/`, `daemon/`, `extension/`, `web/`, `host/`)

Most npm dependencies in `package-lock.json` are under permissive open-source
licenses (`MIT`, `Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, `ISC`, `0BSD`,
`BlueOak-1.0.0`, `Unlicense`). Notable non-permissive or special-license
dependencies include:

- **`@anthropic-ai/claude-agent-sdk`** (and its platform-specific
  `@anthropic-ai/claude-agent-sdk-*` packages): proprietary software copyrighted
  by Anthropic PBC, subject to Anthropic's legal agreements
  (<https://code.claude.com/docs/en/legal-and-compliance>). Used by
  `extension/src/claude-plan/` for the optional Claude plan integration and
  covered by [LICENSE-EXCEPTION](LICENSE-EXCEPTION). On NixOS,
  `nix/package.nix` strips the bundled Linux binary packages and
  `nix/claude-code.nix` packages the binary separately as unfree.
- **`lightningcss`** (and its platform packages): `MPL-2.0`.
- **`dompurify`**: dual-licensed `MPL-2.0 OR Apache-2.0`.
- **`@fontsource/ibm-plex-sans`** and **`@fontsource/ibm-plex-mono`**:
  SIL Open Font License 1.1 (`OFL-1.1`), Copyright IBM Corp.

## Lyrica Local (`local/`)

`lyrica-local` is licensed `AGPL-3.0-or-later`. Its Rust dependencies in
`local/Cargo.toml` and `local/Cargo.lock` are predominantly `MIT`, `Apache-2.0`,
`MIT OR Apache-2.0`, `BSD-2-Clause`, `BSD-3-Clause`, and `ISC`, including:

- **`openh264`**: `BSD-2-Clause` (built from source into the binary).
- **`symphonia`**: `MPL-2.0`.
- **`aws-lc-rs` / `aws-lc-sys`** (via `rustls` and `rcgen`): `ISC` /
  `Apache-2.0` (with OpenSSL-derived portions).

## Browser tooling (`tools/camoucat/`)

`tools/camoucat/` packages the sandbox browser launcher (separate from
`lyricad`'s main npm tree):

- **Camoucat browser build** (`daijro/camoucat`): `MPL-2.0`.
- **`playwright-core`**: `Apache-2.0`.
- **`camoucat` / `camoucore`** npm packages: `MIT`.
- Transitive dependencies include **`ua-parser-js`** (`AGPL-3.0-or-later`) and
  **`@jwriter20/myuri`** / **`cursory-js`** (`LGPL-3.0-or-later`).

## Model host (`host/`)

The model host recipes in `host/` build or pull separate containers for local
inference engines. None of these upstream codebases are vendored into Lyrica's
source tree; they are fetched at container build time or run from upstream
images:

- **ComfyUI stack** (`host/comfyui/Dockerfile`; CI publishes the CUDA image, and
  the ROCm one is built on the operator's host). The image holds the source of
  each component below, with its license file, at the commit that the
  Dockerfile names. Its base is PyTorch's own image, with NVIDIA CUDA libraries
  (proprietary NVIDIA license):
  - **ComfyUI** (`comfyanonymous/ComfyUI`): `GPL-3.0`.
  - **LanPaint** (`scraed/LanPaint`): `GPL-3.0`.
  - **ComfyUI-GGUF** (`city96/ComfyUI-GGUF`): `Apache-2.0`.
  - **ComfyUI-SeedVR2_VideoUpscaler** (`numz/ComfyUI-SeedVR2_VideoUpscaler`): `Apache-2.0`.
  - **ComfyUI-Krea2T-Enhancer** (`Titof974/ComfyUI-Krea2T-Enhancer`): `MIT`.
  - **RES4LYF** (`ClownsharkBatwing/RES4LYF`): `AGPL-3.0` with an upstream
    additional restriction prohibiting commercial service use. Because of this
    restriction, operators who intend to offer commercial services should
    review RES4LYF's license before pulling, building or enabling it.
- **Headless Koharu** (`host/koharu/`): built from `koharu-rs/koharu`
  (`MIT OR Apache-2.0`, with `BSD-3-Clause` code in `koharu-pipeline`) and
  `koharu-rs/torch` (`MIT OR Apache-2.0`), linked against PyTorch `libtorch`
  (`BSD-3-Clause`), ONNX Runtime (`MIT`), and NVIDIA CUDA libraries (proprietary
  NVIDIA license). See [host/koharu/NOTICE](host/koharu/NOTICE) for the full
  component notice and model licenses.
- **llama.cpp** (`host/llamacpp/`), **whisper.cpp** (`host/whispercpp/`),
  **stable-diffusion.cpp** (`host/sdcpp/`), and **Project Maya**
  (`host/vllm/Dockerfile.maya`, `mw00/project-maya`): `MIT`.
- **Strata** (`host/strata/`, `Niko1221/Strata`) with the V100 patch of
  `Abdelhayali/strata-v100`: `MIT`. `host/strata/checkpoint.patch` changes
  Strata's source. The image keeps the licences in `/opt/strata/licenses`.
- **vLLM** (`host/vllm/`): `Apache-2.0`.
- **Speech servers** (`host/speech/`, `host/speech-qwen/`): Kokoro / ONNX
  Runtime (`Apache-2.0` / `MIT`), `faster-qwen3-tts` / `qwen-tts` / PyTorch
  (`Apache-2.0` / `BSD-3-Clause`), and NVIDIA CUDA libraries (proprietary NVIDIA
  license on CUDA builds).

## Optional NixOS packages (`nix/`, `flake.nix`)

Optional packages wired into the NixOS modules carry their own licenses in their
derivations:

- **`gpu-unlock`** (`nix/gpu-unlock.nix`, `Zagitta/gpu-unlock`): kernel module
  is `GPL-2.0-only`; extracted NVIDIA firmware (`gpu-unlock-firmware`) is
  unfree and built locally, not redistributed.
- **`cmp100-unlock`** (`nix/cmp-unlock.nix`,
  `mintoriakamoto/CMP100-210xFULLTENSORSxGEN3x1`): `GPL-2.0-only`.
- **`claude-code`** (`nix/claude-code.nix`): unfree (Anthropic).
- **`searxng`** (`nix/searxng.nix`): `AGPL-3.0-or-later`.
- **`ebay-mcp-server`** (`nix/ebay-mcp.nix`): `Apache-2.0`.
- **`mcp-nixos`** (`flake.nix` input, `utensils/mcp-nixos`): `MIT`.

## Model weights and external assets

Language, image, video, speech, OCR, and layout models (and font catalogs) are
downloaded separately by the operator from their upstream sources and are not
redistributed in this repository. Each model is governed by its own upstream
license.
