# Model host API

What a paired client (lyricad or Lyrica Local, `local/`) can call on a model
host. Routes and fields Lyrica Local uses say "Used by Lyrica Local"; a
change to one updates `local/` in the same PR. Pairing and the TLS
checks are in [PAIRING.md](PAIRING.md); everything here needs a pinned
client certificate unless it says otherwise.

- Base: `https://<address>:7236`, TLS 1.3, mutual TLS.
- Bodies are JSON (`Content-Type: application/json`) unless stated.
  Unknown fields in a request body are refused with `invalid`.
- Sizes are bytes. Times are ISO 8601 UTC strings.
- **Model IDs** and **file paths** are paths relative to the models folder
  that holds them, with `/` separators, exactly as on disk:
  `lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf`. A host can
  read several models folders as one ("Models folders" below); no ID names
  a folder, so a model keeps its ID in any of them. A GGUF model
  is its file (the first shard for split files); a safetensors model or a
  voice model is its folder. Lyrica gives each its own offering ID; the host has none.
- Nothing the host returns or logs contains prompt or result text, except
  the result of the request that asked for it.

## Errors

```json
{ "error": { "code": "paused", "message": "The model host is paused." } }
```

`message` is a plain sentence that can be shown as is. The same shape is used
on `/v1`, where OpenAI clients read `error.message`.

| HTTP | `code` | When |
|---|---|---|
| 400 | `invalid` | A malformed request, unknown field or bad value. |
| 400 | `need_repo` | A lookup for a model whose repository the host doesn't know. |
| 400 | `too_big` | Saved settings with a placement that can't fit even on empty GPUs. |
| 401 | `unpaired` | The client certificate isn't pinned, or was revoked. |
| 403 | `refused` | Not allowed: a pickle file, a delete outside the download record, a dashboard-only action. |
| 404 | `not_found` | No such model, recipe, download or file. |
| 409 | `in_use` | The model or file is in use by a running request, or a link is already downloading. |
| 409 | `load_cancelled` | The model's load was stopped by an unload while it loaded: the Load itself and every request that was waiting for it. |
| 409 | `context_unknown` | A chat model whose files don't give its trained context length, with no Context length saved: the host doesn't guess one. |
| 409 | `above_recommended` | A stretch above the factor the model's card documents, saved without `anyway`. |
| 413 | `too_large` | A `/v1` request body over 64 MiB ("The request is larger than the model host takes (64 MiB)."). Pi reads a 413 as a request too big for the model: it compacts the thread and tries again. |
| 503 | `paused` | The host is paused. The harness uses its fallback routes. |
| 503 | `busy` | It could fit, but not within the wait limit, because the GPU is busy. The message names what with: "The GPU is busy with a chat model." |
| 503 | `restarting` | A restart is under way. |
| 503 | `model_unavailable` | The server for this model (llama.cpp, vLLM, ComfyUI, stable-diffusion.cpp or a speech server) isn't running, didn't answer or couldn't load it (or, for a Qwen3-TTS voice model, the host has no NVIDIA GPU) (a llama.cpp server that died while loading: "llama.cpp's server for this model exited with code 134 while loading."; one that stopped reading: "llama.cpp read 128.0 GB of this model's 200.0 GB, then nothing more for 10 minutes."), or ComfyUI refused or failed the job (the message names the error type and node types, never an input's value; when it ran out of GPU memory mid-job, "ComfyUI ran out of GPU memory making the image (SeedVR2VideoUpscaler). A smaller size, scale or maxSize fits."). The host itself is up: its other models may still work. |
| 503 | `not_measured` | llama.cpp's router gave no measurement of the model before loading it (it failed, took over a minute, or gave no figure for a GPU), so the host didn't load it on its estimate. The message says to lower the context or batch size, or, when every model is refused this way, to restart the llama.cpp container. Lyrica doesn't pass this to the next model: it is a fault to fix. |
| 503 | `unavailable` | A part of the host itself isn't running, such as the download service. |
| 507 | `too_big` | The model can't fit on any GPU it may use, even with everything idle unloaded (idle image recipes are unloaded first, since ComfyUI may hold more than they count). Not 413, which Pi reads as a request too large and compacts the thread for (hosts before this one sent 413). |
| 507 | `no_space` | Not enough free space for a download. |

## Priority

A request may send `X-Lyrica-Priority: chat`, `image` or `background`.
Each GPU has one queue, served in that order, then oldest first. `/v1`
defaults to `chat`. `/host/v1/images/*` always runs at `image`; the header
is ignored there. Lyrica sends no priority, so its requests, sleep and subagents included, run at `chat`.

A queued request waits at most 120 seconds (`chat`), 300 (`image`) or 900
(`background`) for room, then fails with `busy`. A request tagged with
`X-Lyrica-Job` (see Job progress), `/v1` or an image or video job, waits up
to 15 minutes. A tagged request or explicit load for a Maya model with
automatic DSpark calibration can wait up to an hour. Disconnecting
removes the request from the queue.

## OpenAI-compatible: `/v1`

Used by Lyrica Local (`/v1/chat/completions`, streamed, with `ablate` and
`loras`; `/v1/audio/speech`).

Only for a paired client: the dashboard gets `refused`. Passed to the
server holding the model (llama.cpp or Maya for GGUF, vLLM for a safetensors
folder, the speech server for a voice model), loading it first where its
placement says. Request and response bodies are passed
through unchanged, including streaming (`text/event-stream`) and tool calls.
A client that disconnects cancels its request, queued or running; an answer
the model server cuts short is cut short too.

On a model with `capabilities.ablate: true`, `POST /v1/chat/completions`
accepts `ablate` (boolean). It applies the model's refusal direction to
that request at its published strength. The server enables ablation
when omitted. Send `false` to turn it off for a request. Lyrica and Lyrica Local send the thread's choice or the
user's default for this copy (initially true). Other models receive no
`ablate` field from the clients.

- `GET /v1/models`: every model in the models folder (chat, embedding,
  reranker, dictation and voice), loaded or not, as `{ "object": "list", "data":
  [{ "id", "object": "model", "created", "owned_by": "lyrica-host" }] }`.
- `POST /v1/chat/completions`: passed to the model's server as sent, except
  that a `reasoning_effort` (`low`, `medium`, `high`) for a model with
  `efforts` becomes `chat_template_kwargs.reasoning_effort`, in the
  template's own word for that level, and `none` for one whose `reasoning`
  also has `off` (Qwen 4) becomes `chat_template_kwargs.enable_thinking: false`;
  for a template that toggles thinking on/off through `reasoning_effort`
  (Hy4.1 Flash: `no_think` and `high`), `enable_thinking` or `reasoning_effort`
  becomes `chat_template_kwargs.reasoning_effort` in its off/on word;
  a model from a text starter with `sampling` (or a Mistral 5 GGUF that names none, on llama.cpp) gets each of its values that the
  request leaves out (its `thinkingOff` ones when the request turns thinking
  off with `enable_thinking: false`, `reasoning_effort: "none"`, or the
  template's off word),
  and `loras` (`[{ "file", "strength" }]`, strength 0 to 2) for a model that
  loads LoRAs becomes llama.cpp's `lora` (`[{ "id", "scale" }]`) for every
  adapter it loaded with: one left out keeps the model's strength, and a file it
  doesn't load is dropped. Chats with different strengths on one model
  aren't batched together, and a slot whose strengths change reads its
  prompt again. For a model on Strata, only the four newest images are sent, and
  a line of text that says so takes the place of each older one.
- `POST /v1/embeddings`
- `POST /v1/completions`: a raw prompt, for a `rerank` model only (a chat
  model is refused with 400: it is only ever sent messages). Passed to
  llama.cpp as sent; Lyrica sends every memory it judges in one request,
  as a list of prompts, asks for one token with its alternatives each,
  and reads a yes or no from each choice by its `index` (docs/memory.md,
  "Reranking").
- `POST /v1/audio/transcriptions`: dictation, on a `transcribe` model
  (Whisper or Voxtral, on vLLM; or a whisper.cpp model on whisper.cpp's
  `whisper-server`, which takes WAV only, where that engine is installed).
  OpenAI's `multipart/form-data`: `file`
  (the audio), `model`, and optionally `language` (`en`, `zh`; without it
  the model detects the language), `response_format` (`json` or `text`)
  and `temperature`. Up to 64 MB. The form is passed to the server unchanged;
  host-api reads `model`, checks that `file` is there, and for usage reads a
  WAV file's header. Answers `{ "text": "..." }`.
- `POST /v1/audio/speech`: speech synthesis on a `speak` model. Used by
  Lyrica Local (Read aloud).
  `{ "model", "input", "voice", "speed"?, "instruct"?, "response_format"? }`: `input` is
  1 to 4096 characters, `voice` one of the model's voices (an unknown one is
  `invalid`, naming some that exist), `speed` 0.25 to 4 (default 1),
  `instruct` the tone to read in, 1 to 200 characters, passed on only to a
  model whose `speak` has `"instruct": true` (others read as always), and
  `response_format` only `pcm`. Answers raw 16-bit little-endian mono PCM at
  24 kHz (`audio/pcm;rate=24000`), streamed: long text is read in parts at
  sentence breaks, and each part is sent as soon as it is made.

A speech or whisper.cpp server that restarted or doesn't answer holds no
model: that call is `model_unavailable`, and the next one loads the model
again.

Both audio routes run at `chat` priority unless the request says otherwise.
Neither the audio nor the text is logged or kept; usage counts only the
seconds of audio.

## API access

The operator's own programs can use one model here through the OpenAI API,
with a key (docs/briefs/host-openai-endpoint.md). It is turned on, off and
given its model only on the dashboard: a paired Lyrica server can't, and
sees only `apiAccess` in the status.

- **Its own listener**, TLS on container port 7444, exists only while it is
  on. On the LAN it is published as `<LAN address>:7237`
  (compose.lan.yaml), with its own self-signed certificate
  (`api-access.crt` in the data folder) naming the host's LAN address and
  names, which the dashboard offers to download; a changed LAN address
  remakes it. On the tailnet, Tailscale serve proxies `/v1/` on 443 to it
  (`tailscale/serve.json`, `serve-ssh.json`), with Tailscale's certificate;
  while it is off that path answers 502. It never asks for a client
  certificate, and never serves anything of 7443's.
- **The key**, `Authorization: Bearer lyh-…`: 32 random bytes the host
  makes when API access is turned on or the key regenerated, shown once;
  only its SHA-256 is kept. A wrong or missing key is `401
  invalid_api_key`. The key is checked first, so a right key always works;
  wrong ones count against the socket's address (never `X-Forwarded-For`),
  and past 10 from one address or 40 in all in 15 minutes, further wrong
  keys get `429 too_many` without being checked.
- **Routes:** `GET /v1/models` (the one model), and `POST
  /v1/chat/completions` for a chat model or `POST /v1/embeddings` for an
  embedding model. Everything else is 404; another model is `404
  model_not_found`.
- **The body is rebuilt** from an allowlist (chat: `model`, `messages`,
  `stream`, `stream_options`, `max_tokens`, `max_completion_tokens`,
  `temperature`, `top_p`, `top_k`, `min_p`, `presence_penalty`,
  `frequency_penalty`, `repetition_penalty`, `stop`, `seed`, `tools`,
  `tool_choice`, `parallel_tool_calls`, `response_format`, `logprobs`,
  `top_logprobs`, `reasoning_effort` (mapped as for `/v1`), `n` (1 only);
  embeddings: `model`, `input`, `encoding_format`, `dimensions`). An image,
  clip or sound in `messages` must be a `data:` URL, so the host never
  fetches anything for a key holder; at most 256 messages and 16 media
  parts. No header but `content-type` is passed on, and none of Lyrica's
  (`X-Lyrica-Priority`, `X-Lyrica-Job`) is read: it runs at `chat`.
- **Its prompt cache is kept apart from Lyrica's** unless the operator
  ticks Share prompt cache: llama.cpp gets `cache_prompt: false`, and a
  vLLM, Maya, Strata or embedding model can't be chosen (vLLM's `cache_salt`
  isn't relied on until a run against its real server shows it works); its answers lose llama.cpp's `timings` (on every streamed chunk
  too) and keep only `prompt_tokens`, `completion_tokens` and
  `total_tokens` in `usage`.
- **Its model is kept loaded** as a pin of its own: never evicted, its
  Unload refused (`refused`) and its files' delete refused while it is on;
  the operator's own Pin is apart from it. Paused, it answers `paused`.
- **Slots:** at most the model's Parallel less one of its requests run at
  once (at least one), so Lyrica always has one; the rest wait up to 120
  seconds, then get `503 busy`. Counted in the model's usage like any
  request, and in its own requests and tokens.

Dashboard calls (at the machine or signed in; a paired client gets
`refused`): `GET /dashboard/api-access` → `{ apiAccess: { model,
shareCache, needsShare, since, requests, tokens, addresses: { lan, tailnet,
tailnetName }, certificate: { fingerprint, changedAt } } | null, lastError
}`; `POST /dashboard/api-access` `{ model, shareCache }` → `{ key, ... }`;
`PUT` `{ shareCache?, seenCertificate? }`; `DELETE` turns it off; `POST
/dashboard/api-access/key` → `{ key }`; `GET
/dashboard/api-access/certificate` → the PEM. A Turn on whose model can't
load (`too_big`) turns API access off again, with the reason as
`lastError`. `needsShare` is true while requests are refused because the
model's server can't keep its cache apart and `shareCache` is off: another
engine took the model over after Turn on.

## Status and control: `/host/v1`

### `GET /host/v1/status`

Used by Lyrica Local.

```json
{
  "name": "lyrica-blackwell",
  "version": "2026-11-08",
  "commit": "<the commit it runs>",
  "update": { "available": true, "state": "idle" },
  "fingerprint": "<host key fingerprint>",
  "state": "running",
  "backend": "cuda",
  "machine": { "cpu": "AMD Ryzen 7 7800X3D", "cores": 8, "threads": 16, "memory": 103079215104 },
  "servers": ["llamacpp", "vllm", "images", "speech"],
  "cpuServers": [],
  "dictation": "vllm",
  "engines": [],
  "gpus": [{
    "index": 0,
    "name": "NVIDIA GeForce RTX 3090",
    "pciId": "10de:2204",
    "vendor": "nvidia",
    "integrated": false,
    "settings": { "servers": ["llamacpp", "vllm", "images", "speech"], "keepFree": 536870912, "excluded": false },
    "vram": { "total": 25769803776, "used": 9663676416 },
    "models": [{
      "id": "lyrica/huggingface/Qwen/Qwen3-Embedding-0.6B-GGUF/Qwen3-Embedding-0.6B-Q8_0.gguf",
      "kind": "embedding",
      "state": "loaded",
      "gpus": [0],
      "pinned": true,
      "busy": false,
      "vram": 805306368,
      "lastUsed": "2026-10-09T10:00:00Z"
    }],
    "queue": { "chat": 0, "image": 1, "background": 2 }
  }],
  "downloads": { "active": 1 },
  "modelsFolder": { "path": "/srv/models", "free": 512110190592 },
  "apiAccess": null,
  "problems": []
}
```

- `apiAccess`: `{ "model": "<id>" }` while API access is on, else `null`:
  never its key, addresses or certificate (API access, above).
- `state`: `running`, `pausing` (finishing the current job), `paused` or
  `restarting`.
- `commit`: the commit `install.sh` installed (absent on a host installed
  before updates). `update`: its updater, as `POST /host/v1/update` says.
- `backend`: how the model servers reach the GPUs: `cuda`, `rocm`, `vulkan`,
  or `null` with no GPU. `machine`: the CPU's model name (without
  trademarks, core count or clock; `null` when the kernel doesn't say),
  its physical cores (from `/proc/cpuinfo`; the threads where it lists no
  cores), its threads (logical CPUs) and the machine's memory in bytes,
  read once at start. `servers`: what this host runs. A Vulkan host (AMD
  GPUs that ROCm doesn't support) runs `llamacpp` only, so vLLM models and
  image recipes can't be placed there. `cpuServers`: servers that run on
  the CPU here instead. The speech server runs voices on the CPU on a host
  without CUDA (ROCm, Vulkan, or no GPU), so there it is `["speech"]` and
  `speech` isn't in `servers`. A model on the CPU isn't listed under any
  GPU. A whisper.cpp model falls
  under the GPUs' `speech` setting and runs on one GPU. `engines`:
  `"maya"` where that engine is installed,
  which serves DeepSeek V4.1 and GLM-5.3 GGUFs and its own GLM-5.3-Flash and Mistral 5 Nano quants in llama.cpp's place, and `"strata"` likewise, which serves the
  Muse Glimmer GGUFs a V100-class card holds; else `[]`.
  `installed`: the engines installed here, by ID (host/README.md,
  "Engines"): `llamacpp` and any of `comfyui`, `sdcpp`, `vllm`,
  `whispercpp`, `kokoro`, `qwen-tts`, `koharu`, `maya` and `strata`. A model whose
  engine isn't there stays listed, and a request to it gets `503
  model_unavailable`, "vLLM isn't installed on this host. Install it under
  Engines, on the host's dashboard or its card in Lyrica." Koharu's and
  whisper.cpp's are listed only on a machine that can run the engine, and
  without Maya or Strata their GGUFs are llama.cpp's. Starters of an engine that can be
  installed from here are listed with `missing` (Text starters, below).
  Older hosts don't send it.
- `engineChoice`: the engines this machine offers (host/README.md,
  "Engines"), `{ asked, locked?, free, engines }`. Each engine is `{ id,
  name, runs, download, disk, installed, always?, reason?, models }`:
  `download` and `disk` in GiB (null when nobody has measured them),
  `reason` why this machine can't run it, to follow its name ("needs an
  NVIDIA GPU"), `always` on llama.cpp, and `models` the ones here that need
  it, `{ id, name? }` (image recipes as `recipe:<id>`). `asked` is false while `install.sh` left the first
  choice to the dashboard or Lyrica. `locked` says why the engines can't be
  changed from here (set by NixOS, no updater, or one from before engine
  requests). `free` is the bytes free on Docker's drive. Absent from hosts
  before 2026-12-25. `POST /host/v1/engines` changes them.
- `pciId`: the GPU's PCI vendor and device ID (`vendor:device`, lower-case
  hex), so a card that names itself as another model still shows what it
  is. Absent when the driver doesn't say.
- `integrated`: an integrated GPU (an APU). Its `vram` counts the shared
  system memory it can use (GTT) as well as its BIOS carve-out, and
  `vram.carveOut` (`{ total, used }`) gives the carve-out alone. Which a
  server can use:
  - llama.cpp on Vulkan: all of it.
  - llama.cpp on ROCm: all of it on an APU without a discrete GPU (unified
    memory); otherwise the carve-out.
  - vLLM and images: the carve-out only.

  Placements are planned and refused against what the server can use. On
  ROCm an integrated GPU allows `llamacpp` only by default. Beside a
  discrete GPU it is left out (`settings.excluded`) until it's included.
- `problems`: plain sentences about what the last pause or restart couldn't
  do, such as "GPU 0: couldn't unload … it may still hold memory.", and about
  a damaged state file that the host set aside at start. Empty when all went
  well.
- `settings`: what the GPU may run (`llamacpp`, `vllm`, `images`, `speech`), the
  bytes it always keeps free, and whether it is left out entirely (see
  GPUs below).
- A GPU lists every model on it, including one split over several GPUs
  (`gpus` names them all). A model's `kind` is `chat`, `embedding`, `rerank`,
  `image`, `transcribe` or `speak`; an `image` model's `id` is `recipe:<recipe id>`
  (`@gpu<n>` follows on a host with several image GPUs) and its `name` is the recipe's
  current name. A Maya model reports `calibrating: true` while its DSpark
  speed test runs. Its `state` is `loading` or `loaded`; while a llama.cpp model is
  `loading`, `loading` is `{ read, of }`: the bytes the server has read of the model's files (its
  projector and MTP draft with them) from the models disk, by `/proc/diskstats`, of the bytes to
  read (a model already in the page cache reads nothing and shows no progress); `vram` is what it takes on
  this GPU, as llama.cpp measured it for this placement before loading where it could, else
  measured at load with this placement (keeping the larger saved value), then increased
  after its first attributable request, completed or failed, to include buffers allocated
  on first use (a failed image job can leave its model loaded). The host compares GPU usage before and after the request only
  when no other model serves or loads/unloads during that interval; otherwise
  it retries on a later request. It keeps the larger measurement for eviction
  accounting; unmeasured models use their expected size, and vLLM uses its
  reserved memory share. A load-only API call does not count as a request.
- `queue` counts the requests waiting for this GPU; a request for a split
  model waits for all of its GPUs.
- `modelsFolder` `{ path, free }` is the main models folder alone, for a
  Lyrica from before `modelsFolders`; it goes a release later.
- `modelsFolders`: every models folder in order, the main one (`"Main"`)
  first, each `{ name, path, free, size, disk?, unmounted? }`: `path` on
  the host machine, `free` and `size` in bytes (null when `unmounted`, a
  folder whose drive isn't mounted), `disk` a number shared by folders on
  one file system (absent when it is the only one there). `duplicates`,
  when any: `[{ path, folders }]`, paths two folders hold, the first
  folder's copy served. `modelsFoldersSetBy: "nixos"` when the NixOS
  module's `extraModelsDirs` sets the extra folders. `POST
  /host/v1/models-folder` changes them.
- `systemRam`: `{ total, most, allowance, used, models: [{ id, name?, ram }] }`,
  the system RAM allowance (see "System RAM" below) in bytes: the
  machine's memory, the most the allowance may be, the allowance (0 is
  off), what models keep in it, and each such model. A model under a GPU
  that keeps part of itself there also has `ram`.

### Models

Used by Lyrica Local (`GET /host/v1/models`).

- `GET /host/v1/models`: the text and speech library, `{ "models": [...] }`
  with one entry per model file or folder:

  ```json
  {
    "id": "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf",
    "displayName": "Qwen 3 8B",
    "kind": "chat",
    "server": "llamacpp",
    "format": "gguf",
    "size": 5027783488,
    "sha256": "<hex, or null when not downloaded by the host>",
    "downloaded": true,
    "identity": {
      "basename": "Qwen3", "sizeLabel": "8B", "finetune": null,
      "baseModels": [{ "name": "Qwen3 8B Base", "organization": "Qwen", "repoUrl": "https://huggingface.co/Qwen/Qwen3-8B-Base" }],
      "card": { "baseModel": ["Qwen/Qwen3-8B"], "baseModelRelation": "quantized" }
    },
    "capabilities": { "tools": true, "vision": false, "embedding": false, "reasoning": ["off", "on"] },
    "contextLength": 32768,
    "maxContextLength": 40960,
    "parallel": 1,
    "sampling": { "temperature": 0.7, "topP": 0.8, "topK": 20 },
    "kvBytes": 4294967296,
    "stretch": null,
    "state": "unloaded",
    "gpus": null,
    "placement": { "mode": "auto" },
    "pinned": false,
    "vram": { "0": { "0": 7516192768 } }
  }
  ```

  - `displayName` is optional. Use it for display and search. Keep `id`
    for settings, file operations and inference. Loaded entries in GPU
    and RAM status expose the current name as `name`.
  - `server`: `llamacpp` (GGUF), `vllm` (a safetensors folder with a
    `config.json`) or `speech` (a voice model: see below). `engine`:
    `maya` on a `llamacpp` model Maya
    serves instead (a DeepSeek V4.1 or GLM-5.3 GGUF, or Maya's own GLM-5.3-Flash or Mistral 5 Nano quant, where Maya runs), `strata` on a Muse Glimmer GGUF that Strata serves instead (it can change with a GPU's settings), absent otherwise. `kind` is
    `chat`, `embedding`, `rerank`, `transcribe` (Whisper or Voxtral, on vLLM) or
    `speak`. A request for a `rerank` model never unloads a chat model
    to make room: where the two don't fit together it is refused with
    `model_unavailable`, since Lyrica asks on every turn and would swap them
    each time. Load or Pin still makes room. A GGUF is a `rerank` model (a Qwen3-Reranker) by its rank
    pooling (`pooling_type` 4) or, when it carries no pooling at all, by
    "rerank" in its name or file name: a conversion that kept it a plain
    language model has no other mark. It is served plain, never with
    llama.cpp's own rerank endpoint, and with at most 8,192 tokens of
    context, since it reads one message and one memory at a time.
  - `identity` comes from GGUF metadata (`general.basename`,
    `general.size_label`, `general.finetune`, `general.base_model.*`); any
    of it may be `null`. `card` is from the model card's `base_model` and
    `base_model_relation`, kept with a download; `null` for other files.
  - Maya reports `capabilities.ablate: true` for a matching refusal
    direction and `capabilities.dspark: true` for a complete DSpark pair.
    Vision requires the image encoder's files and an enabled `vision`
    setting. A vocabulary GGUF, projector or direction never appears as
    a separate chat model.
  - `capabilities` are what the host can tell from the file (the chat
    template's tool and thinking support, a vision projector next to it,
    pooling for embeddings). `reasoning` is `null` or the levels it takes:
    `["off", "on"]` when the template reads `enable_thinking`, or when it
    toggles thinking on/off through `reasoning_effort` (`no_think` and one
    level, as in Hy4.1 Flash);
    `["low", "medium", "high"]` when it reads `reasoning_effort` instead
    (GLM-5.3, gpt-oss), with `efforts`, the word it is given for each
    level: the effort words on the lines that read `reasoning_effort`, or
    the map it is looked up in (Muse Glimmer: `low`, `high`, `xhigh`), in
    order, lowest for `low`, middle for `medium` and highest for `high`
    (GLM-5.3: `low`, `high`, `max`), or the levels themselves when the
    template names fewer than two. Such a template has no off. A template
    that reads both, with `off` among its effort words (Qwen 4: `off`,
    `low`, `high`, `xhigh`), takes `["off", "low", "medium", "high"]` with
    `efforts` (Qwen 4: `low`, `high`, `xhigh`); one whose effort words have
    no `off` (DeepSeek V4) stays `["off", "on"]`.
    `opensThinking: true` when the template writes `<think>` itself, so a
    reply can start mid-thought with only `</think>`.
    A `transcribe` model has `"transcribe": true`. A `speak` model has
    `"speak": { "voices": [{ "id": "af_heart", "language": "en" },
    { "id": "zf_xiaoxiao", "language": "zh" }] }`: the voices the speech
    server can read, English (`en`) and Mandarin (`zh`); a Mandarin voice
    also reads the English words in Mandarin text. A Qwen3-TTS CustomVoice
    model's also has `"instruct": true`: it reads in the tone a request asks for.
  - A voice model is a folder with an `.onnx` file (in it or in `onnx/`;
    `model.onnx` where there are several), its vocabulary in `config.json`
    or `tokenizer.json`, and `voices/*.bin`, one raw float32 array per
    voice: Kokoro's ONNX export. Its `contextLength` is `null`.
  - So is a Qwen3-TTS folder (`config.json` with `model_type` `qwen3_tts`
    and `tts_model_type` `custom_voice` or `base`, `model.safetensors` and
    `speech_tokenizer/model.safetensors`), served on an NVIDIA host only. A
    CustomVoice model's voices are its speakers (`Vivian`, `Ryan`, …) and a
    Base model's the clips the Qwen3-TTS speech server carries (`Friend`);
    each is listed under both `en` and `zh`. One still downloading isn't
    listed.
  - `contextLength` is the context served. For Maya, omitting the
    setting fits the largest estimated window in steps of 1024 tokens
    between 262144 and 1048576, capped at the trained limit. A saved
    length overrides this range on the next load. The running model
    keeps its verified length until then. If the trained limit is
    unknown, save an explicit length before loading (`context_unknown`).
    Other chat models use the saved value or the largest that fits
    their GPUs once the host's other unpinned models are unloaded,
    loaded embedding models and rerankers staying (Lyrica
    embeds and reranks on every turn, so a chat model filling the GPUs would swap with
    it on each call; in steps of 1024, from 4096), never more than the
    trained length times the stretch; 32768 when nothing fits (the load is
    then refused with the reason). A chat model whose trained length is
    unknown reports 32768 but isn't loaded until a context is saved
    (`context_unknown`). It counts system RAM only for a llama.cpp
    model that can't fit its GPUs at any context: then the largest that
    its GPUs and what is left of the RAM allowance hold. A model keeps the context it loaded with
    while it stays loaded; Reload sizes it with the old instance counted as
    gone, and measures and loads it once that memory is back. `parallel`,
    `stretch`, `loras` and `capabilities.vision` are also those it loaded
    with: settings saved meanwhile show here after its next load.
    `maxContextLength` is the trained length alone, `null` when the host
    couldn't read it. `kvBytes` is the KV cache at the served context, by
    the host's estimate (`null` for voices, and where it can't tell), and
    `stretch` is the YaRN factor, or `null`. The harness plans context by
    `contextLength`. `parallel` is how many requests a chat model serves at
    once (see "Placement and serving settings"), `null` for other models; Lyrica sends it
    no more at once.
  - `forgets` (Used by Lyrica Local) is `true` for a vLLM chat model: a
    client's [forget](#forget) erases all of its text from it. Otherwise
    absent.
  - `sampling` is what the model's publisher recommends, which its server
    uses for a setting a request leaves out: a GGUF's `general.sampling.*`
    (`temp`, `top_p`, `top_k`, `min_p`, `penalty_repeat`), or a safetensors
    folder's `generation_config.json` (`temperature`, `top_p`, `top_k`,
    `min_p`, `repetition_penalty`). Only the values present; `null` when
    there are none. Lyrica shows them as the model's own and sends none of
    them. A model from a text starter with `sampling` (host/README.md,
    "Starter files") has the starter's here, `presencePenalty` too: its
    values with thinking on. The host adds them to a chat request itself.
    Another GGUF of Mistral 5 that names none gets Mistral's card values the
    same way: temperature 1.0, top-p 1.0, min-p 0.005, top-k off.
  - A GGUF's companions are never models of their own: a vision projector
    (`mmproj` in its name) and a draft (`mtp-…` or `dflash-…`, or anything
    in an `MTP` or `DFlash` folder). A GGUF whose architecture is `dflash` is
    a draft whatever its name. A model finds them beside it or in its
    repository's folder one or two levels up. Starters use the projector
    and draft paths in their manifests, and the draft can be from another
    repository. For other GGUFs the host prefers
    an F16 or BF16 projector (INT4 for INT4 weights) and the closest MTP
    name. A DFlash file must match the model filename after removing the
    draft prefix and shard suffix, or be the published draft for that
    filename. Its architecture must be `dflash` with a block size of at
    least two.
    A safetensors draft is a folder, `<model>-assistant`, with a
    `DFlash…DraftModel` config and every indexed shard. It can be on a
    different models drive. The hidden size must match. For imports the
    target name must equal `<model>` or begin with `<model>-`.
    A projector picked in the
    model's settings (`mmproj` below) replaces the one its name matches.
    `capabilities.vision` is true while it runs with its projector
    (`vision` below).
  - Nor is a LoRA adapter: a GGUF whose `general.type` is `adapter` and
    `adapter.type` is `lora`, anywhere in the models folder, whose path has no
    `,`, `:` or control character (llama.cpp's `lora-scaled` separators). A chat model's
    serving settings list those for its architecture (`adapters` below).
  - `loras`: the LoRAs a llama.cpp chat model loads, in order, `[{ file,
    strength }]` (only those on the host); absent when none.
  - `state`: `unloaded`, `loading` or `loaded`; `gpus` lists where it is
    loaded. During loading, `loading` or `calibrating` is as in Status.
  - `vram`: bytes measured on each GPU, per placement it has been loaded
    with (keyed like `0`, `0+1:1,1` or `2@0.4`, with `/moe12` or `/ngl40`
    when part of it is in system RAM). Saving its settings
    forgets these, and it is measured again at its next load.
- `PUT /host/v1/models/display-name` saves a name for all clients of
  the host. Send `{ "model": "<id>", "displayName": "Qwen 3 8B" }`.
  Use one line of up to 120 characters. A name already in use by
  another model on the host is refused. A blank string or `null`
  clears it. Returns `{ "ok": true }` without a reload.
- `POST /host/v1/scan`: reads the models folder again (text models and image
  parts). Waits for publication and returns
  `{ "models": 12, "parts": 30, "proposals": 2 }`. Concurrent requests can
  share a pass. During a scan, reads use the previous catalogue excluding
  known deletions. A scan takes as long as the disk needs; one that
  reaches no new file for two minutes, or whose worker stops, returns
  `503 unavailable`. So does one whose image recipes could not be saved: its
  text models are in the list, and the message says so.
  The host also scans at startup and after downloads and deletions.
- Each of the four calls below answers with the model's entry.
- `POST /host/v1/models/load` `{ "model": "<id>" }`: loads it where its
  placement says, and waits until it is loaded (up to 15 minutes, the time a
  measurement and a load of a large model can take; a chat request waits 2).
  Errors: `too_big`, `busy`, `model_unavailable` (the server couldn't load
  it; the message says why: its exit code, or "llama.cpp read 128.0 GB of
  this model's 200.0 GB, then nothing more for 10 minutes." when reading
  stopped, since a llama.cpp load is given 10 minutes from the last time it
  read more of the model, and the same again once it has read all of it,
  rather than 10 minutes in all), `paused`, `refused` (a vLLM model that would
  need `trust_remote_code`). A load that fails is also in host-api's log as
  `load failed` with its code and message, for when the requester has given
  up waiting.
- `POST /host/v1/models/unload` `{ "model": "<id>" }`: unloads it from all
  its GPUs; `in_use` while a request is running on it. It also takes an
  image recipe by the ID a GPU's status lists it under (`recipe:<id>`, or
  `recipe:<id>@gpu<n>` with several image GPUs), and answers
  `{ "id", "state": "unloaded", "gpus": null }`. On a model still
  loading (or being measured for its load, or reloading) it stops the load:
  the server is told to unload it, which ends a llama.cpp server mid-read
  (a vLLM one leaves the supervisor's file; a server that can't stop
  mid-load finishes and is then unloaded), its GPUs are freed, the model
  stays unloaded (a reload's previous instance isn't brought back), and the
  Load and every request waiting for it end with `load_cancelled`. It
  answers once the load has stopped.
- `POST /host/v1/models/reload` `{ "model": "<id>" }`: applies its saved
  settings now, by unloading and loading it again; `in_use` while busy.
  A refused placement leaves the previous instance serving. If the new load
  fails after unloading, the host reverts the saved settings and attempts to
  reload the previous instance. It reports the original load error even if
  restoration fails. Nothing happens to a model that isn't loaded.
- `POST /host/v1/models/pin` `{ "model": "<id>", "pinned": true }`: a pinned
  model is loaded now, where its placement says, and kept loaded; it is
  never unloaded to make room. Pins survive a restart. API access's model
  is kept loaded the same way, apart from this pin: its entry in
  `GET /host/v1/models` has `apiAccess: true`, the GPU status counts it as
  pinned, and `/host/v1/models/unload` refuses it.

### Placement and serving settings

Each model has a placement and serving settings, kept in the host's data
volume. They apply at its next load, or at once with Reload. Save-time fit
checks subtract memory currently used by other programs (GPU usage minus
this host's loaded models) and the GPU's kept-free amount. Load refusal
messages include pinned, other-program and kept-free memory.

llama.cpp loads are confirmed through the router's `/models` status. A child
that fails to load returns `model_unavailable`. If a serving child disappears
and the router says the model is not loaded, the host returns a 503
`model_unavailable`, marks it unloaded, and loads again on the next request.

For vLLM chat, the host selects parsers from `config.json` family metadata:
Qwen2.5 uses `hermes` for tools; Qwen3.x uses `hermes` and `qwen3` for
reasoning. A Qwen whose chat template writes calls as `<function=…>` tags
(Qwen3-Coder, Qwen3.5) uses `qwen3_coder` for tools instead. Llama 3.x families use `llama3_json`; Llama 2 and plain `llama`
receive no tool parser. Mistral/Mixtral uses `mistral`. Muse Glimmer
uses `muse_glimmer` for both. Nemotron 3 and 3.5 (`nemotron_h`) use
`qwen3_coder` for tools and `nemotron_v3` for reasoning. DeepSeek uses
`deepseek_v3` for tools, with `deepseek_r1` for reasoning only when the
model name or family contains `r1`. Tool parsers enable automatic
tool choice. Unknown families receive no tool flags and report `tools: false`;
embeddings and dictation receive neither parser.

- `GET /host/v1/models/settings?model=<id>` answers
  `{ "model": "<id>", "engine"?: "maya" | "strata", "gpus"?: [1], "visionDefault"?: false,
  "settings": { ... }, "contextLength": 32768,
  "maxContextLength": 262144, "trainedContextLength": 262144,
  "kvBytes": 4294967296, "ramBytes": 0, "layerTableBytes": 24696061952,
  "recommended": { ... } | null,
  "stretchUntested": false, "extras": { "vision": true, "mtp": "file" } }`:
  `engine` as in the models list, `gpus` and `visionDefault` for a Strata model
  only (the GPUs it can use, one at a time, and whether `vision` is on when it
  is not set), then the context served, its maximum (the trained
  length times the stretch), the trained length (null when the host couldn't
  read it), the KV cache at the served context by the host's estimate, what
  it would keep in system RAM where it loads first (0 when it fits its
  GPUs, plus an embedding table kept there; see "System RAM"), the
  bytes `layerTable: "ram"` would keep in RAM (`layerTableBytes`: a
  per-layer embedding table over 4 GiB and the input embeddings, only for
  a llama.cpp model with such a table), what
  the model's card recommends, and whether a stretch on this server is
  untested: true for any vLLM model until the pinned image carries the fix
  for vllm#58870 (vLLM 0.30 misreads the original context on Qwen3.5-style
  M-RoPE). `extras` says what `vision` and `mtp` can turn off: a vision
  projector, and an MTP file (`"file"`), a DFlash draft (`"dflash"`) or
  the model's own MTP layers (`"built-in"`, from
  `<arch>.nextn_predict_layers`, or from `num_nextn_predict_layers` of a
  Nemotron on vLLM), else `null`. With a DFlash draft,
  `draftTokens` is the most it drafts at once: its block less one. A model
  never set has `{ "placement": { "mode": "auto" } }`. A llama.cpp chat
  model also has `projector` (the one it loads, or null),
  `matchedProjector` (the one its name matches), `projectors` (every file
  with `mmproj` in its name under the models folder, `{ path, size }`, its
  own folders first), `adapters` (the LoRA adapters here for its
  `general.architecture`, `{ path, size, architecture, alpha }`, alpha from
  `adapter.lora.alpha` or null) and `origin` (`{ source, repo, revision }` from the
  download record, or null when the host didn't download it), where a
  missing projector, MTP or DFlash file can be looked up with `hub/files` and
  downloaded beside it.

  On `engine: "maya"` the host accepts placement, context length and
  `parallel` (1–8). Each parallel chat gets its own cache. Automatic
  sizing keeps the slot count at the 256K floor (two for the starters,
  one with MTP forced on) unless `parallel` is set. `kvBytes` includes
  every slot. DeepSeek counts the cache on each GPU as an upper bound.
  GLM Flash streams its longer cache through RAM. Full GLM keeps the
  entire cache in VRAM.

  Before routing a request, the host checks Maya's
  `/v1/models` entry for the loaded model. An absent, invalid or shorter
  context fails the load with `503 model_unavailable`. A larger window
  leaves the requested budget unchanged.

  A request to `engine: "strata"` without a `seed` gets a random one from
  the host: Strata's own default is the same number each time, so a
  regenerated answer would be nearly the same.

  On `engine: "strata"` the host accepts a placement on one GPU, context
  length, `kvCacheType` (`f16`, `q8_0` or `q4_1`, which is Strata's alone),
  `vision` (when it is not set: on if the GPU has room to read pictures, else
  off), `mmproj` and `mtp`. `settings` leaves out what was saved for llama.cpp
  and Strata can't take: another cache type, a placement that isn't one of
  `gpus`, and llama.cpp's own settings. It serves one request at a time. An automatic
  context is at most 262144 tokens, or 204800 with `f16` on a card without room for more. The
  check of `/v1/models` is the same as Maya's.

  These additional serving settings apply at load time
  only when the corresponding file or layer is present.

  | Available in `extras` | Setting | Default |
  | --- | --- | --- |
  | `vision: true` | `vision?: boolean` | On for DeepSeek's tower, GLM Flash's projector and vocabulary, or Mistral 5 Nano's projector |
  | `mtp: "built-in"` | `mtp?: boolean` | Absent lets Maya decide. True requires `parallel` 1. False disables drafting with the model's own MTP layers. Mistral 5 Nano drafts only with `parallel` 1. Auto disables drafting on one card under 60 GiB. |
  | `dspark: true` | `dspark?: "auto"`, `"on"` or `"off"` | `auto` measures DeepSeek with and without DSpark and keeps it above a 5% gain. |

  The response for a DSpark model can include `calibration`. A
  `state` of `calibrating` refers to the current load. A `failed` test
  leaves drafting off until the next automatic load. A `complete` result
  contains `enabled` (boolean) and `withDraft` and `withoutDraft` in
  tokens per second. The host reuses the result while the pack inputs,
  GPUs and engine arguments match. Explicit on or off skips calibration.

- `PUT /host/v1/models/settings` `{ "model": "<id>", "settings": { ... },
  "anyway": true }` saves them, whole, and answers with the model's entry. A
  stretch above the factor the card documents is refused
  (`above_recommended`, "Qwen documents 4.") unless `anyway` is true. A placement that
  can't work is refused (`invalid`, or `too_big` when it's about memory)
  with the reason, such as "GPU 2 doesn't allow vLLM.", "This model needs
  about 41.2 GB on GPU 0, which has 23.5 GB to give." or "A context of
  131072 tokens needs about 9.0 GB more than GPU 0 has; lower the context
  length." A load that llama.cpp's own measurement finds too big is
  refused the same way, naming it: "This model needs about 99.7 GB on GPU
  1 by llama.cpp's measurement, of it 9.2 GB for its cache and buffers;
  the GPU has 95.1 GB free." A load with no measurement is refused
  (`not_measured`), never planned from the estimate: "llama.cpp couldn't
  measure this model with a context of 500000 tokens, so the host didn't
  load it. Lower the context length or the batch size. If every model on
  this host is refused like this, llama.cpp itself is stuck: restart its
  container (docker restart lyrica-host-llamacpp-1)."

`settings`:

```json
{
  "placement": { "mode": "gpus", "gpus": [0, 1], "split": [3, 1] },
  "contextLength": 32768,
  "kvCacheType": "q8_0", "flashAttention": "on", "gpuLayers": 999,
  "parallel": 2, "batchSize": 2048,
  "chatTemplate": "{% for message in messages %}...{% endfor %}"
}
```

- `placement`:
  - `{ "mode": "auto" }`, the default: one GPU that has room without
    unloading anything (the largest first), else one where idle models can
    be unloaded, else split over as few GPUs that allow its server as can
    hold it (matching ones first; on a host with more than six, all). A
    llama.cpp split gives each GPU a share by what it has free (its memory
    less what it keeps free, what other programs, pinned and embedding
    models hold there, and the server's buffers), so a GPU another program
    half fills takes less of the model, on any number of GPUs. With a
    system RAM allowance, ways that keep nothing in RAM come first (see
    "System RAM").
  - `{ "mode": "gpus", "gpus": [...] }`: these GPUs. For llama.cpp, several
    GPUs split by `split` ratios, each 0.01 to 1000 (default: by what each
    has free, as for Auto). For vLLM, `"parallel": "tensor"` (matching GPUs, two, four
    or eight) or `"pipeline"`; by default tensor where the GPUs match, else
    pipeline.
- `contextLength`: 512 up to what the model was trained for, times its
  stretch. When unset, the host sizes the window (see `contextLength`
  under Models). Over it: "This model was trained for 262144
  tokens; with a stretch of 4 it serves 1048576 at most."
- `stretch`: `{ "type": "yarn", "factor": 4, "originalContext": 262144 }`,
  off unless set. The factor is 1 to 8 (whole for llama.cpp; 1 is no
  stretch and is not saved); the original context defaults to the trained
  length. Chat models only; one whose trained length the host couldn't
  read needs `originalContext`, which its maximum then multiplies. llama.cpp gets `rope-scaling = yarn`,
  `rope-scale` and `yarn-orig-ctx`; vLLM gets `--hf-overrides` with the
  model's own `rope_parameters` (or `rope_scaling`) and the YaRN fields
  merged in, and `VLLM_ALLOW_LONG_MAX_MODEL_LEN=1` for that server only.
- The fit check counts KV cache for the layers that hold one: `layer_types`
  entries for attention (not linear attention), else one in every
  `full_attention_interval`, else every layer; a GGUF's
  `full_attention_interval` the same way.
- llama.cpp only: `kvCacheType` (`f16`, `q8_0`, `q4_0`), `flashAttention`
  (`on` by default, `off`, or `auto` to let llama.cpp decide), `gpuLayers` (0 to 999: layers on the GPUs, the
  rest with their cache in system RAM, counted by the fit check against
  the System RAM allowance), `systemRam` (bytes, from 1 GiB: the most of the
  model that may stay in the allowance; left out, the model stays on its GPUs
  and a context they can't hold is refused. Set, an automatic context is the
  longest its GPUs and that much RAM hold, and a context set by hand fills the
  GPUs first and puts the rest there), `layerTable` (`"ram"`
  loads a per-layer embedding table over 4 GiB whole into system RAM, from
  the allowance whatever `systemRam` says, instead of llama.cpp reading its
  rows from the model file as it needs them; refused for a model without one, or while the host has
  no allowance; `"gpu"` loads the table alone whole onto the model's first
  GPU, counted in that GPU's need, needing no allowance), `parallel` (requests
  served at once, 1 to 64; see below). A `q8_0` or `q4_0` KV cache needs
  `flashAttention` left at the default or set to `on`. `vision: false` loads it without its
  projector (less memory, no images). `mmproj` is a projector picked by
  hand, a path from `projectors`, for a fine-tune whose name doesn't match
  its base's projector; it applies at the next load, and a path not in the
  models folder is refused. A projector of the wrong architecture fails when
  the model loads. `mtp: false` turns off drafting, which is on when the
  model has an MTP file or layers, or a DFlash file: llama.cpp gets
  `spec-type = draft-mtp` or `draft-dflash`, `spec-draft-n-max`
  (`draftMax`: with MTP 1 to 6, 2 by default; with DFlash 1 to
  `draftTokens`, all of them by default) and, for a file, `model-draft`.
  A vLLM chat model keeps `mtp: false` even while the draft is missing.
  When enabled, vLLM drafts `draftTokens` (`--speculative-config`), or 5
  tokens with a Nemotron's own MTP layers, as NVIDIA's card does on one
  RTX PRO 6000. `loras` (`[{ file, strength }]`,
  up to 8, strength 0 to 2, files from `adapters`) loads LoRA adapters with
  the model as `lora-scaled`, in that order; a file not on the host or made
  for another architecture is refused, and one deleted later is left out at
  the next load. The fit check counts the projector and the draft file while
  they are used, and the LoRAs on the model's first GPU.
- vLLM only: `memoryShare` (0.05 to 0.95 of each of its GPUs; by default
  what the model needs, in steps of 5%, so several vLLM models can share a
  GPU), `maxSeqs` (requests served at once, 1 to 1024; see below), `dtype`
  (`auto`, `bfloat16`, `float16`).
  The weights and the KV cache for the context must fit in the share of
  each GPU (`too_big` otherwise, saying to lower the context length or
  raise the share). A vLLM server that exits while starting fails its load
  at once (`model_unavailable`), rather than after the load timeout.
- Requests a llama.cpp or vLLM chat model serves at once: `parallel` (llama.cpp) or
  `maxSeqs` (vLLM), else by the context it is served with: 1 below 200k
  tokens, 2 from 200k, 4 from 500k (Mistral 5 Nano on Maya uses 1 while drafting, Strata always 1). They share one cache of the whole
  context (llama.cpp gets `kv-unified = true`), and the model list reports
  the number as `parallel`, which the daemon never exceeds.
- Both: `batchSize` (32 to 65536: llama.cpp's batch size, vLLM's batched
  tokens; a llama.cpp model with experts in system RAM reads prompts in
  steps of the whole batch, and on a CMP 100-210 in steps of up to
  2048 of them), `chatTemplate` (a Jinja template, at most 64 kB, used instead of
  the model's own).
- A setting for the other server, or one not listed, is `invalid`.

### Recommended settings

What a model's card recommends for its context, kept with the model:
`{ "native": 262144, "stretched": 1010000, "factor": 4,
"originalContext": 262144, "source": { "hub": "huggingface", "repo":
"Qwen/Qwen3.8-27B", "revision": "<sha>", "at": "<ISO time>" } }`; a card
with no recipe has `native` only. It is filled when a download from a hub
finishes, and on `POST /host/v1/models/lookup`
`{ "model": "<id>", "repo": "owner/name" }`, which answers like `GET
/host/v1/models/settings`. Without `repo`, the host reads the repository the
model was downloaded from, or the one its GGUF names
(`general.source.huggingface.repository`, `general.base_model.0.repo_url`);
with neither it answers `need_repo`. `repo` may be `modelscope:owner/name`
or a link. A hub token in `x-hub-token` is used only when `x-hub` names the
hub the lookup reads. The dashboard's Settings drawer for a chat model
has **Look up**, asking for the repository on `need_repo`, and its model
list shows each model's KV cache and stretch.

The fetch service reads the repository's `config.json` and `README.md`
(`POST /read`: at most 1 MB, returned as text, never written; `.md` is still
never downloadable). It takes `max_position_embeddings`, the first YaRN
block in the card and its first `-c N … --yarn-orig-ctx M` line, and, when
a quantization's card has no recipe, its `base_model`'s card one hop on.
Only the repository's name and revision leave the host.

### GPUs

- `PUT /host/v1/gpus/<index>`
  `{ "servers": ["llamacpp", "vllm", "images"], "keepFree": 536870912, "excluded": false }`:
  what the GPU may run, the bytes it always keeps free, or that it is left
  out entirely (a GPU kept for the display, for example). Every field is
  optional; the defaults are all the servers this host runs, 512 MiB, and
  not left out (left out for an integrated GPU beside a discrete one). A
  server installed later is allowed, unless it was turned off here before. A
  server the host doesn't run is `invalid`. A GPU never runs a server
  whose image has no kernels for its compute capability (nvidia-smi's
  `compute_cap`), whatever its settings say: llama.cpp needs 5.0, vLLM
  7.5, ComfyUI 7.5 (CUDA 13; stable-diffusion.cpp in its place on a CMP
  is built for 7.0), speech 7.5 (cuDNN 9), or 7.0 on a host with a CMP
  100-210 or no card of 7.5, whose speech image keeps Volta's cuDNN. So a CMP
  100-210 (7.0) never runs vLLM or ComfyUI, and a Pascal card runs llama.cpp
  only: options and the automatic context leave it out for the others.
  `keepFree` must be less than the GPU's memory.
  Models it may no longer hold are unloaded (`in_use`, with nothing
  changed, while a request runs on one or one loads), and nothing loads by
  the old settings meanwhile. When one can't be unloaded, the old settings
  come back. Answers `{ "settings": { ... } }`.
- A GPU can hold several models of any mix. A model split over several GPUs
  loads only when each has room, counts against each, and unloads from all
  at once.

### System RAM

- `PUT /host/v1/memory` `{ "systemRam": 34359738368 }`: the bytes of system
  RAM llama.cpp models may keep there when they don't fit their GPUs, 0
  (the default) for none. At most the machine's memory less llama.cpp's
  prompt cache (an eighth of it, from 8 to 64 GiB) and 8 GiB for the
  system (`most` in the status); more is `invalid`. Lowered below what
  models keep there, those models are unloaded first (`in_use` while a
  request runs on one). Answers the status's `systemRam`.
- Only a way of running that can't fit its GPUs even once the host's other
  models that can be unloaded are (other programs and pinned models stay)
  keeps part of the model in system RAM, and only what the GPUs lack. For
  a mixture of experts, the experts of its first N layers (llama.cpp's
  `n-cpu-moe`), which costs the least speed: N is the fewest that lets
  each GPU hold the layers it is given, counting each layer's own experts
  (a dense layer frees nothing) and the output layer on the last GPU. On
  Auto the split is then set in layers to fit each GPU (layers + 1 slots,
  as llama.cpp splits them with the output layer last); a split set by
  hand keeps its layers, so N may reach into the last GPU's. Else whole layers with their cache (`n-gpu-layers`
  below its layer count), which llama.cpp takes from every GPU by the
  split. A model that fits after unloading idle ones never spills, and a
  way that keeps less in system RAM comes before one that keeps more: a
  model that fits across all its GPUs uses them all (unloading idle
  models if it must) rather than one GPU with the rest in RAM.
- Models in system RAM share the allowance as models on a GPU share its
  memory: idle ones are unloaded to make room (host/README.md, "Making
  room"), never a pinned one or one in use. Past the allowance even when nothing
  else is there, a load is `too_big`, naming both numbers.
- vLLM, image recipes and voices never use it. A model without `systemRam` in its settings, or with `gpuLayers` set by
  hand, never spills into it; an embedding table it keeps in RAM (below) still counts.
- A per-layer embedding table (`per_layer_token_embd.weight`, as in
  Gemma 4, Qwen3.8-Flash-Next or Qwen 4) stays off the GPUs unless
  `layerTable` is `"gpu"`, so the fit check leaves it out. llama.cpp reads one over 4 GiB from the model file as it
  needs rows; when other files crowd it out of the page cache, long
  prompts wait on the disk with the GPUs idle. `layerTable: "ram"` loads
  it whole instead (llama.cpp's `lazy-mode = off` and `load-mode = none`)
  and counts it against the allowance, whether or not the rest spills.
  Without mmap the input embeddings (`token_embd.weight`), which llama.cpp
  also keeps on the CPU, load whole too, so the allowance counts them with
  the table. `layerTable: "gpu"` loads it whole onto the model's first GPU
  (`lazy-mode = off` and `override-tensor =
  per_layer_token_embd\.weight=<that GPU>`; llama.cpp otherwise keeps
  input tensors on the CPU), and the fit check adds the table alone to that
  GPU's need; spilling moves layers and leaves the table there. The input
  embeddings stay on the CPU.
- A model larger than the host's system RAM is read straight from disk
  (`load-mode = dio`) rather than mapped, so the page cache never
  holds it and the GPUs fill as the file is read (host/README.md,
  Models). Its input embeddings then sit in RAM too, uncounted: at most a
  few hundred MB.

### Pause, resume, restart

- `POST /host/v1/pause`: answers at once with `{ "state": "pausing" }`
  (pause, resume and restart answer only the state; Lyrica reads the status
  after).
  Queued and new requests get `paused` at once. The running jobs and any
  load under way finish, then every model is unloaded (vLLM's servers are
  stopped) and the state is `paused`: nothing of the host's stays in VRAM.
  Anything that couldn't be unloaded is listed in `problems`. Downloads
  continue. Survives a restart.
- `POST /host/v1/resume`: back to `running`. It answers then, while pinned
  models are still loading again; others load on demand. Pause, resume and restart run one after
  another, never interleaved.
- `POST /host/v1/restart`: fails queued requests with `restarting`, unloads
  everything and asks each server to reset. It answers once the host is running
  again, while pinned models are still loading.
- `POST /host/v1/update` with `{ "tag": "update/<name>", "commit": "<sha>" }`,
  the tag alone, or `{ "commit": "<sha>" }` alone for Lyrica's latest merge
  (a paired Lyrica, or the dashboard): asks the host's updater (README.md,
  "Updates") for that release, and answers `202`
  with `{ "update": … }`. `409 unavailable` when the host has no updater
  (no systemd, NixOS with `services.lyrica-host.updates.enable` off, or an
  install from before updates), with the reason;
  `409 updating` while one runs. `update` is `{ available, reason?, state,
  since?, tag?, error?, last? }`: `state` is `idle`, `requested`, `fetching`,
  `downloading` (new engines' images, while the host serves), `draining`, `building`, `rolling-back` or `failed`; `error` names the
  failed step (`fetch`, `pause`, `drain`, `probation`, `stopped` when the
  run was stopped partway, or a refusal such as `not on main`); `last` is the last update, `{ tag, commit, at, ok }`. While it
  updates the host pauses, restarts and, unless it was paused before,
  resumes. A commit is a 40-hex hash. With a tag and a commit, the tag must point at the commit
  (`not the tag's commit`); a commit alone is labelled `main` in `tag` and
  `last.tag`.
- `POST /host/v1/models-folder` with `{ "path": "/mnt/big/models" }` (a
  paired Lyrica, or the dashboard): asks the updater to move the host to
  that folder on the host machine (README.md, "The models folder"), and
  answers `202` with `{ "update": … }`. With `extra`, a list of at most 8
  `{ name, path }`, the extra folders become that list, in order (`[]`
  removes them); without it they stay. A name is 1 to 32 of `a-z 0-9 - _`
  starting with a letter or digit, never `main`, and unique. `400` for a
  path that isn't absolute or holds a control character or `:`, or a
  bad list; `409 unavailable` when the host
  has no updater; `409 updating` while one
  runs. While it moves, `update.models` is the folder asked for, and `state`
  goes through the same steps as an update; a refusal leaves `state`
  `failed` with `models` and `error`: `not a folder`, `a system folder`,
  `holds the host's own files`, `someone else can change it`, `its lyrica
  subfolder isn't a folder`, `not a folder name`, `more than 8 folders`,
  `one folder inside another`, `set by the host's NixOS configuration`,
  `pause`, `drain`, `fetch` (the running commit wasn't in the updater's repository
  and couldn't be fetched) or `probation` (it went back to the old folder).
  `last` is then `{ models, commit, at, ok }`.
- `POST /host/v1/engines` with `{ "engines": ["comfyui", "kokoro"] }` (a
  paired Lyrica, or the dashboard; never an API access key): asks the updater
  for this whole list of engines besides llama.cpp, by ID, and answers `202`
  with `{ "update": … }`. The list as it is answers `200`, changes nothing and
  sets `engineChoice.asked`. An engine chosen before that can't run here now
  stays chosen. `400` for a bad list or an engine this host doesn't offer;
  `409 unavailable` for one this machine can't run, or while `locked`; `409
  no_space` when Docker's drive has no room; `409 updating` while the updater
  runs. While it runs, `update.engines` is the list asked for. A refusal or
  failure leaves `state` `failed` with `engines` and `error`: `not an engine`,
  `set by the host's NixOS configuration`, `not enough disk`, `download` (the
  images; nothing changed), `pause`, `drain`, `fetch` or `probation` (it went
  back to the engines before). `last` is then `{ engines, commit, at, ok }`.
- After an unload, a server's process can take seconds to let go of its
  memory, and ComfyUI frees a model in steps, only once it has moved every
  model to system RAM. Until all of it is back (30 s at most), a request
  that wouldn't fit there waits for it rather than failing with `too_big`,
  and a load that unloaded something to make room plans again once the GPU's
  use has stopped falling for 2 s.

### Models folders

A host reads its main models folder (`/models` in the containers) and up
to 8 extra ones on other drives (`/models-extra/<n>`) as one
(docs/briefs/models-folders.md, README.md "Extra models folders").

- An ID is a path inside whichever folder holds it. When two folders hold
  the same path, the first in the list wins; the others are listed in
  `duplicates` and not served.
- An extra folder counts only while its `lyrica/.lyrica-folder` marker
  holds its own path on the host machine. Without it (a drive that isn't
  mounted leaves an empty mount point) the folder is `unmounted`: nothing
  is read from it or written to it, and its models come back, with the
  same IDs, once the drive is mounted and the host restarts.
- `GET /host/v1/models` gives each model its `folder` by name.
- Downloads, uploads, text starters, starter installs and recipe imports
  take `folder`, a folder's name: they go there, or, without it, into the
  mounted folder with the most free space. One request's files go into one
  folder; a file the host downloaded before is downloaded again where it
  is (`409` naming that folder when another is asked for). `409` for a
  folder that isn't mounted, `404` for a name the host doesn't have.
  A download into an extra folder lists `folder`.

### Usage

`GET /host/v1/usage`: counts since the host first started, per model.
Renamed models include `displayName` alongside the original `id`. The
counts exclude prompts, results and who asked.

```json
{ "since": "2026-10-01T00:00:00Z",
  "models": [{ "id": "<model id or recipe id>", "requests": 120, "promptTokens": 50000,
               "completionTokens": 9000, "images": 0, "audioSeconds": 0, "seconds": 340.5 }] }
```

`audioSeconds` is the audio transcribed (from a WAV file's header; 0 for
other formats) or spoken.

### Forget

Used by Lyrica Local.

`POST /host/v1/forget` with `{}`: only a paired client, and only for its
own work. It answers `202 {}` at once; then the host lets go of what the
client's requests left since its last forget:

- the prompt slots of each llama.cpp model that served the client's
  `/v1/chat/completions` or `/v1/completions` are erased (llama.cpp's
  `POST /slots/<id>?action=erase`, every slot of the model, each once its
  request ends; the preset sets `slot-save-path` to the container's tmpfs
  to turn the route on). The model stays loaded. What llama.cpp saved of
  those slots in its RAM prompt cache stays until newer prompts push it
  out or the model unloads: llama.cpp has no call that erases it;
- each vLLM chat model that served them drops all its caches: prompts on the
  GPUs and in host memory, and pictures. The model stays loaded. vLLM can do
  this only while no request runs, so on a busy model the host waits for
  such a moment, however long, unless the model unloads first. A vLLM that
  can't do it is counted as failed in the log. The freed memory is not blanked: new prompts write over it. A Maya model's
  prefix cache and Strata's conversation have no erase (Lyrica Local warns about both);
- the client's Headless Koharu scans are dropped (`POST /drop` on the
  Headless Koharu server).

A request that was waiting or running during a forget counts for the next
one too.

Lyrica Local calls it when a chat is deleted, when it locks and when it
quits. The log says how many models and scans, never which.

## Downloads

Fetching is done by the host's `fetch` service. It is the only part of
the host that downloads, and nothing that sees prompts (host-api, the model
servers) has a route out.

- Sources: `huggingface`, `modelscope`, `civitai`, or `url` (https only).
  On Civitai a repository is a model's number, and its files are every
  version's, each at `<version id>/<file name>` with the SHA-256 Civitai
  publishes; only files whose download link is on `civitai.com` are listed.
- `upload` is a file sent from the user's computer ("Uploads" below).
- A gated repository's token travels in the `X-Hub-Token` header of the
  request that needs it. The host passes it to `fetch` for that request and
  never stores or logs it. It is sent only to that hub's own host
  (`huggingface.co`, `modelscope.cn` or `civitai.com`), never to a CDN it
  redirects to, and never with a link. A starter install or a recipe's
  missing parts can come from two hubs: Hugging Face's or ModelScope's
  token is `X-Hub-Token`, and Civitai's travels apart in `X-Civitai-Token`,
  each used only for its own hub's parts.
- Allowed weights include `.gguf`, `.safetensors`, `.onnx` and `.bin`.
  Model folders may include `.json`, `.txt`, `.jinja`, `.model` and
  `.tiktoken`. The host refuses code and `.pt`, `.pth`, `.ckpt`,
  `.pkl` and `.pickle`. It checks the float32 arrays in `voices/*.bin`
  and whisper.cpp's `ggml-*.bin` files. Other `.bin` files are opaque,
  including those from direct links and uploads. Only accept them from
  trusted publishers. A checksum cannot rule out malicious code.
- Each file goes to `lyrica/<source>/<repo>/<path>` (for a link,
  `lyrica/url/<hostname>/<file name>`) in the models folder. It downloads
  under a temporary name, is checked against the hub's SHA-256 (or the one
  given with a link), and only then gets its real name. A link without a
  checksum is kept but marked unverified. A wrong checksum leaves nothing
  behind.
- Addresses, redirects included, must be public: loopback, private,
  link-local, CGNAT and tailnet ranges, and multicast are refused; for
  IPv6, only global unicast is allowed.
- A link must say its size (`Content-Length`), and free space is checked
  against it and every download already queued. No download is written past
  its size. A link's query string is kept in memory for the transfer only
  and never recorded; while the link downloads, its `url` shows it in full.
- A link is at most 1024 characters, https, with no user name or
  password, and only one downloads at a time (`in_use` otherwise).
- **Known channel.** A paired client can still carry data out of the host
  in a link's path or query: a little at a time, one link at once, and
  each shown in full on the dashboard's Downloads. These limits make it
  slow and visible, not impossible.
- A file must be what its name says (a GGUF header, a readable safetensors
  header) before it appears.
- A sharded model is offered once all its shards are here, by its index or,
  until that arrives, by the count in its shards' names.
- A link to a file name that another link from the same site already
  downloaded is `invalid`, unless its `sha256` is the recorded one: delete
  the first file to download the other.

### `GET /host/v1/hub/files?source=huggingface&repo=Qwen/Qwen3-8B-GGUF&revision=main`

`revision` is optional (default `main`; `master` on ModelScope).

```json
{
  "source": "huggingface", "repo": "Qwen/Qwen3-8B-GGUF", "revision": "<commit sha>",
  "gated": false,
  "card": { "baseModel": ["Qwen/Qwen3-8B"], "baseModelRelation": "quantized" },
  "free": 512110190592,
  "files": [{
    "path": "Qwen3-8B-Q4_K_M.gguf", "size": 5027783488, "sha256": "<hex or null>",
    "allowed": true, "reason": null,
    "present": false, "fits": true
  }, {
    "path": "pytorch_model.pt", "size": 16000000000, "sha256": null,
    "allowed": false, "reason": "Pickle files can run code when loaded.",
    "present": false, "fits": true
  }]
}
```

`present` is true when that file is in the download record (same
destination and checksum) and in a models folder, or its folder's drive
isn't mounted now. `fits` compares its size with free space; for a file
that failed part way, only the bytes still missing. `sha256` is null when
the hub hides it (a gated repository listed without a token).
A gated repository without a valid token fails with `refused` and a message
saying a token is needed, here or when the download is asked for.

### `POST /host/v1/downloads`

```json
{ "source": "huggingface", "repo": "Qwen/Qwen3-8B-GGUF", "revision": "main",
  "files": ["Qwen3-8B-Q4_K_M.gguf"] }
```

or `{ "source": "url", "url": "https://...", "sha256": "<hex, optional>" }`.

Checks free space for the whole set first (`no_space`), less what a failed
download of the same files left; without a `folder`, those carry on in the
folder that holds it. Then answers `202`
with `{ "downloads": [<download>] }`. A `refused` file refuses the whole
request.

A **download**:

```json
{ "id": "<uuid>", "source": "huggingface", "repo": "Qwen/Qwen3-8B-GGUF",
  "revision": "<commit sha>", "url": null,
  "path": "lyrica/huggingface/Qwen/Qwen3-8B-GGUF/Qwen3-8B-Q4_K_M.gguf",
  "size": 5027783488, "received": 1200000000,
  "state": "downloading", "verified": null, "error": null,
  "startedAt": "...", "finishedAt": null }
```

- `state`: `queued`, `downloading`, `uploading` (an upload, "Uploads"
  below), `verifying`, `done`, `failed` or `cancelled`. A download that lost its connection or met a busy server
  stays `downloading` while it waits to try again (host/README.md,
  Downloads); it is `failed` only after five tries in a row get no further.
  A finished download is `done` once the host lists its model, and
  `verifying` until then: read `/host/v1/models` when it says `done`.
- `error`: why it failed. On a `verifying` one, why the last model scan
  failed; the host scans again every few seconds.
- `verified`: `true` (checksum matched), `false` (no checksum was given; the
  file is unverified), or `null` until done.
- Unfinished downloads resume after a restart. The token isn't kept, so
  a gated download interrupted by a restart fails with "Start this download
  again to give the token."; starting it again resumes the partial file.

### Other download calls

- `GET /host/v1/downloads`: all downloads, newest first, until cleared.
- `GET /host/v1/downloads/<id>`
- `DELETE /host/v1/downloads/<id>`: cancels an unfinished download and
  deletes its partial file, or clears a finished one from the list (a
  failed one's partial file is deleted then too).

### Text starters

The chat, embedding, reranker, voice and dictation models worth starting with, each
pinned to a revision (one file each in `host/starters/text/`, README.md
"Starter files"; image starters are recipes, below). The dashboard's and Lyrica's Download text model pages
read the same list.

- `GET /host/v1/text-starters` → `{ starters }`: those the host's servers
  run, on a GPU or the CPU (dictation only on the one server that does it
  here), each `{ id, model, name, variantOf?, variant?, kind, server,
  engine?, vision, repo, size, needs, state, fits, missing? }`. `missing`
  is the ID of the engine it needs, on a host that lacks it and can install
  it from here (`engineChoice`: no `reason`, not `locked`); dictation starters
  of a missing engine are listed only while no engine does dictation here.
  Its files can be downloaded before the engine is there. One whose server's AMD image can't
  read it (Muse Glimmer 1.5 on vLLM) is listed only on a host with NVIDIA
  GPUs. A starter with `engine` `maya` is listed only where Maya
  runs or could be installed, across the GPUs that allow llama.cpp, or `ram` when it fits in them and
  the machine's memory together (Maya keeps what they don't hold in its own
  RAM, outside the allowance). One with `engine` `strata` is listed
  where Strata runs or could be installed. Its `fits` is `gpu` when one
  V100-class GPU in use holds it, else `too_big`, never `ram`. A model's sizes share
  `variantOf`, each with its `variant` label (`Q3`, `9B`). `size` is the
  bytes to download, `needs` the GPU memory it wants loaded. `state` is
  `here` once the model and its pinned companions are present. The
  serving projector override has no effect on this check.
  It is `downloading` while its own weights or a missing companion for
  installed weights are on the way, otherwise `available`. A starter
  missing only its projector, MTP or DFlash files reports the size of those
  missing files. `fits` is `gpu`, `ram` (system RAM plus
  GPU memory), `cpu` or `too_big`.
- `POST /host/v1/text-starters/<id>/download` → `202 { downloads }`:
  downloads its files at the pinned revision from Hugging Face, those not
  here yet, with `X-Hub-Token` when sent. `404` for a starter this host
  doesn't list; `409 starter_gone` when the repository no longer has one
  of its files. Body `{ folder? }` ("Models folders"). Maya companions and llama.cpp
  projectors stay in the same folder as the weights, including when
  another variant already has a shared file queued there. A different selection returns
  `409 folder`. An existing vLLM assistant download resumes on its own
  drive. If fetch has every file but the host still cannot assemble the
  starter, the request returns `409 folder`. The GLM IQ2_M starter also fetches the shared direction
  from the pinned Maya-XS repository. Downloading the starter again skips
  recorded files with matching checksums.

### Uploads

A file from the user's own computer comes through Lyrica in pieces and is
listed with the downloads (`source: "upload"`, no `url` or `repo`).

- `POST /host/v1/uploads` `{ "name": "mine-Q4_K_M.gguf", "size": 30000000000, "folder"?: "nvme2" }`:
  answers `201` with a download in state `uploading` and its `received`
  bytes. Only `.gguf`, `.safetensors` and `.bin` names, with no folder, go
  (`refused` otherwise); the file goes to `lyrica/upload/<name>`, its ending
  in small letters (`Mine.GGUF` is saved as `Mine.gguf`, as a download is),
  since the scan and the servers look for that. Free space
  is checked for the whole file (`no_space`). Asking again with the same
  name and size while that upload is unfinished answers the same upload with
  what has arrived, so a browser that lost its place carries on from there.
  A name already on the host is `invalid` until that file is deleted.
- `PUT /host/v1/uploads/<id>?offset=<bytes>`, body
  `application/octet-stream`: the next piece, at most 64 MiB, starting at
  `offset`, which must equal what has arrived (`in_use` otherwise). A piece
  that comes while another of the same upload is arriving, or starting up
  to 256 MiB ahead of what has arrived, waits its turn (a minute at most
  for those before it to arrive), so a browser can keep several on their
  way. Nothing past the
  file's size is kept (`invalid`). A piece cut off part way keeps what
  arrived. Answers the download.
- When the last byte arrives the upload is `verifying`: the file must be
  what its name says (as a download), or it is deleted and `failed`. Then
  it gets its real name and a line in the download record, `verified:
  false` (there is no published checksum to compare with), and is `done`.
- An `uploading` upload waits for its next piece as long as it is listed,
  across restarts (a restart trims a part past its size, and checks one
  whose last piece had arrived), and counts against free space until it is cancelled
  (`DELETE /host/v1/downloads/<id>`, which deletes what arrived).

### The download record and deleting

- `GET /host/v1/files`: the download record, one entry per file fetch
  downloaded:

  ```json
  { "path": "lyrica/huggingface/...", "size": 5027783488, "sha256": "<hex>",
    "verified": true, "downloadedAt": "...",
    "source": "huggingface", "repo": "Qwen/Qwen3-8B-GGUF", "revision": "<sha>", "url": null,
    "card": { "baseModel": ["Qwen/Qwen3-8B"], "baseModelRelation": "quantized" } }
  ```

- `GET /host/v1/models/files?model=<id>` lists the files under the
  folder selected by the scan. This includes manually installed files
  and all shards of a split GGUF (first shard first). Symlinks and
  partial downloads are excluded. An unknown model returns `not_found`.

  ```json
  { "folder": "ssd", "preview": "<opaque value>",
    "files": [{ "path": "atlas.gguf", "size": 1024, "downloaded": true }] }
  ```

- `DELETE /host/v1/models/files?model=<id>&preview=<value>` deletes the
  files in that folder. Send the preview from GET. It identifies the
  folder, model ID, paths and file metadata. The host does not read the
  weights. An unavailable folder or changed preview returns `refused`.
  Request a fresh list and ask for confirmation again. Only hosts with
  one configured folder accept a DELETE without a preview.
  The host unloads a loaded model first (`in_use` if a request is
  running, before any file goes). Fetch deletes files under `lyrica/`.
  The updater deletes the rest as root in the same folder
  (`unavailable` without an updater, `updating` during an update). Answers
  `{ "deleted": ["<path>"], "unloaded": ["<model id>"] }`, with
  `"left": { "files": [...], "reason": "..." }` when a file after the
  first was refused.

## Image models

Image models are **recipes** of **parts**. Lyrica names a confirmed recipe
and gives parameters; the agent never names parts or workflows. The only files a
request names are LoRAs the recipe lists in `takesLoras` ("LoRAs for one job").

Every call here is open to any paired client, including installing,
confirming and deleting. The host doesn't know who is behind a client:
lyricad decides which of these only an administrator may ask for.

### Parts

`GET /host/v1/parts`: every image model file found in the models folder,
as `{ "parts": [...] }`, each entry like this:

```json
{ "file": "lyrica/huggingface/Comfy-Org/z_image_turbo/split_files/vae/ae.safetensors",
  "size": 335304388, "format": "safetensors",
  "role": "vae", "slot": null, "arch": "flux", "precision": "bf16",
  "downloaded": true, "usedBy": ["<recipe id>"], "vram": null }
```

- `role`: `checkpoint` (holds its own encoders and VAE), `diffusion`,
  `text_encoder`, `vae`, `lora`, `upscaler` (a SeedVR2 DiT),
  `latent_upscaler` (LTX-2's), `interpolator` (RIFE 4.7 or later, or
  FILM, for ComfyUI's own frame interpolation), `clip_vision` (CLIP
  ViT-H's image half, SCAIL-2's), `segmenter` (SAM 3.1, which finds and
  tracks people for SCAIL-2), or `unknown`.
- `slot`: for a text encoder, which one: `clip_l`, `clip_g`, `t5`, `umt5`
  (Wan's), `qwen2.5vl`, `qwen3` (Qwen3 4B), `qwen3_8b` (FLUX.2 klein
  9B's, by its 4096-wide embedding), `qwen3.5_9b` (MOSS-Image's, its
  linear-attention layers), `qwen3vl` (Qwen3-VL 4B), `qwen3vl_8b`,
  `qwen3vl_32b` (MiniMax H3's), `gemma4_12b` (LTX-2.5's), `ph3`
  (P-H3-Image's Qwen3-VL 4B, told by its text connector), …. For Wan 2.2
  14B's two experts and their LoRAs, `high` or `low` (read from the file
  name, as their tensors are alike); a speed LoRA otherwise (turbo, lightning, lightx2v, FastWan or a step
  count in its name), `speed`;
  SCAIL-2's DPO LoRA (by name), `dpo`; MiniMax H3's VFX Edit LoRA and MOSS-Image's edit LoRA (by
  name), `edit`; an audio VAE, `audio`. Otherwise
  `null`.
- `arch`: the architecture read from the tensor names (`sdxl`, `flux`,
  `z-image`, `qwen-image`, `qwen-image-2.1`, `krea2`, `flux2-klein-4b` and
  `flux2-klein-9b` (FLUX.2 klein, by its text input's width; its VAE, 32
  latent channels, is `flux2`), `flux3-klein`, `moss-image`, `seedvr2`,
  `wan2.2-5b`, `wan2.2-t2v-14b`, `wan2.2-i2v-14b`, `ltx2`, `minimax-h3`,
  `minimax-h3-ref2va`, `p-h3-image` (H3's tensors plus a timestep table 16 wide; the
  w6a8 repacks of H3 itself carry one 8 wide;
  its VAE by a single-frame decoder), `minimax-h3-image` (MiniMax's own
  picture model: the timestep table and no audio stream; its VAE's
  single-frame decoder is 1024 wide inside, P-H3-Image's 2048), `scail2`, `clip-vision-h`, `sam3`,
  …), or `null`.
  MiniMax H3's two checkpoints have the same tensors, so a file whose name
  says `ref2va` (or a LoRA's `ref2v`) is `minimax-h3-ref2va`, the other
  `minimax-h3`. An H3 LoRA whose name doesn't say `minimax_h3` (fal's,
  Pika's) is told by its keys, attention as one `qkv_proj` plus the token
  refiner. Wan 2.2 14B's VAE is Wan 2.1's, which reads as
  `qwen-image`; the 5B's is `wan2.2`. A LoRA's is its model's, except that
  Wan 2.1 and 2.2 14B LoRAs share one layout, `wan`, which fits the 14B
  and SCAIL-2 recipes, and a `minimax-h3` LoRA also fits
  `minimax-h3-ref2va` recipes; a Wan LoRA 3072 wide (`self_attn.q`) is the 5B's,
  `wan2.2-5b`. A Qwen-Image 2.1 LoRA has Qwen-Image's tensor names, so it
  reads as `qwen-image-2.1` only when its metadata's `ss_base_model_version`
  says `qwen_image_2` or its file name says "qwen-image-2.1" or "qwen21". A file whose
  architecture has no template stays a file: it is listed but no recipe
  can use it. `flux`, `qwen-image`, `flux2-klein-4b`, `flux2-klein-9b`
  and `wan2.2-5b` have no template; they are still read, so such a file
  isn't proposed under another template, and `qwen-image` and `flux` still name
  the VAEs that Wan 14B and Z-Image take.
- `precision`: `fp32`, `bf16`, `fp16`, `fp8`, `int8`, or a GGUF quantisation such
  as `Q4_K`.
- Only the safetensors header (or GGUF metadata) is read, never the
  weights. A Wan GGUF (`general.architecture` `wan`, as QuantStack's
  Wan 2.2 A14B quants are) also has its tensor list read, so its
  architecture and expert come from its tensors and name as a safetensors
  file's do. A tensor ComfyUI-GGUF flattened to fit GGUF's four dimensions
  takes its true shape from `comfy.gguf.orig_shape.<name>`. Files are used
  where they are.
- Architectures with templates: `sdxl` (a checkpoint, or
  diffusion model, encoders and VAE), `z-image`, `krea2` (create; with
  recipe defaults for the Krea2T-Enhancer, RES4LYF's sampler and a second
  pass, below; `shift` is Flux's, set through `ModelSamplingFlux` and
  sd.cpp's flow shift alike, and defaults to Turbo's own 1.15; a recipe with
  `minShift`, Krea 2 Raw's, has `shift` at 1024×1024 and `minShift` at 256×256,
  on a line between and beyond them by the image's size, on ComfyUI only),
  `qwen-image-2.1` (create and edit from one recipe, with
  the Turbo's 8-step `sigmas` from the recipe's defaults, or, for a recipe
  without them such as the base model, its `steps` on its `scheduler`; an
  edit near the picture's own size, up to `editMegapixels`), `p-h3-image`
  (create and edit from one recipe, up to 3 references, one image per
  request; the picture to edit scaled to the recipe's `editMegapixels`
  first and its sigmas from the recipe's defaults), `minimax-h3-image`
  (the same, on MiniMax's own conditioning node with H3's 32B encoder, no
  shift, and its steps on a scheduler), `seedvr2`
  (upscale), and the video ones: `ltx2` and `minimax-h3`
  (video and animate), `wan2.2-t2v-14b` (video), `wan2.2-i2v-14b`
  (animate), `scail2` (motion), `minimax-h3-ref2va` (video and animate on
  a ref2va checkpoint such as Singularity: no references for a text clip,
  an image anchored as the first frame by a guide; its continuation,
  `minimax-h3-ref2va-continue.json`, anchors the clip so far the same way
  from references, so it chains to 60 s too) and `minimax-h3-edit` (edit_video, on H3's
  ref2va model with the VFX Edit LoRA). Both H3 video templates take an
  optional `realism` LoRA slot (fal's Realism People, at the slot's
  `strength`: 0.7 on `minimax-h3`, 0.5 on `minimax-h3-ref2va`); a LoRA slot with a
  `trigger` word puts it at the start of every prompt, chained clips' too,
  when the recipe has that LoRA. Where an architecture has two
  templates, a scanned model is proposed with the one whose LoRA slots the
  scanned files fill most (a ref2va checkpoint beside the VFX Edit LoRA is
  an editor, otherwise a video model), then by whether its name says
  "edit". A model with two experts takes both in
  one recipe, with the LoRAs its template names; any other LoRA goes onto
  both experts, or onto the one a `high` or `low` LoRA was made for. A file that names a
  template under `continues` (`minimax-h3-continue.json`,
  `minimax-h3-ref2va-continue.json`) is that
  template's continuation, the workflow that makes the next clip of a
  longer video, not a template of its own.

### Recipes

Used by Lyrica Local (`GET /host/v1/recipes?state=confirmed`).

```json
{
  "id": "<uuid>",
  "name": "Z-Image Turbo",
  "state": "confirmed",
  "ready": true,
  "arch": "z-image",
  "template": "z-image",
  "does": ["create"],
  "useFor": "both",
  "parts": [
    { "role": "diffusion", "slot": null, "file": "lyrica/.../z_image_turbo_bf16.safetensors", "added": false },
    { "role": "text_encoder", "slot": "qwen3", "file": "lyrica/.../qwen_3_4b.safetensors", "added": false },
    { "role": "vae", "slot": null, "file": null, "added": false,
      "missing": { "source": "huggingface", "repo": "Comfy-Org/z_image_turbo",
                   "path": "split_files/vae/ae.safetensors", "sha256": "<hex>", "size": 335304388 } }
  ],
  "loras": [{ "file": "lyrica/.../style.safetensors", "strength": 0.8 }],
  "defaults": { "steps": 8, "cfg": 1.0, "sampler": "res_multistep", "scheduler": "simple",
                "width": 1024, "height": 1024 },
  "base": null,
  "starter": "z-image-turbo"
}
```

- `state`: `proposed` (found by a scan or made from a starter; does
  nothing yet), `confirmed`, or `ignored` (a proposal set aside; a scan
  won't propose it again).
- `ready`: every part is present (an optional one may be missing, but not
  an optional LoRA the recipe names: its steps and CFG were set for it).
  Only a confirmed, ready recipe runs.
- `does`: what it can be used for: `create`, `edit`, `upscale`, or for a
  video recipe `video` (from a prompt), `animate` (from a first frame) and
  `motion` (an image's subject moved as a driving clip's person moves) and
  `edit_video` (a clip changed as the prompt says, keeping its motion).
  A video recipe whose template has a continuation (MiniMax H3) also
  lists `extend`: it adds to a clip, and chains clips past `maxSeconds`
  (a custom workflow with edits doesn't).
  An upscale recipe whose template has a clip workflow
  (`workflows/<template>-clip.json`, SeedVR2's) also lists `upscale_video`
  ("Making videos", `POST /host/v1/videos/upscale`).
- `video`: a video recipe's timing, from its template: `{ "fps": 24,
  "frameStep": 4, "frameOffset": 1, "sizeStep": 32, "maxSeconds": 8,
  "audio": false, "longestSeconds": 8 }`. `maxSeconds` is its longest
  clip, `longestSeconds` its longest video: 60 with a continuation, else
  `maxSeconds`. A recipe from a starter that sets `longestSeconds` (the H3
  w6a8 and w4a8 video starters, 5: chaining runs out of memory on a 24 GB
  card with 30 GB of RAM) is capped there, and doesn't list `extend`. Clips have `frameStep × k + frameOffset` frames, and
  width and height are multiples of `sizeStep`. A template may take an
  optional `interpolator` part (Wan 2.2 14B's do, with `"interpolate": 2`):
  a recipe is ready without one, or while it downloads, and once its file
  is here each gap between two frames gains a frame, so its `fps` here is
  doubled. Installing a starter again
  adds a part it gained since, such as the 14B starters' RIFE, but not a
  speed LoRA. A scan proposes a model with its template's speed LoRA
  (MiniMax H3's), missing until it is here, and the most likely starter's
  file named for it; an optional LoRA (H3's realism) is left out.
- `takesLoras`: the LoRA files on this host a request may add for one job
  ("LoRAs for one job"): those whose architecture fits the recipe's, other
  than the ones its template loads itself. Empty on a stable-diffusion.cpp
  host, for SeedVR2 and for a recipe that does nothing (`unsupported`).
- `editMegapixels` (optional): the effective limit for unmasked edits in
  whole megapixels. Present when the workflow uses Qwen-Image 2.1's
  adaptive edit sizing. The built-in limit is 4.
- `mask`: whether its template's edits take a mask (Lyrica's router skips
  one that doesn't for a masked edit).
- `references`: how many reference images its template's creates and edits
  take, 0 for none (Lyrica's router skips one that takes fewer than a call
  sends).
- `useFor`: `fast`, `quality` or `both` (default). An optional field in
  `recipes.json`; an older recipe without it reads as both. Copies keep the tag,
  and a starter may set it (Realism by Stable Yogi's two starters are
  `quality` and `fast`).
  Lyrica's router filters create tiers by this tag; the host keeps recipe defaults.
- `added`: a VAE or text encoder used instead of the checkpoint's own.
- `base`: the recipe this one was copied from, if any.
- `copiedFrom`: the recipe on another host this one was copied from
  ("Copying a model to another host"), if any.
- `starter`: the starter recipe it came from, if any.

Calls:

- `GET /host/v1/recipes?state=proposed`: all recipes, or those in one
  state, as `{ "recipes": [...] }`.
- `GET /host/v1/recipes/<id>`
- `GET /host/v1/starters`: the starter recipes shipped with the host, each
  with its parts' files and checksums and which are present, `token: true` on
  a part its hub gives only to an account (a gated repository, some Civitai
  files), and `missing`
  as text starters have it, on a host that could install what makes images.
  With Headless Koharu, or where that could be installed, it also lists `headless-koharu` (family Translation, does
  `translate`, a part per repository with its role, `detector`, `reader`,
  `clean-up`, `font detection`, `fonts`, `picture detector` (PP-OCRv5's
  text detector, ONNX) or `picture clean-up` (Big-LaMa)); installing it downloads its missing
  files at their pinned commits, always into the main models folder (its
  server reads only that one), and answers `{ downloads }` with no
  recipe (Headless Koharu, below). Another starter's install takes
  `{ folder? }` ("Models folders"). A starter
  with a `backend` (`comfyui` or `sdcpp`) is listed, and installs, only on
  hosts that make images that way (Krea 2 Turbo Q5 is `sdcpp`: the pinned
  ComfyUI-GGUF can't load a Krea 2 GGUF). An sd.cpp host also leaves out
  every starter whose template sd.cpp can't run (Qwen-Image-Edit,
  Qwen-Image 2.1, SeedVR2), backend or not. A starter's `useFor` (`fast` or
  `quality`) becomes its recipe's; without one the recipe is `both`. So
  does a starter's `longestSeconds`, the longest video its recipe makes
  (`video.longestSeconds`, below). Each starter has a `family`, the group
  Download image model lists it under ("Krea 2", "MiniMax H3"); one of a
  model's variants also has `variantOf` (the model's name) and `variant`
  (its label: "w4a8", "Fast", "Full size"), which fold into one row there.
  The listing adds `does`, its template's actions.
- `POST /host/v1/starters/<starter>/install`: downloads the missing parts
  (as `POST /host/v1/downloads`, with `X-Hub-Token` if needed) and creates
  the recipe as `confirmed`; it becomes `ready` when they finish. A refused
  download (no token, no space) creates no recipe. Answers
  `{ "recipe": <recipe>, "downloads": [<download>] }`. Installing it again
  answers with the same recipe, downloading only the parts neither here
  nor already downloading. A recipe a scan already made from the starter's main
  file, with the starter's other parts or none for them, becomes the
  starter's recipe instead of a second one: a proposal takes the starter's
  name, parts and defaults; a confirmed one keeps its settings and gets only
  the parts it lacks. (Krea 2 Turbo
  Uncensored shares Turbo's diffusion model but not its encoder, so it
  never takes over a Turbo recipe.) Parts from Civitai use the
  `X-Civitai-Token` header.
- `POST /host/v1/recipes/<id>/confirm`, `POST /host/v1/recipes/<id>/ignore`:
  for proposals. One already in that state answers as it is, so a retry is
  harmless; another state is `invalid`. Several at once:
  `POST /host/v1/recipes/confirm` or `/ignore` with
  `{ "ids": ["<id>", ...] }`, each handled on its own; answers
  `{ "recipes": [<recipe>], "failed": [{ "id": "<id>", "message": "..." }] }`.
- `POST /host/v1/recipes/<id>/download-parts`: downloads the missing parts
  it knows the source of.
- `POST /host/v1/recipes/<id>/copy` `{ "name": "Z-Image Turbo, watercolour" }`:
  saves a copy, in the same state as its source, with `base` set to `<id>`. Lyrica copies before
  adding a LoRA unless the user chose to change the recipe itself.
- `PATCH /host/v1/recipes/<id>` with one change:
  - `{ "op": "swap", "role": "text_encoder", "slot": "t5", "file": "<path>" }`:
    the file must have the same role, slot and architecture;
  - `{ "op": "addPart", "role": "vae", "file": "<path>" }` (or a
    `text_encoder` with its `slot`): used instead of a checkpoint's own;
  - `{ "op": "removePart", "role": "vae", "slot": null }`: only an added
    part;
  - `{ "op": "addLora", "file": "<path>", "strength": 0.8 }`,
    `{ "op": "setLora", "file": "<path>", "strength": 1.0 }`,
    `{ "op": "removeLora", "file": "<path>" }`: the LoRA's architecture
    must fit (as for `takesLoras`), and its strength is -4 to 4;
  - `{ "op": "defaults", "defaults": { "steps": 30 } }`: merged into the
    defaults; `null` takes one away (the job then takes the host's own
    value, and a template node kept only for it, such as Krea 2's enhancer
    or second pass, is left out). Each must be one a request could give (the ranges below;
    `shift` 0 to 20, `guidance` 0 to 30, `duration` 1 to 15, `sampler` and
    `scheduler` ComfyUI names, `negativePrompt` at most 4096 characters).
    Krea 2 recipes also take `enhance` (0 to 2: the Krea2T-Enhancer's
    strength, which patches the model for prompt adherence), `eta` (0 to 2:
    the first pass runs on RES4LYF's ClownsharKSampler, so `sampler` and
    `scheduler` can be RES4LYF's, such as `res_2s` and `bong_tangent`) and
    `refine` (0.01 to 1: a second pass over the first one's latent at this
    denoise, on ClownsharKSampler with `refineSteps` 8, `refineSampler`
    `res_2s`, `refineScheduler` `bong_tangent` and `refineEta` 0.9 unless
    the recipe says otherwise). Without them it is one KSampler pass.
    For recipes reporting `editMegapixels`, pass `{ "op": "defaults",
    "defaults": { "editMegapixels": 2 } }` to cap unmasked edits at 2 MP.
    This recipe-only setting accepts integers from 1 to 4 or `null` to
    remove the override. Copying the recipe keeps the override. Fixed
    sizes in H3 starters are separate and cannot be changed this way.
    Qwen-Image 2.1 recipes also take `apg` (0 to 2: ComfyUI's APG on the
    model path, at this eta, with `apgNormThreshold` 5 (0 to 50) and
    `apgMomentum` 0 (-1 to 1) unless the recipe says otherwise) and
    `fresca` (0 to 10: ComfyUI's FreSca after it, at this high-frequency
    scale, with `frescaLow` 1 (0 to 10) and `frescaCutoff` 20 (1 to 256)).
    Without them the model goes straight to the guider. Both act on the
    guidance, so they change nothing at `cfg` 1 (the 2.1 starters'):
    a recipe that sets them needs a higher `cfg`, such as 3;
  - `{ "op": "rename", "name": "..." }`;
  - `{ "op": "starterDefaults" }`: the recipe's defaults (and its
    `longestSeconds` cap) become its
    starter's as this host ships it now, for a recipe installed before
    the starter changed; its files and LoRAs stay, but a starter's LoRA
    part the recipe lacks (MiniMax H3 Turbo's speed LoRA, which its
    settings are for) joins it as missing, so the recipe isn't ready until
    `download-parts` fetches it. `400` for a recipe not
    made from a starter on this host (a copy has none);
  - `{ "op": "useFor", "useFor": "fast" }`: `fast`, `quality` or `both`,
    saved in `recipes.json`.

  Answers with the recipe.
- `DELETE /host/v1/recipes/<id>`: deletes the recipe and the parts it used
  that are in the download record and used by no other recipe.
  Answers `{ "deleted": ["<path>"], "kept": [{ "file": "<path>", "reason":
  "Used by Z-Image Turbo, watercolour." }] }`. Another reason: "Not
  downloaded by the host."

### Custom workflows

A host's manager adds templates of their own (DESIGN, "Custom
workflows"): each one is a template named `custom-<8 hex>`, kept in the data
folder, with one or more recipes. Lyrica passes these routes on through its
`manage` route, so on a shared host they are for administrators. A request
body may be up to 2 MB. Not on a host using stable-diffusion.cpp.

- `GET /host/v1/workflows` → `{ workflows: [WorkflowInfo], nodesChecked }`.
  `WorkflowInfo`: `name`, `label`, `from` (`import` or `copy`), `base` (the
  built-in a copy came from, or null), `made`, `revision`, `saved`, `by`
  (`app` or `lyrica`), `does`, `arch`, `loaders` (`"template"` when it
  loads its own files), `video`, `references`, `files` (the model files its
  own nodes load), `recipes` (`[{ id, name }]`), `nodesChecked` (ComfyUI has
  reported its nodes since the host started using this data folder),
  `layout` (where each node sits in the app's Graph view, `{ <node ID>: [x,
  y] }`, or null).
- `GET /host/v1/workflows/nodes` → `{ nodes }`: ComfyUI's node types as it
  last reported them, or null before it has run. Each has `inputs` (a link's
  type such as `MODEL`, a setting's kind such as `INT`, or a choice's
  options, at most 200), `output` (it is an output node), `outputs` and
  `outputNames` (its outputs' types and names), `category` and `defaults`
  (its settings' defaults). For the app's Graph view.
- `POST /host/v1/workflows/import` `{ workflow, name, does }` → `{ draft,
  problems, missingNodes }`, saving nothing. `workflow` is ComfyUI's Export
  (API) object (ComfyUI's UI file is refused, saying so); `does` is
  `create`, `edit`, `video` or `animate`. The draft has `label`, `does`,
  `arch`, `workflow`, `loaders`, `clipType`, `video` (a clip's `fps`,
  `frameStep`, `frameOffset`, `sizeStep`, `maxSeconds`, `audio`, guessed),
  `parts`, `loras`, `defaults`, `unmatched` (file names not on this host)
  and `dropped` (previews and saves left out). Import:
  - `SaveImage` (else `PreviewImage`) becomes `SaveImageWebsocket`; for a
    video, `SaveVideo` becomes `SaveVideoWebsocket`, and a frames save
    (`VHS_VideoCombine`, `SaveAnimatedWEBP`, …) a `CreateVideo` at `$fps`
    feeding it; other saves and previews are left out.
  - One checkpoint or diffusion model with one CLIP loader and a VAE (or a
    checkpoint alone) become the recipe's parts and `$model`, `$clip`,
    `$vae`, and model-only LoRAs chained straight off the model its LoRAs.
    Anything else stays in the workflow (`loaders: "template"`). File names
    are matched to this host's files by path, then by name. The saved
    workflow keeps only the blanks: on each job the host adds the loader
    nodes and one `LoraLoaderModelOnly` per LoRA (the recipe's, then the
    request's), chained between the model loader and every `$model`
    (`fill` in src/templates.ts), as for a built-in template.
  - Blanks: the text of the nodes behind the first `positive` and
    `negative` become `$prompt` and `$negativePrompt`; every `seed` and
    `noise_seed` `$seed`; the first `steps`, `cfg`, `sampler_name`,
    `scheduler`, `shift`, `guidance` theirs; the first empty latent's
    `width`, `height` and `batch_size` (`$count`) or `length` (`$frames`);
    a video's first `fps`; for `edit` and `animate` the first `LoadImage`
    `$image` and the next ones `$reference1…4`. The values replaced become
    the recipe's defaults; the prompt is dropped.
- `POST /host/v1/workflows` `{ name, does, arch, workflow, loaders,
  clipType, video, parts, loras, defaults, layout? }` (a draft, edited) → `{
  workflow: WorkflowInfo & { workflow, problems, missingNodes, nodes },
  recipe }`: saves revision 1 and a confirmed recipe on it. Every save is
  refused (`invalid`, naming each problem) unless: each `$name` is a blank
  its action fills (create: prompt, negativePrompt, width, height, count,
  seed, steps, cfg, sampler, scheduler, shift, guidance; edit adds image and
  reference1–4; video swaps count for frames and fps; animate adds image),
  or a loader link when the recipe has the part; the action's own blanks
  are there (`$prompt`, and `$image` or `$frames`); links name nodes in it;
  it has the action's websocket output and no other node that writes files
  or is an output (by name, and by ComfyUI's node list); a `Load…` node's
  file is a blank; and no value names a path outside the models folder. A
  job must send each reference that a node without an `_if` for it loads:
  all of an import's, and none of a copied built-in's. Each job checks
  the workflow again once ComfyUI has started and reported its nodes, and
  fails with `503 model_unavailable` if it hasn't reported them or the
  check finds a problem; the recipe then lists as `unsupported`.
- `POST /host/v1/workflows/copy` `{ recipe, name, workflow?, video?,
  layout? }` → as above: a copy of that recipe's template (create, edit,
  video or animate), with the edits given, and a copy of the recipe on it
  (the app's Save as new workflow). A copy may keep its built-in's own
  blanks and nodes. A copy of a template with a continuation (MiniMax H3)
  chains and extends clips only while its nodes are the built-in's: the
  continuation holds none of its edits, so an edited copy makes one clip of
  at most `maxSeconds` and doesn't list `extend`.
- A recipe's workflow, for the app's Edit workflow:
  - `GET /host/v1/recipes/<id>/workflow` → for a recipe on a custom
    workflow its `WorkflowInfo` in full (as `GET /host/v1/workflows/<name>`)
    with `builtIn: false`; for one on a built-in template the template as
    it ships: `builtIn: true`, `name` and `base` the template, `label` the
    recipe's name, `from: "template"`, `revision: 0`, `saved` and `made`
    null, `recipes` this one, `workflow`, `missingNodes`, `nodes` and
    `problems: []` as for a custom one.
  - `PUT /host/v1/recipes/<id>/workflow` `{ workflow?, video?, name?, by?,
    layout? }` → the same. `name` renames the recipe (as PATCH's `rename`;
    its ID stays, so its calls, LoRAs and copies on other hosts are
    untouched) and a custom workflow's label follows it; sent on its own,
    it changes nothing else: no revision, and a built-in stays a built-in.
    Otherwise, on a custom workflow, as `PUT /host/v1/workflows/<name>`. On
    a built-in template (confirmed; create, edit, video or animate), the
    recipe gets its own custom workflow first: a copy of the template named
    after the recipe, `from: "copy"` with the template as `base`, checked
    and saved as revision 1 with the edits, and the recipe moves onto it.
    The built-in stays as shipped, for the other recipes on it and for
    updates.
  - `DELETE /host/v1/recipes/<id>/workflow` → the built-in as GET gives it:
    a recipe on a custom workflow with a `base` goes back on that template,
    and its workflow and revisions are deleted when no other recipe is on
    it. `400 invalid` for an import (no template to go back to) or a recipe
    on its template already.
- `GET /host/v1/workflows/<name>` → `WorkflowInfo` with `workflow`,
  `problems`, `missingNodes` (node types ComfyUI didn't report, or null
  before it has run) and `nodes` (the inputs of the node types it uses: a
  choice's options, at most 200).
- `PUT /host/v1/workflows/<name>` `{ workflow?, video?, name?, by?, layout?
  }` → the same: a new revision, checked as above; the one it replaces is
  kept (50 at most). A `layout` keeps only the nodes the workflow has, each
  `[x, y]` in whole numbers; left out, the last one stays. `by: "lyrica"` marks a change Lyrica made when asked.
- `GET /host/v1/workflows/<name>/revisions` → `{ current, revisions: [{
  revision, saved, by, name }] }`, newest first; `GET …/revisions/<n>` → `{
  revision, workflow, video, name, layout }`; `POST …/revisions/<n>/restore`
  `{ by? }` → as PUT, that revision (and its layout) saved as a new one.
- A recipe that accepts a negative prompt reports `negativePrompt` with
  `value` (the effective text) and `source`. The source is `starter` if the
  saved value matches the associated starter, `recipe` for other saved
  values, or `workflow` when the recipe has no value. The fallback is
  empty. An absent field means the workflow offers no adjustable input.
  Save `defaults.negativePrompt` through the usual `defaults` operation.
  Sending `""` clears it, while `null` removes the recipe override.
- A recipe on a custom workflow lists `custom: true` and `workflowBase`
  (the built-in template it was made from, or null for an import; null on
  a built-in's own recipe). Every recipe lists `unbound`: those of its defaults `steps`,
  `cfg`, `guidance`, `sampler`, `scheduler`, `shift` and `negativePrompt` that no input of
  its workflow takes (the input was set to a fixed value, or a built-in has
  none, as SDXL has no shift), so no job uses
  them. One whose workflow needs node types ComfyUI
  lacks does nothing, its `unsupported` naming
  them. A workflow that loads its own files can't have parts changed or
  added (change them in the workflow); deleting its last recipe deletes it
  and its revisions.

### Copying a model to another host

A model is copied whole from one host to another: its recipe (parts, LoRAs
and strengths, defaults, create tiers), its custom workflow if it has one,
and its files. Hosts never call each other: lyricad reads the model from one
and gives it to the other, and carries the files only it can get.

- `GET /host/v1/recipes/<id>/export` → `{ recipe, workflow, files }`:
  `recipe` its `id`, `name`, `template` (for a custom workflow built on a
  template, that template), `useFor`, `parts` (with `missing` for a part
  it lacks), `loras`, `defaults`, `starter` and, when it has one,
  `longestSeconds`; `workflow` null for a
  built-in template, else the custom workflow's `label`, `from`, `base`,
  `does`, `arch`, `loaders`, `clipType`, `video`, `workflow` and `layout`;
  `files` each file the model uses (parts, LoRAs, and the files its custom
  workflow's own nodes load) as `{ file, size, sha256, origin }`: `size`
  null when the host lacks it, `sha256` from the download record (null
  otherwise), `origin` `{ source, repo, path }` when it was downloaded
  from Hugging Face, ModelScope or Civitai.
- `POST /host/v1/recipes/import` with that body (up to 2 MB), `folder`
  for the files it downloads ("Models folders"), and
  `check: true` to only plan → `{ placed, problems, missingNodes, existing }`.
  Its defaults are checked against the template it runs on here (its
  `maxSide` included); a default a starter gave for a blank of that
  template no request sets, such as P-H3-Image's `sigmas` and
  `editMegapixels`, is kept, and an older Qwen-Image 2.1 recipe's
  `resolution`, which no template takes now, is dropped;
  without it, the model is made as `confirmed` and the answer is `{
  recipe, placed, downloads, copies, missingNodes }`. Each of `placed` is
  `{ file, to, how, size, origin, sha256, reason? }`, `how` one of:
  - `here`: this host has it, at the same path (with the same checksum
    when both recorded it), as a recorded file with its checksum, or as a
    part with its name and size and no other recorded checksum; `to` is
    that path.
  - `download`: from its hub again, to `lyrica/<source>/<repo>/<path>`,
    with the headers of `POST /host/v1/downloads`; started by the import.
    A file its hub won't give (gone, changed, gated without a token) is
    copied instead.
  - `copy`: a GGUF or safetensors file the source has, to
    `lyrica/upload/<name>` (prefixed with 8 hex of its path when the name
    is taken by a file here, or by another one on its way or that another
    model waits for; one on its way with the same name and size is the same
    file), listed in `copies` as `{ file, name, size, to }` for lyricad
    to carry ("Uploads").
  - `unavailable`: neither, with the `reason`; the recipe still names the
    file, so it is ready once someone puts it there.

  The model's parts, LoRAs and its workflow's own file names follow `to`.
  It is ready once every file is here. A built-in template the host lacks is
  `invalid` ("update it first"); a custom workflow is checked as any save
  (`problems`, which refuse it) and its `missingNodes` listed, and a host
  using stable-diffusion.cpp takes none. The new recipe has `copiedFrom`, the
  source's id: importing the same model again answers that recipe and
  fetches only what is still missing, in the places the first copy chose.
- `GET /host/v1/parts/content?file=<part>&offset=<bytes>&length=<bytes>`:
  up to 32 MiB of an image part's file from `offset`, as
  `application/octet-stream`, with the file's size in `X-File-Size`. Only
  files the parts scan found (`not_found` otherwise).

### Sending files

The image and video jobs below take their images and clips, and give their
results, either way:

- **As a form** (what Lyrica sends): `multipart/form-data` whose `json`
  part holds the fields shown below without the files, and each file is a
  part of its own named by its field (`image`, `mask`, `drive`, `extend`,
  `source`, `video`; `references` once per image, in order), as bytes. The
  answer is a form too: its `json` part is the answer shown below without
  the files, and they follow as parts: `images`, one per entry of
  `images` in that order, or `video` and `poster`. A part with any other
  name, a file given twice, or a field that is also a file is `invalid`.
  Nothing passes through a string, so a clip is bounded only by the limits
  below, and the wire carries a third less than base64.
- **As JSON**, each file base64 in its field, as shown below, answered as
  JSON: for calling a host by hand. Lyrica always sends a form.

### Making images

Used by Lyrica Local (`create`, `edit` and `upscale`).

All three answer `{ "images": [{ "png": "<base64>", "width": 1024,
"height": 1024, "seed": 1234 }], "loras": [{ "file": "<path>", "strength":
0.7 }], "seconds": 6.2, "sampling": { "seconds": 4.8, "steps": 8 } }`.
`loras`, only when the job applied any, is the LoRAs it chained onto the
model, the recipe's own and then the request's, at the strengths used.
`unused`, only when there are any, names the settings the request set
(`steps`, `cfg`, `sampler`, `scheduler`, `shift`, `guidance`, `negativePrompt`) that its
workflow takes no input for, or stable-diffusion.cpp doesn't use for it
(a `shift` or `guidance` on SDXL), or that the recipe's own `sigmas`
replace (Qwen-Image 2.1 Turbo's `steps` and `scheduler`): the job ran
without them.
`seconds` is the whole request, queue and loading
included. `sampling` is how long the workflow's samplers ran, from each
sampler's `executing` event to its last `progress`, summed over the samplers
that lead to the output, and their steps in all; it leaves out waiting, model
loading, encoding and decoding, so it is the figure to compare models by. It
is absent when nothing sampled (stable-diffusion.cpp, an upscaler's plain pass,
a workflow without a sampler). Input images are base64
PNG, JPEG or WebP, at most 64 MB each and, by their header, at most 8192
pixels a side and 36 megapixels. Any field not listed is `invalid`.
A recipe that isn't confirmed and ready is `not_found`; one that doesn't do
the action is `invalid`.

- `POST /host/v1/images/create`

  ```json
  { "recipe": "<id>", "prompt": "...", "negativePrompt": "...",
    "width": 1024, "height": 1024, "count": 1,
    "steps": 8, "cfg": 1.0, "seed": 1234,
    "sampler": "euler", "scheduler": "simple", "shift": 3, "guidance": 3.5,
    "references": ["<base64>"] }
  ```

  Only `recipe` and `prompt` are required; the rest fall back to the
  recipe's defaults. Set `negativePrompt` to an empty string to clear it
  for this job or to text to replace it. `count` is 1 to 16, or only 1 for a template or
  custom workflow without `$count`, which makes one image at a time
  (P-H3-Image's and MiniMax-H3-Image's). `width` and `height` are multiples
  of 16 from 256 to 2048, or to the template's `maxSide` (P-H3-Image's is
  4096, for its native 8 megapixels; MiniMax-H3-Image's 6272, for 16
  megapixels at 21:9); a recipe's `width` and `height` defaults take the
  same limit. A template's `maxMegapixels` also caps their product
  (MiniMax-H3-Image's 20, the top of its card's working range). Instead of a size, `aspectRatio`
  (`width:height`, 1:8 to 8:1) keeps the recipe's area in that shape: past
  the limit (or under 256) both sides scale by one factor, so the shape
  holds, then go on a 16-pixel grid. `steps` is 1 to 150, `cfg` 0 to 30, `seed` 0 to
  2^48 (random when left out; every image of one request shares it). An
  edit starts from the noise of the seed with its image, so an image can be
  edited with the seed that made it; the same seed and image repeat an edit.
  `sampler` and `scheduler` are ComfyUI names (lower case, digits and `_`),
  `shift` 0 to 20 and `guidance` 0 to 30, checked as a recipe's defaults
  are; each replaces the recipe's for this job only, and a template or
  workflow without that setting ignores it and names it in `unused`. A
  setting neither the request nor the recipe gives takes the template's
  default (`shift` 1.15 for Krea 2, 5 for MOSS-Image), else the host's (`shift` 3). A host from
  before these four refuses them as unknown fields.
  `references` only for a template that takes them (otherwise `invalid`).
  FLUX.3 klein scales each to about one megapixel.
- `POST /host/v1/images/edit`: as create without `width` and `height`, plus
  `"image": "<base64>"` and an optional `"mask": "<base64>"` (its white
  part is changed). Qwen-Image 2.1 gives the image's own size on a
  32-pixel grid, but at least one megapixel and at most the recipe's
  `editMegapixels` (4 by default), with each reference scaled to one
  megapixel. The result is about the recipe's
  `editMegapixels` (4 by default) in the image's own shape on a 32-pixel
  grid for P-H3-Image and MiniMax-H3-Image, so a small image comes back
  larger. Up to three `references` for Qwen-Image 2.1, P-H3-Image,
  MiniMax-H3-Image and FLUX.3 klein. Qwen-Image 2.1 scales a mask of another size to
  the image, grows it by 24 of the image's pixels, cuts out the
  part of the image around it (twice the mask's width and height, at least
  1024 pixels a side where the image has them) and runs LanPaint's sampler
  on that part at its own size, from one megapixel up to the recipe's
  `maskMegapixels` (1.5 by default). It then puts only the masked part back
  into the original, blended over 31 pixels at its edge. With a
  mask, `"replace": true` says the masked part becomes something new: its
  text encoder then gets only the prompt and references, not the image,
  so the old object's outline doesn't come back as a panel. Without it the
  encoder sees the image, which keeps the rest of a thing being recoloured
  or reshaped. Other templates ignore it; `replace` without a mask is
  `invalid`.
- `POST /host/v1/images/upscale`

  ```json
  { "recipe": "<id>", "image": "<base64>", "scale": 2, "maxSize": 4096,
    "colorMatch": "lab", "seed": 1234 }
  ```

  `scale` (1 to 4) multiplies the shorter side; `maxSize` (256 to 8192)
  caps the longer one; `colorMatch` is
  `lab`, `wavelet`, `wavelet_adaptive`, `hsv`, `adain` or `none`; `seed`
  is 0 to 2^32 - 1, SeedVR2's range. Defaults come from the recipe.

For upscale, the shorter side's target (`scale` times the shorter side) is
capped at 4096.

#### LoRAs for one job

Create, edit and `POST /host/v1/videos/create` also take
`"loras": [{ "file": "<path>", "strength": 0.7 }]`: at most 8 files, each
one the recipe lists in `takesLoras` or one of its own LoRAs, at a
strength from -4 to 4. They apply to this job only; the recipe doesn't
change. A recipe's own LoRA named again takes the request's strength
instead; the rest go on after the recipe's own, in the order given. A
file it doesn't take, a file named twice or a bad strength is `invalid`,
as is any LoRA on a stable-diffusion.cpp host.

A client that closes its connection cancels its job, queued or running. A
job that fails, times out (30 minutes) or is cancelled is interrupted in
ComfyUI and removed from its queue.

Prompts and images exist only in memory for the job: ComfyUI's folders are
`tmpfs`, metadata saving is off, uploaded images are overwritten with a
blank one, its history is cleared after each job, and a crash leaves no
core dump (README.md, "What a request leaves behind"). ComfyUI itself has no
authentication: anything on the `models` network could call it, which is
why only the model servers are there and none of them has a route out.

A host may have several image GPUs, each with its own ComfyUI running one
job at a time (README.md, "Image models"): a job goes to the one with the
fewest jobs, and each clip of a chained video runs on the same one.

On a host whose (first) image GPU is a CMP 100-210, stable-diffusion.cpp makes the
images instead (README.md, "Image models"): create only, for Z-Image,
Krea 2 and SDXL recipes without LoRAs, and a job names none. The recipe list says so:
`does` holds only `create`, or is empty with an `unsupported` reason for a
recipe it can't run. A job for one is `invalid`, saying why. `sampler` and `scheduler` take the nearest sd.cpp names, or its
defaults. Each image of a batch is made from the next seed, and says so. A
cancelled job is cancelled in sd-server.

A recipe's memory is measured after its first job, not at its load, which
only starts ComfyUI; a saved figure under the recipe's weights (ComfyUI's
start, as hosts before this one saved it) is measured again at the next job,
and until then the recipe counts at least its weights.
A recipe too big for every image GPU even with it empty (by that measure,
or before it by its parts) is listed with `does` empty and an
`unsupported` reason, so Lyrica never offers it, and a job for it is
`too_big`. So is a recipe whose template this host doesn't have (one a
newer host made, read after a rollback).

### Making videos

- `POST /host/v1/videos/create`

  ```json
  { "recipe": "<id>", "prompt": "...", "negativePrompt": "...",
    "image": "<base64>", "drive": "<base64 MP4>", "extend": "<base64 MP4>", "source": "<base64 MP4>", "width": 1280, "height": 704,
    "aspectRatio": "16:9", "duration": 5,
    "steps": 20, "cfg": 5.0, "seed": 1234,
    "sampler": "uni_pc", "scheduler": "simple", "shift": 8, "guidance": 3.5,
    "loras": [{ "file": "<path>", "strength": 0.7 }] }
  ```

  One clip from a video recipe. Only `recipe` and `prompt` are required.
  With `image` (its first frame) the recipe must `animate`, without it
  `video`. With `drive` too, an MP4 or QuickTime clip of at most 1 GiB as a form (64 MB as JSON), the
  recipe must do `motion`: the image's subject moves as the person in the
  driving clip does, frame for frame, and the prompt says the scene. The
  clip's moves are taken at the recipe's frame rate (a 30 fps clip keeps
  its speed at 16 fps), from its start, for at most the clip's own length;
  the size, unless asked for, is the image's shape. SAM 3.1 finds the
  person in both (`driveObject` and `referenceObject` in the recipe's
  defaults, `person`). `width` and `height` are 256 to 2048, snapped to the recipe's
  `sizeStep`; left out, they are the recipe's area in the shape of
  `aspectRatio` (`width:height`, 1:4 to 4:1, never with a size), or when
  animating the image's, or else the recipe's own size; past 2048 (or
  under 256) both sides scale by one factor, so the shape holds. `duration` is seconds, 1 to the
  recipe's `longestSeconds` (default 5), made into the model's nearest frame
  count at or above it. Past the recipe's longest clip, a template with a
  continuation chains clips: near-equal clips of at most its
  continuation's `clipSeconds` (15 for H3, its longest clip: a request
  that fits one clip is never split, since a join is where a cut shows), the first made as usual and each next one from
  the clip so far, whose last `overlap` frames (22 for H3) and their sound
  anchor the new clip's frame 0, and its first is the image the prompt is
  read with (so an animated still's prompt reads against the clip so far,
  not the still), and its prompt starts with the continuation's
  `promptPrefix` (that the shot goes on with no cut), since the prompt alone
  describes the video from its start. Animating an image, each later clip
  takes the clip so far's last frame and then the image as reference
  pictures (the continuation's `reference`, H3's
  `MiniMaxH3ReferenceToVideo` in place of its conditioning), named in that
  order in its prompt, so the shot keeps its framing and a face the clip so
  far lost comes back as the image shows it (the image alone pulls the shot
  back to its own framing). The new clip's first `overlap` frames are
  dropped and the rest appended. The chain comes out at most one frame
  step longer than asked, as one clip does. Each clip takes the next seed, they hold
  the GPU as one job with one progress, weighted by frames, and one MP4
  comes back. With `extend`, an MP4 of at most 256 MB at the recipe's frame
  rate and a size it makes (and no `image`, `drive` or size), the recipe
  must list `extend`: `duration` (1 to 60) is the seconds to add, made by
  continuations only, and the answer is the whole clip. With `tail: true`
  too, `extend` is only a clip's end (lyricad sends its last seconds from a
  keyframe), and the answer is only the new seconds, for the caller to join
  on: the first continuation's join (`keep` 0) gives its new frames alone.
  A clip of any length extends that way. When the answer, at the clip's
  bytes per frame, would pass what an answer carries (1 GiB as a form; as
  JSON 360 MB, since its base64 must fit one Node string of 536,870,888
  characters), it is `invalid` before anything runs, with the seconds that
  still fit. One that still comes out past it is a 500 `too_large`. With `source`, an
  MP4 of at most 1 GiB as a form, 64 MB as JSON (and no `image`, `drive`, `extend`, size or
  `aspectRatio`), the recipe must do `edit_video`: the clip is changed as
  the prompt says and keeps its motion, timing and camera. MiniMax H3's
  VFX Edit takes the prompt after its `vfx_edit: ` trigger, which the
  template adds, and the clip's frames at 24 fps and its sound as a guide
  from frame 0. The new clip has the source's shape at the recipe's area,
  and is as long as the source (or its first `duration` seconds), at most
  the recipe's longest clip, in the most of the model's frame counts the
  source holds; a source shorter than one frame step plus the offset
  (0.9 s for H3) is `invalid`. ComfyUI joins the
  clips (our `clip_chain.py`), re-encoding one segment at a time.
  `steps`, `cfg`, `seed`, `sampler`, `scheduler`, `shift`, `guidance` and `loras` as for images (each clip of a chain takes the same LoRAs); a
  template whose model takes no CFG (MiniMax H3, LTX-2.5 distilled)
  ignores `cfg`. Answers:

  ```json
  { "video": { "mp4": "<base64>", "width": 1280, "height": 704,
               "frames": 121, "fps": 24, "duration": 5.04, "audio": false, "seed": 1234 },
    "poster": "<base64 PNG of the first frame>",
    "loras": [{ "file": "<path>", "strength": 0.7 }], "seconds": 312.4,
    "sampling": { "seconds": 240.5, "steps": 20 } }
  ```

  `loras` and `unused` are as for images. `sampling` is as for images, summed over a
  chain's clips; `POST /host/v1/videos/upscale` answers it too.

  The clip is H.264 MP4, with AAC sound when `audio` is true (LTX-2.5,
  MiniMax H3). ComfyUI encodes it in memory (our `SaveVideoWebsocket`
  node) and sends it, and the poster, over its websocket (a clip over
  64 MiB in pieces), so nothing is
  written to disk. A first frame, a driving clip, a clip to edit and the clip so far go to ComfyUI's input
  folder, which is in memory, and are written over once each clip is done. Each clip of a video may run for two hours before it times out;
  it holds its ComfyUI's GPU while it runs, like an image job. Errors are as
  for images; on a stable-diffusion.cpp host every video job is
  `invalid`.
- `POST /host/v1/videos/upscale`

  ```json
  { "recipe": "<id>", "video": "<base64 MP4>", "scale": 2, "maxSize": 4096,
    "colorMatch": "lab", "seed": 1234 }
  ```

  A whole clip, an MP4 of at most 1 GiB as a form (64 MB as JSON), through a recipe that lists
  `upscale_video`. `scale`, `maxSize`, `colorMatch` and `seed` are as for
  an image upscale. The clip's frames go through SeedVR2 in batches of the
  recipe's `batchSize` (default 33, 4n + 1 frames), blended over
  `temporalOverlap` frames (default 3), with tiled VAE encoding and
  decoding and the DiT moved to system memory between stages; the clip's
  frame rate and sound are kept. ComfyUI holds every upscaled frame in
  system memory, so a clip whose upscaled frames times their pixels pass
  1.5 billion (15 s at 24 fps from 720p to 1440p) is `invalid`, saying how
  many frames that size allows. The answer is as for `videos/create`, its
  `audio` read from the new clip, and past what an answer carries is a 500
  `too_large` as there. It may run for two hours.

### Headless Koharu

Used by Lyrica Local.

On an NVIDIA host with Headless Koharu's model (`koharu`, kind
`translate`; host/README.md), at `chat` priority unless the request says otherwise. Both refuse with
`model_unavailable` while it can't load, and pass the server's own fixed
error words; neither logs a picture's text.

`POST /host/v1/koharu/read` `{ "image": "<base64>", "as": "comic" | "picture", "recognizer"?: "hayai-ocr" | "manga-ocr-ar" }`
finds the lines of text in a picture. `as` is required: the caller says
what the picture is, and nothing guesses. `comic` finds them with
Koharu's layout model and reads them with its OCR (`recognizer`, comics
only):

```json
{ "scan": "<uuid>", "width": 1200, "height": 1800,
  "lines": [{ "line": 1, "box": [812, 40, 96, 410], "vertical": true, "kind": "text", "text": "…", "language": "ja" }] }
```

`picture` (a sign, a document, a photo) finds them with PaddleOCR's
PP-OCRv5 server detector on the CPU and doesn't read them: each line
comes with `crop`, its box cut from the picture as a base64 PNG, and no
`text` or `language`, for the caller's vision model to read.

With the model's `styles` setting on (`PUT /host/v1/models/settings`
`{ "model": "koharu", "settings": { "placement": …, "styles": true } }`;
off by default, as in Koharu's app, and Headless Koharu's only setting
besides its placement), the read also has the font model read each
line's lettering style, which the letter sets its translation in; off,
every line is lettered in its script's dialogue face (CCWildWords for
English).

A photo stored on its side, with an Exif tag that says how to turn it, is
turned upright first: `width`, `height`, the boxes, the crops and the
lettered picture are all of the upright one. A picture with transparency is
laid on white first, or on black when what it shows is light, so its text
stands out; the lettered picture has that ground too. Lines are numbered from 1 in
reading order; `box` is x, y, width and height in pixels; `kind` is `text` or `sfx`. The server keeps the scan
(the picture and what it found) in memory for 15 minutes, at most 8 at
once, the oldest let go first.

`POST /host/v1/koharu/letter` `{ "scan": "<uuid>", "lines": [{ "line": 1, "to": "…", "size"?: 14, "fit"?: "shrink" | "none" }], "language"?: "en" }`
(1 to 500 lines, each `to` 1 to 2,000 characters) answers the lettered
picture as a PNG: each named line cleaned (LaMa manga for a comic,
Big-LaMa for a picture) and lettered level, the others untouched, so
lettering one line again changes nothing else. A scan keeps what each
call lettered: a later call on it letters its own lines over the
earlier ones, so one line is fixed without sending the rest again; read
again to start from the bare picture. `language` is the BCP 47 tag of the
translations (`en` when left out) and picks the typefaces: the font
catalog has them for Latin, Cyrillic, Greek, Chinese (`zh`, `zh-Hant`)
and Japanese, and none for Korean. `size` (4 to 400 pixels)
and `fit` (`shrink` keeps the text inside its balloon or box, `none` lets
it run past) set a line over Koharu's placement, which sets a text its
room holds at under 90% of the page's size to `none`; a `size` given to a
comic line placement left growing to fill its room also stops it growing.
A picture's line is lettered in its own detected box, grown by a quarter
of its size each side but not into any other line's box (lettered or
kept), at the size asked or its source's. One that runs past that box
first grows into the free ground around it (as far as its size each
side, stopping at a panel's edge, an icon or anything else not its
ground, and still clear of other lines), wrapping there; then it shrinks to
fit unless `fit` is `none` (past half its size too, down to 4 pixels,
so it overflows only where even that won't fit), so no other line changes it, in Helvetica
Neue (medium, bold where its source is heavy; Chinese and Japanese in the
catalog's own gothic) in its source's ink with
no outline. The
`Koharu-Lettered` header says how each named line came out, in order,
numbers and fixed words only:
`[{ "line": 1, "size": 14, "fit": "shrink", "overflows": false, "small": false }]`
(`size` the pixels it drew at, `overflows` whether it runs past its
room, `small` whether it drew under half the size it was set at). For
500 lines it is about 45 KB, so a client must take headers of 64 KB. A
line whose translation is its source's own text keeps its lettering in the
picture as it is, and reports `size` 0. A line
whose translation has characters its font has no glyph for (Chinese left
in a line lettered in Helvetica) is refused as `invalid`, naming the
line and how many characters, never them, and nothing is lettered: the
scan goes back to where it stood before the call (or, once its history
no longer reaches that far, is let go, and the refusal says to read
again), and no other font stands in. Every such line is named in the one refusal, so
one retry with them rewritten (a name romanised) letters the call. A call
that fails in another way, or whose client goes away before the answer,
puts the scan back too. A scan the server no longer holds is `not_found`: read again.

A server that restarted (a crash, or Docker restarting its container) has
lost its device and its scans: the call it answers is `model_unavailable`
("The Headless Koharu server restarted and lost its scans; try again."),
and the host forgets the model's placement, so the next call loads it
again.

`DELETE /host/v1/starters/headless-koharu` deletes its files the host
downloaded, answering `{ deleted, kept }` (a file kept says why).

### Job progress

Used by Lyrica Local.

A client may tag an image or video job, or a `/v1` request, with
`X-Lyrica-Job: <token>` (16 to 64 letters, digits, `-` or `_`, random and
unused; anything else is `invalid`). While the job runs, `GET
/host/v1/jobs/<token>` answers

```json
{ "state": "running", "progress": 0.42 }
```

`state` is `queued` while it waits for the GPU and `running` once it has
it. `progress` (0 to 1, never going back) comes from ComfyUI's step counts
for the workflow's samplers that lead to its output, as 95% of the job
(decoding and encoding follow). A sampler is one of ComfyUI's own, or a
custom node named a sampler that takes a latent (RES4LYF's
`ClownsharKSampler_Beta`); each counts by its `steps` input (one without it
as the average of those with one), and one ComfyUI had cached counts as
done. Once every sampler is done, a later node that reports steps (a tiled
decode, a model upscale) fills the rest up to 99%. `progress` is `null`
before the first step and for stable-diffusion.cpp, which reports none.

Once sampling has begun, a running image or video job says what runs when it
isn't a sampler: `"stage": "decoding"` (a node whose type names a decode),
`"upscaling"` (an upscale or SeedVR2 node) or `"encoding"` (a video node),
so a client can say why the percent stands still. A sampler that starts
again takes `stage` away. Once the job ends, or for a token never seen, the
answer is `not_found`. Only the state, fraction and stage are kept, in
memory, while the job runs.

A queued request, `/v1` or an image or video job, also says what it waits
for: `"busyWith": "a chat model"` (other work on its GPUs, in the words of
the `busy` error) or `"loading": true` (its model is loading). A `/v1`
request is `running` once its model server has the request; its `progress`
stays `null`.
