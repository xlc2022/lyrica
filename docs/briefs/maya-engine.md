# Brief: Project Maya as a host engine, for DeepSeek V4.1 Flash, GLM-5.3 and Mistral 5 Nano

**Status.** The host supports the GLM starters, DeepSeek V4.1 Flash
1214 Maya-S and Mistral 5 Nano (Maya-L, Maya-M and Maya-S). The 1214 headers pass the packer’s dry run. GPU performance,
concurrent requests and tool use still need a hardware test.

Owner: the "Add Maya engine starters for Mystria" thread. Tests: the two-card
Blackwell host (two RTX PRO 6000, 96 GB each, 96 GB of RAM, models on NVMe).

## Why

[DeepSeek V4.1 Flash 1214](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214)
has a 552B backbone and a 196B Engram lookup table. The
[Maya-S quantization](https://huggingface.co/peasantsmith/DeepSeek-V4.1-Flash-1214-Maya-GGUF)
keeps all experts. The publisher reports 98.5% of the full model’s mean
score on five tasks with thinking off. The evaluation does not measure
agent tool use.

Maya's setup reads `tools/maya_quants.py`. For 1214 Maya-S, the
DeepSeek family defaults apply (temperature 1.0, top-p 1.0, high
reasoning). The host recognizes the quant by its GGUF name and reports
these sampling values to Lyrica. Only Maya-XS uses Balanced.

The first four shards contain 149,315,368,672 bytes. The last two hold
161,284,798,884 bytes of Q6_K tables read on demand. The starter estimates
155 GiB of working memory for one conversation including DSpark XS2,
vision and the 256K cache. Maya estimates 1,126 bytes per token per GPU
for this cache. The eleven files total 315,822,570,040 bytes.

Principle 1: a stronger local model on a host Lyrica already has.

## The engine

- **Source:** `mw00/project-maya` v1.2.35,
  commit `48e7fc22b7821641eaef1f323f15aa414a63a418`. It is built on the host
  from that commit with `host/vllm/Dockerfile.maya` (CUDA 13.0,
  `CUDA_ARCHITECTURES` from the host's cards, `LLAMA_CPP_COMMIT`
  `3cf03257f219afbe7334045ff7c6a06ac68c627d` as its `setup.py` pins). A build
  also produces `maya-vision` after applying the upstream vision patches
  to llama.cpp. Maya publishes no image.
- **What runs:** `serve/server.py --engine maya --config <cfg>`, Maya's own
  OpenAI-compatible server, which starts `build/maya-ds4`. The config is the
  one `maya.py`'s `write_config_ds4` writes: `--pack`, `--max-context`,
  `--tp 1` (a GGUF's experts don't split evenly, so its layers are split
  across the cards) and `gpu`. Vision uses the indexed tower unless
  disabled. With DSpark on Automatic, `tools/calibrate_ds4.py` tests
  chat, code and tool calls with and without drafting. A gain above
  5% selects `--dspark on`. Otherwise the engine uses `--dspark none`.
  The status volume stores speeds and the decision keyed by the pack
  inputs, GPU selection and engine arguments. Failure leaves drafting
  off for this load. On and Off bypass measurement.
- **Refusal directions.** The scanner checks the direction's control
  vector metadata against the model family. The engine loads the
  file at its published scale with `--ablate-default off`. Lyrica
  and Local send the user's `ablate` value per request, initially true.
  A thread override takes precedence over the copy preference.
- **The pack:** `tools/ds4/pack_gguf.py --model <folder> --out <pack>`
  indexes the shards in place (about a minute, no GPU) and writes a small folder:
  the geometry, the tensor offsets, the Engram hash tables and the tokenizer.
  The models folder is read-only to model servers, so packs go to their own
  volume.
- **Mistral 5 Nano:** `build/maya-nemochonk` reads the GGUF in place, so
  there is no pack. `tools/nemochonk_extract_tokenizer.py` writes its
  tokenizer and template. The config is the one `write_config_nemochonk`
  writes, with `--mmproj` for vision, `--ablate` for the direction and
  `--drafting auto`. Sampling, effort and Automatic drafting are Maya's
  defaults (temperature 1.0, top-p 1.0, min-p 0.005, high; drafting off
  on one card under 60 GB). The host serves one request at a time by
  default, because the engine drafts only then.
- **Safety review (2026-12-17, v1.2.21; the changes to v1.2.35 searched on
  2026-12-22 for new network use, telemetry and files written, not read in
  full):**
  - **Network:** nothing goes out unless asked. The update check is a git
    fetch, which the image turns off (`MAYA_UPDATE_CHECK=0`). MCP runs only
    with `--mcp-config`. `telemetry.py` only reads the hardware.
  - **What reaches disk:** the server writes an answer to disk only for its
    own web app's resumable streams (`strata_resume`). The host-api strips
    that field. It also keeps a token-count ledger, with counts but no text,
    which `MAYA_SAVINGS_PATH=off` turns off. It logs a request only with
    `MAYA_DEBUG`, which is never set.
  - **Conversation slots.** Compose sets `MAYA_DS4_SLOT_KEEP=0` explicitly.
    With persistence enabled, DeepSeek could write a conversation's KV
    state and token IDs to `<pack>/slots` on the `maya-packs` volume.
    The token IDs can be decoded back into text. With refusal ablation
    on, `ds4_main.cpp` skips both saved slots and separate shared-prefix
    checkpoints. Matching requests can still reuse a live conversation.
    `MAYA_NC_SLOT_KEEP=0` does the same for Mistral 5 Nano, whose engine
    would write `<model>.ncslots`.
  - **Containment:** it runs like every model server: on the models network
    with no route out, Docker logging off, no core dumps. `memlock` is
    unlimited because it pins the experts it copies into RAM.
  - **Build input:** the Dockerfile fetches llama.cpp's source as a zip by
    commit, without a checksum.

## What

1. **`install.sh --maya`** (`--no-maya` takes it out again), kept in `.env`
   as `MAYA=1`. It applies only on an NVIDIA host with driver 580 or newer.
   It adds `compose.maya.yaml`, plus `compose.maya.cdi.yaml` where CDI is used.
   These add the `maya` service, the image built as above, and the
   `maya-status` and `maya-packs` volumes. They also set `MAYA=on` for
   host-api.
2. **The supervisor** (`host/vllm/supervisor.py`, in the image's venv). It
   uses the vLLM supervisor's file protocol: `/serving/maya.json` in,
   `/status/maya.json` out, one entry per placed model with its id, folder,
   GPUs, context and requests at once. For each model it builds the pack
   when the shards, indexed companions or Maya revision change. It then writes the config
   with `model_name` set to the model's id and runs the server on the
   model's port. It reports the cause when the server exits.
3. **The backend.** The `Vllm` class is reused with `engine: "maya"` (named
   "Maya").
   - **Which models:** on a host with Maya, a DeepSeek V4.1 GGUF (`general.architecture`
     `deepseek41`) is served by Maya (`engine: "maya"`). Elsewhere llama.cpp
     serves it, as it does today.
   - **Placement:** Maya takes the GPUs that allow llama.cpp, whole, and
     nothing else loads beside it, as Maya asks.
   - **Context.** A blank context length fits the largest estimated
     window between 256K and 1M, capped at the trained limit. The
     operator may enter a smaller length. Both engines require an explicit
     value in the launch file. The host checks the running model's
     context before routing a chat and stops a load that falls short.
   - **Memory.** Maya places the weights itself. For scheduling the
     host counts it as needing each GPU's free memory less
     Keep free, so nothing else is placed beside it. An embedding or
     reranker model loaded after it unloads it: pin those first.
   - **Names:** Lyrica and the host dashboard name its server "Maya"
     (`engine` on the models list, the starters and the serving settings).
     It takes DeepSeek's tool parser, so Lyrica sees it can use tools.
4. **DeepSeek V4.1 Flash 1214 Maya-S** appears only on Maya hosts.
   Its revision `318f8d53de5c915e23bdbf1c9cb1d5e7336a256e` and all
   six shard sizes and SHA-256 values match Maya’s
   [1214 manifest](https://github.com/mw00/project-maya/blob/48e7fc22b7821641eaef1f323f15aa414a63a418/tools/ds4/download_1214.json).
   The 1214 encoder marks template control tokens. Release 1.2.20 also
   fixed interference between concurrent NVIDIA conversations.

## Out of scope

- Maya's other engines (MiniMax, Qwen4, Hy4): the plumbing allows them
  later, but each needs its own config writer. GLM-5.3 (744B, `glm-dsa`) and
  GLM-5.3-Flash (Maya's own quants only) have one since the operator asked
  (12/15), and Mistral 5 Nano (12/22). Maya doesn't run Mistral 5 Flash: its
  starter runs on llama.cpp.
- AMD: Maya's HIP build isn't part of the Docker recipe.
- A NixOS module option: on NixOS, run `host/install.sh --maya` once, as for
  the other flags.

## Open

- A floor for Maya's need: when other programs fill the GPUs, its need
  falls to 0 and the placement still fits, so Maya starts with almost no
  memory. Add a floor (the size of its dense weights) after measuring it on hardware. GLM-5.3's is about 17 GB (Maya's `dense_gb` for Maya-XS).
- Whether a pack built for the Engram tables on the NVMe reads fast enough
  with 96 GB of RAM. Measure it against llama.cpp's Q2_K_XL on the same prompts.
- The CUDA 13 image needs driver 580 or newer. Mystria's driver is newer
  (595.71 on 11/18).

## Handoff

The host scanner recognized the six 1214 shard headers as one
`deepseek41` chat model with tools. Maya’s `pack_gguf.py --dry-run --sizes`
accepted the headers with the published sizes and companion indexes,
including both Engram tables, the vision tower and DSpark XS2. This dry
run checked 48,795 tensors without loading the weights for inference.

All three GLM starter headers have a NextN layer. Automatic leaves
MTP to Maya. Explicit on sets `MAYA_GLM_MTP_DECODE=1` and requires
Parallel 1. Off sets `MAYA_GLM_NO_MTP=1`.

- GLM 5.3 Maya-XS uses `peasantsmith/GLM-5.3-Maya-GGUF@c6e77d1`.
  Its four shards (170.0 GB) match Maya's original pin. This revision
  also supplies the full GLM refusal direction for Unsloth IQ2_M
  (238.6 GB). Neither model has vision. Allow about 176 GB and 245 GB
  respectively, plus 64,352 bytes per token for the attention cache.
- GLM 5.3 Flash Maya-L uses
  `peasantsmith/GLM-5.3-Flash-Maya-GGUF@6f6c6a8`. Its four shards,
  Flash-specific direction, vocabulary and projector total 157.5 GB.
  The pinned encoder built on CPU and encoded a 192-pixel test image
  into 49 tokens. Other Flash quants without `maya.recipe` stay on
  llama.cpp with their own projectors.

Mistral 5 Nano was run through the supervisor and Maya's server with the
engine built for the CPU, a tiny random model in place of the weights and
the published header, tokenizer and template. The server reported 256K of
context, images on, a refusal direction loaded and MTP on, answered with
and without `ablate`, and took a picture. The CUDA build and the real
weights are untested. So is Mistral 5 Flash on llama.cpp b13559, whose
header was checked against what that build's loader requires.

Next, load the starters on the two-card host. Measure time to first token,
generation speed and tool calls against llama.cpp’s Q2_K_XL with the same
prompts. Check streamed usage counts and simultaneous conversations.
