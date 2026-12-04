# Brief: System RAM spill

**Status:** Built (#663, merged 2026-10-30).

**Thread:** Let models spill into system RAM. **Branch:**
`claude/project-thread-m3z2aj`. **Model:** Opus.

**Read first:** AGENTS.md, PRINCIPLES.md, DESIGN.md "The host manages each
GPU's VRAM", host/API.md "Placement and serving settings", docs/ux.md (the
Models, Text models and Model host dashboard rows), host/src/placement.ts
and host/src/scheduler.ts.

## Goal

A model host can run a model bigger than its GPUs, or a higher quant, by
keeping part of it in system RAM, slower but working. It is off until the
operator gives the host an allowance, and then it happens only when a model
doesn't fit the GPUs. Today the only lever is a model's **GPU layers**
number, which the fit check ignores, so a model too big for the GPUs is
refused whatever it says.

## Decisions

- **One allowance per host** (the owner, 2026-10-30): **System RAM**, typed
  in GB, "of <max> GB", empty meaning off. The max is the machine's memory
  less llama.cpp's prompt cache (an eighth of memory, at least 8 GiB) and
  8 GiB left for the system; out-of-range values clamp. It lives in Lyrica's
  host drawer (after Models folder) and in the host dashboard (a **System
  RAM** card after the GPUs, its Edit drawer holding the one field), and
  saves through `PUT /host/v1/memory`.
- **Models opt in** (the owner, 2026-11-16, replacing Auto or Off): each
  model's Serving settings gain a **System RAM** checkbox and a limit in GB
  of the allowance. Unticked keeps a model on its GPUs. Ticked, an automatic
  context is the longest its GPUs and the limit hold, and a context set by
  hand fills the GPUs first, the rest going to RAM; unticked, such a context
  is refused. Models that spilled before got the whole allowance as their
  limit, once.
- **Only what doesn't fit spills.** A way of running that fits the GPUs,
  unloading idle models if needed, always wins. Only when a way can't fit
  even once the host's other unpinned models are unloaded does the host
  plan a spilled one: it moves the bytes the GPUs lack (other programs and
  pinned models staying) to RAM, never more.
- **Experts first.** For a mixture-of-experts GGUF, llama.cpp keeps the
  expert weights of the first N layers in RAM (`n-cpu-moe = N`), which
  costs least: attention and the shared weights stay on the GPU. A dense
  model, or an MoE model whose experts aren't enough, keeps whole layers in
  RAM (`n-gpu-layers` below its layer count). The host reads the layer
  count and the expert tensors' bytes from the GGUF header.
- **The allowance is shared.** Spilled models together stay within it; a
  model that would pass it unloads idle spilled models first, as GPU memory
  does, or is refused with the reason ("needs 18 GB of system RAM; the
  allowance is 32 GB, 20 GB of it in use by …").
- **GPU layers goes away** from Lyrica's Serving drawer. The API keeps
  `gpuLayers` as a by-hand override (the host dashboard's Other settings),
  and the fit check now counts it: weights and cache of the layers it
  leaves out count against the allowance.
- **llama.cpp only, for now.** vLLM's CPU offload is much slower and
  ComfyUI offloads on its own; both keep ignoring the allowance. The
  setting's tooltip says so.

## What the user sees

- **Serving → Placement's estimate**: "18.0 GB stays in system RAM, so it
  runs slower." under the KV cache line, from the host's `ramBytes`. A
  spill past the allowance is refused at Save with the host's reason,
  naming both numbers.
- **Host card** (Hosts and endpoints) and **Administration → Status**:
  while the allowance is set, a **System RAM** block under the GPUs, built
  as a GPU block: "System RAM", "18.4 / 32 GB" in mono, the bar (the legend
  gains **In system RAM**), and what is spilled ("GLM 5.3 Flash (18 GB)").
- **Host dashboard**: a System RAM card after the GPUs, and a **System
  RAM** checkbox in a llama.cpp model's Settings (under Memory, beside the
  GPUs of a custom allocation, with its GB limit beside it). **Starters**: a starter too big for the GPUs but within
  GPUs plus allowance gets **uses system RAM** (amber pill, tooltip "Runs
  slower: part of it stays in system RAM.") and can download; past both it
  stays **too big for these GPUs**.
- **Speed**: no new number. Text models' tok/s is measured per copy, so the
  cost shows where speed already does.

## In scope

1. host: `systemRam` in the state file (bytes, 0 = off) and
   `PUT /host/v1/memory`; `systemRam: { total, max, allowance, used }` in
   the status, and `ram` (bytes) on each spilled model there.
2. host: GGUF layer count and expert bytes in the library; spilled options
   in placement.ts (`ram`, and `cpuMoe` or `gpuLayers`), counted by the
   scheduler against the allowance; llama.cpp's preset writes them; the
   measurement key includes the spill.
3. `systemRam: false` in a model's settings; the settings answer's
   estimate gains `ram`.
4. Lyrica: the daemon's host calls and contract for the allowance; the
   host drawer field; Serving's System RAM select and estimate; the RAM
   block on host cards and Status; GPU layers removed from the drawer.
5. Host dashboard: the System RAM card and the Starters pill.
6. Tests: the fit check picks GPU-only first and spills only what's
   missing, experts before layers; the allowance is shared and refused
   with its reason; the preset lines.
7. Docs: host/API.md, docs/models.md, docs/contracts.md, docs/ux.md (the
   three rows), DESIGN.md's VRAM section, the operator guide for hosts, and
   the Models mockup.

## Out of scope

- vLLM `--cpu-offload-gb`, ComfyUI offload settings, KV cache in RAM as a
  separate choice, and spilling a model that fits but would evict others.
- Measuring RAM per model; the expected bytes stand until a later brief.

## Handoff

Done: design chosen, this brief, the Models mockup (v43 marks it built),
and items 1 to 7, merged in #663. Next: vLLM and ComfyUI offload, and
measuring RAM per model, each from its own brief. Open: none.

Follow-up (#665): a model's per-layer embedding table (llama.cpp keeps it
off the GPUs and reads one over 4 GiB from the file as needed) is left out
of the fit check, and the setting `layerTable: "ram"` (Serving, **Embedding
table**) loads it into system RAM from the same allowance. Found when
Qwen3.8-Flash-Next's 23 GiB table, crowded out of the page cache by
downloads, made prompts read at about 3 tokens a second with the GPUs idle.
A later choice, `layerTable: "gpu"` (**GPU**), puts the table whole on the
model's first GPU with a tensor override and counts it there.

Follow-up (prompt speed): GLM 5.3 Flash UD-Q4_K_XL with 28.5 GB of experts
in RAM read prompts at about 400 tokens a second against 900 for a copy
wholly on the GPUs. llama.cpp computes a prompt step of 32 tokens or more
on the GPU, copying the experts in RAM across for each step, so with the
default step of 512 tokens the 28.5 GB crossed PCIe once per 512 tokens.
The host now gives such a model a prompt step of its whole batch
(`ubatch-size` = `batchSize`, 2048 unless set); a larger **Batch size** in
Serving goes further, at the cost of compute buffers the measurement
counts. Generation speed is unchanged.
