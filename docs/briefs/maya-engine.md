# Brief: Project Maya as a host engine, for DeepSeek V4.1 Flash and GLM-5.3

**Status:** The groundwork is merged (#1511), and so are the GLM-5.3
starters (#1537) and GLM 5.3 Flash Maya-L (#1540). DeepSeek's starter waits
for a 1214 build of Maya's own quant. No Maya model has run on a GPU yet.

Owner: the "Add Maya engine starters for Mystria" thread. Tests: the two-card
Blackwell host (two RTX PRO 6000, 96 GB each, 96 GB of RAM, models on NVMe).

## Why

DeepSeek V4.1 Flash 1214 (2026-12-14, MIT) is a 552B backbone plus a 196B
Engram lookup table, 763B parameters in all. The official checkpoint is FP8, about 475 GiB
([model card](https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1214)).
On the two-card host only a 2-bit GGUF fits. Today the host can serve one on
llama.cpp (b12973 has `deepseek41`): Unsloth's UD-Q2_K_XL, with about 10 GiB of
experts in RAM. Other users measured about 55 tok/s for it on two RTX PRO 6000s
([AWolf81](https://github.com/AWolf81/runpod-deepseek-v41-flash)).

[Project Maya](https://github.com/mw00/project-maya) (MIT) has its own engine
for this model, `maya-ds4`, and its own quant, Maya-S:

- **Its fit:** experts in 2–3 bits, 92.6% the same next token as the
  original. Its files, except the Engram tables, are 178 GB (about
  166 GiB), so they fit both cards whole. It reads the tables (Q6_K, 161 GB)
  a few rows per token from the SSD (`tools/ds4/download_gguf.json` at v1.2.16).
- **Its speed:** users report 72 tok/s from one RTX PRO 6000 with Maya-S
  (the README's table).
- **Its placement:** it puts the most-used experts on the GPUs itself, the
  next ones in RAM and leaves the rest on the SSD.

Principle 1: a stronger local model on a host Lyrica already has.

## The engine

- **Source:** `mw00/project-maya` v1.2.16,
  commit `58ad9406b09306780e809c23f8ec70463f398b73`. It is built on the host
  from that commit with the repository's own `docker/Dockerfile` (CUDA 13.0,
  `CUDA_ARCHITECTURES` from the host's cards, `LLAMA_CPP_COMMIT`
  `3cf03257f219afbe7334045ff7c6a06ac68c627d` as its `setup.py` pins). A build
  takes 20–40 minutes. Maya publishes no image.
- **What runs:** `serve/server.py --engine maya --config <cfg>`, Maya's own
  OpenAI-compatible server, which starts `build/maya-ds4`. The config is the
  one `maya.py`'s `write_config_ds4` writes: `--pack`, `--max-context`,
  `--tp 1` (a GGUF's experts don't split evenly, so its layers are split
  across the cards), `--vision off` and `--dspark none` to start, and `gpu`.
- **The pack:** `tools/ds4/pack_gguf.py --model <folder> --out <pack>`
  indexes the shards in place (about a minute, no GPU) and writes a small folder:
  the geometry, the tensor offsets, the Engram hash tables and the tokenizer.
  The models folder is read-only to model servers, so packs go to their own
  volume.
- **Safety review (2026-12-14, v1.2.16):**
  - **Network:** nothing goes out unless asked. The update check is a git
    fetch, which the image turns off (`MAYA_UPDATE_CHECK=0`). MCP runs only
    with `--mcp-config`. `telemetry.py` only reads the hardware.
  - **What reaches disk:** the server writes an answer to disk only for its
    own web app's resumable streams (`strata_resume`). The host-api strips
    that field. It also keeps a token-count ledger, with counts but no text,
    which `MAYA_SAVINGS_PATH=off` turns off. It logs a request only with
    `MAYA_DEBUG`, which is never set.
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
2. **The supervisor** (`host/maya/supervisor.py`, in the image's venv). It
   uses the vLLM supervisor's file protocol: `/serving/maya.json` in,
   `/status/maya.json` out, one entry per placed model with its id, folder,
   GPUs, context and requests at once. For each model it builds the pack
   when it is missing or older than the shards. It then writes the config
   with `model_name` set to the model's id and runs the server on the
   model's port. It reports the cause when the server exits.
3. **The backend.** The `Vllm` class is reused with `engine: "maya"` (named
   "Maya").
   - **Which models:** on a host with Maya, a DeepSeek V4.1 GGUF (`general.architecture`
     `deepseek41`) is served by Maya (`engine: "maya"`). Elsewhere llama.cpp
     serves it, as it does today.
   - **Placement:** Maya takes the GPUs that allow llama.cpp, whole, and
     nothing else loads beside it, as Maya asks.
   - **Memory:** Maya fits itself to what is free, so the host doesn't plan
     its memory. The host counts it as needing each GPU's free memory less
     Keep free, so nothing else is placed beside it. An embedding or
     reranker model loaded after it unloads it: pin those first.
   - **Names:** Lyrica and the host dashboard name its server "Maya"
     (`engine` on the models list, the starters and the serving settings).
     It takes DeepSeek's tool parser, so Lyrica sees it can use tools.
4. **The starter** (after the groundwork): "DeepSeek V4.1 Flash · Maya-S",
   from `peasantsmith`'s repository once it has a 1214 build. It is listed
   only on a host with Maya.

## Out of scope

- Maya's other engines (MiniMax, Qwen4, Hy4): the plumbing allows them
  later, but each needs its own config writer. GLM-5.3 (744B, `glm-dsa`) and
  GLM-5.3-Flash (Maya's own quants only) have one since the operator asked
  (12/15).
- Vision and the DSpark drafter: both are off at first. Each is a follow-up
  once the text path is measured.
- AMD: Maya's HIP build isn't part of the Docker recipe.
- A NixOS module option: on NixOS, run `host/install.sh --maya` once, as for
  the other flags.

## Open

- A floor for Maya's need: when other programs fill the GPUs, its need
  falls to 0 and the placement still fits, so Maya starts with almost no
  memory. Add a floor (the size of its dense weights) once a 1214 pack gives
  the real number. GLM-5.3's is about 17 GB (Maya's `dense_gb` for Maya-XS).
- Whether 1214 needs a new Maya release. The architecture is the same as 1017,
  but the Engram tables and tokenizer may differ. `pack_gguf.py` checks them.
- Whether a pack built for the Engram tables on the NVMe reads fast enough
  with 96 GB of RAM. Measure it against llama.cpp's Q2_K_XL on the same prompts.
- The CUDA 13 image needs driver 580 or newer. Mystria's driver is newer
  (595.71 on 11/18).

## Handoff

Done: research, this brief, and the groundwork PR (install flag
`--maya`, `compose.maya.yaml` built from the pinned commit, the supervisor's
pack-and-run path, the `maya` engine in the scheduler, placement and labels,
tests and docs). Not run on a GPU yet: no 1214 Maya-S pack exists.

GLM-5.3 (operator, 12/15): the starter "GLM 5.3 Maya-XS"
(`peasantsmith/GLM-5.3-Maya-GGUF@2fb34fe`, 4 shards, 170.0 GB, the revision
Maya's setup pins), served by Maya's `maya` engine with the run config its
setup writes on CUDA. Maya's figures: every expert stays in memory from
about 176 GB, plus 64,352 bytes a token of cache, so the Blackwell host
(two 102.6 GB cards) holds it whole in VRAM at a 256K context. Unsloth's
UD-IQ2_M (238.6 GB, closer to the original) is the second variant (operator,
12/15): it needs about 245 GB of VRAM and RAM, so on that host about 57 GB of
experts stay in Maya's own RAM; the starter list compares a Maya starter
with the GPUs and the machine's memory together, as Maya's setup does.
Neither is run on a GPU yet, and Maya publishes no speed for either on
similar cards: measure both.

GLM-5.3-Flash (operator, 12/15): "GLM 5.3 Flash Maya-L" replaces the NVFP4
starter (`peasantsmith/GLM-5.3-Flash-Maya-GGUF@6f6c6a8`, 4 shards, 156.3 GB,
the sha256 Maya's setup checks). The host no longer runs SGLang: its install
flag, compose files, supervisor path and labels are gone. Only GGUFs with `maya.recipe` go
to Maya, so unsloth's Flash GGUFs keep llama.cpp and their projector. Text
only: the image has no vision encoder (Maya builds it apart, tools/vision).

Next: when `peasantsmith`'s repository (or a new one) lists 1214 files, add
the starter, run `host/install.sh --maya` on the Blackwell host, load it and
compare speed with llama.cpp's Q2_K_XL. Check then whether Maya's streamed
answers carry usage the way the host expects from vLLM, and whether
`pack_gguf.py` accepts Maya-S shards as they are or needs the source GGUF.
