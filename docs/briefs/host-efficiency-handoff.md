# Model Host Efficiency & Privacy-Preserving Optimization Dossier

**Status:** Handoff for implementation (split into PR-sized batches below). Delete this brief once merged and any changed behaviour is recorded in `host/README.md` (per `AGENTS.md`).

**Principles served:**
- **Principle 1 (Experience before infrastructure):** Cuts request TTFT, eliminates event-loop stalls during streaming, fixes VRAM/RAM mis-sizing on vision/LoRA and Maya models, speeds up model loads/unloads and multi-100 GB downloads, and cuts peak RAM on media/speech jobs.
- **Principle 2 (One operator, one server, simple boundaries):** Tightens structural no-data-retained boundaries (signed-URL cleanup on cancel, Koharu in-memory image expiry, ComfyUI `user/` cleanup, container read-only/tmpfs bounds, and shorter in-memory prompt/media buffer lifetimes).

**API & Lyrica Local impact:** None of the batches below change `host/API.md` routes, response schemas, or `web/src/shared.json`. `local/` (Lyrica Local) needs no changes; state this explicitly in each PR body.

---

## Non-Negotiable Privacy & No-Data-Retained Guardrails

Every change in this dossier **must** preserve these invariants. Any PR that weakens them will be rejected in review:

1. **No prompt, reply, image, video, audio, or token-ID persistence to disk.** Never add disk-backed prompt caches, KV-cache snapshots, checkpoints, or temp files on host/volume storage. Keep `MAYA_DS4_SLOT_KEEP=0`, `MAYA_NC_SLOT_KEEP=0`, `MAYA_SAVINGS_PATH=off`, and `withoutResume()`.
2. **No request content in logs or error messages.** Keep `logging: { driver: none }` on all model servers, `ulimits: { core: 0 }` on all containers, and primitive metadata-only logging in `host/src/log.ts`. Keep ComfyUI/sd.cpp exception stripping.
3. **Preserve `forget` and cross-tenant isolation semantics.** Keep `LlamaCpp.eraseSlots()`, Koharu `/drop`, ComfyUI upload blanking + `/history` clearing, and `Scrubber` stripping of `timings`, `kv_transfer_params`, and cached-token usage when `!shareCache`.
4. **Preserve network isolation.** `host-api` and `models` keep no egress; `fetch` answers only `host-api` (any DNS optimization in `isCaller` must not introduce a stale-IP window after a `host-api` container restart). `host-api` no longer refuses calls by `fetch`'s address: every request needs a paired client, the password or an API key anyway.
5. **No signed-URL query strings or hub tokens on disk or leaked in memory.**

---

## Batch 1: Privacy, Data-Retention & Container Hardening

Small, surgical fixes for concrete retention/hardening gaps found during the audit. Ship this first as its own PR.

### 1.1 Signed-URL credential leak on `Downloader.cancel()`
- **Where:** `host/src/fetch/downloads.ts:135, 400, 465-481, 759`
- **Problem:** `this.links` stores full signed URLs (including query-string credentials) in memory. `one()` deletes `this.links.delete(d.id)` in `finally` (line 759), but `cancel()` (lines 472–473) deletes `this.tokens` and `this.hashes` while forgetting `this.links.delete(id)`. Cancelling a queued URL download before it starts leaves its signed URL in memory indefinitely and still exposed via `shown(d)` (line 288).
- **Fix:** Add `this.links.delete(id)` in `cancel()` (both the unfinished branch and, defensively, the clear branch).
- **Test:** In `host/test/fetch.test.ts`, queue a signed URL download behind an active one, cancel it before it starts, and verify the query string is no longer returned or retained.

### 1.2 Headless Koharu: enforce `SCAN_LIFE` on read/idle + return `503` on `/health` when exiting
- **Where:** `host/koharu/server/src/main.rs:43, 88, 220, 308-311, 405, 425-435, 965, 992-1002`
- **Problem:**
  1. `App.scans` holds up to 8 full uploaded images (`Op::AddFile { bytes: bytes.to_vec() }`, line 965) plus in-memory SQLite sessions. `SCAN_LIFE` (15 min) is only pruned inside `keep()` (line 994) when a *new* `/read` arrives; `letter()` (lines 308–311) never checks expiry, and there is no background reaper. Idle images stay in RAM indefinitely if `/drop` isn't called.
  2. `GET /health` (line 220) unconditionally returns `200 "ok"` even after `exit_soon()` begins (lines 425–435), allowing `host-api` to race a `/load` or `/read` into a dying process (contrast `speech/server.py:225-232` and `speech-qwen/server.py:315-322`, which return `503`).
- **Fix:**
  1. Check `scan.used.elapsed() < SCAN_LIFE` in `letter()` (evict & return 404/gone if expired) and spawn a lightweight `tokio::time::interval` reaper (e.g., every 60 s) that drops expired entries from `App.scans`.
  2. Track an `AtomicBool` (`exiting`) set in `exit_soon()` and return `503` from `/health` once set.

### 1.3 `comfyui/gate.py`: clear `user/` directory on start/stop
- **Where:** `host/comfyui/gate.py:57, 81-83`
- **Problem:** `self.folders` holds `("input", "output", "temp", "user")`, but `Instance.empty()` only clears `self.folders[:3]`, leaving anything ComfyUI writes to `--user-directory` in tmpfs across start/stop cycles.
- **Fix:** Clear all four folders (`for d in self.folders:`) in `empty()`, verifying ComfyUI starts cleanly with an empty `user/` dir.

### 1.4 Container filesystem hardening & `tmpfs` size caps
- **Where:** `host/compose.yaml:133`, `host/compose.nvidia.yaml:25-60, 83, 100, 116, 133`, `host/compose.amd.yaml:14-47, 69`, `host/compose.vulkan.yaml:16-30`, `host/compose.maya.yaml:16-62`, `host/compose.sdcpp.yaml:44`, `host/compose.whisper.yaml:40`
- **Problem:**
  1. `llamacpp`, `vllm`, and `maya` omit `read_only: true`, `cap_drop: [ALL]`, and `security_opt: ["no-new-privileges:true"]` (unlike `comfyui`, `speech`, `speech-qwen`, `koharu`, `sdcpp`, `whispercpp`). Any stray write outside `/tmp` hits Docker's disk overlayfs.
  2. No `tmpfs` mount specifies a `size=` cap (Docker defaults to 50% of host RAM), allowing a runaway temp/upload/JIT cache write to OOM model weights or KV caches.
- **Fix:**
  1. Add `read_only: true`, `cap_drop: [ALL]`, and `security_opt: ["no-new-privileges:true"]` to `llamacpp`, `vllm`, and `maya` where compatible (keep existing writable tmpfs/volumes such as `/tmp`, `vllm-cache:/root/.cache`, `maya-packs`, `vllm-status`, `maya-status`; verify no startup path writes to the rootfs).
  2. Add sensible `size=` caps to every `tmpfs` mount (e.g., generous for `comfyui` `/tmp` due to `--max-upload-size 1024`, tighter for `llamacpp`, `vllm` `/tmp`, `whispercpp`, `sdcpp`, `speech`, `koharu`, `host-api`). Document any changed container constraints in `host/README.md`.

---

## Batch 2: High-Impact `host-api` Latency, VRAM Planning & Memory Lifetimes

Targets the hot request path, GPU telemetry, VRAM/RAM planning bugs, backpressure, and in-memory prompt/media buffer lifetimes.

### 2.1 Coalesce `nvidia-smi` reads + fast-path `Scheduler.pump()` + async `amdMonitor`
- **Where:** `host/src/gpus.ts:42-54, 98-166`, `host/src/scheduler.ts:609-646, 693-712, 934, 1013, 1345-1346`, `host/src/server.ts:269, 289`
- **Problem:**
  - `nvidiaMonitor.read()` wraps `promisify(execFile)` per call and forks `nvidia-smi` with no in-flight coalescing or short TTL cache.
  - `Scheduler.pump()` calls `await this.readGpus()` at line 703 *before* checking if `this.queue` is empty or if queued jobs target already-`ready` models. Every hot chat/embedding/rerank request and every completion (`finally` → `kick()`) spawns `nvidia-smi` (~20–100 ms TTFT hit).
  - `Scheduler.runRequest()` calls `monitor.read()` right after `load()` already read it, and awaits `warm()` before returning the response.
  - `POST /host/v1/text-starters/:id/download` (`server.ts:269, 289`) calls `this.textStarters()` → `this.status()` twice when `!downloads.length`.
  - `amdMonitor.read()` blocks the event loop with sync `readdirSync`/`readFileSync`/`realpathSync` (including `realpathSync` inside `.sort()`) and re-reads static KFD topology and total VRAM/GTT every poll.
- **Fix:**
  1. Hoist `execFileAsync = promisify(execFile)` once in `gpus.ts`. Add in-flight promise coalescing to `nvidiaMonitor.read()` and a short TTL cache (e.g., 500 ms) with an explicit `fresh?: boolean` bypass for post-unload / post-load verification.
  2. In `Scheduler.pump()`, dispatch already-`ready` jobs first and return immediately if `this.queue.length === 0 && this.releasing.size === 0` before calling `readGpus()`.
  3. In `Scheduler.runRequest()`, reuse the reading `load()` just took when fresh, and run `warm()` post-response (fire-and-forget guarded by catch/state check) instead of delaying response completion, updating `this.gpus`.
  4. In `amdMonitor`, cache static KFD/DRM topology and total VRAM/GTT once (re-discover only if a device disappears) and read `mem_info_*_used` with `fs/promises`.
  5. Avoid the duplicate `this.textStarters()` call in `server.ts:269, 289`.
- **Test:** Unit tests in `host/test/scheduler.test.ts` and `host/test/gpus.test.ts` verifying: (a) hot requests to an already-loaded model do not call `monitor.read()`, (b) concurrent `read()` calls coalesce to one `nvidia-smi` spawn, and (c) `fresh: true` bypasses the TTL cache.

### 2.2 Fix `LlamaCpp.measure()` dropping `cache` and `cacheAll` on vision & LoRA models
- **Where:** `host/src/backends.ts:316-327`
- **Problem:** Lines 321 and 326 overwrite `measured[first]` with `{ bytes: ..., extra: ... }` without spreading `...measured[first]!` (unlike `mtpSize` at line 334). This zeroes `cache` and `cacheAll` on GPU 0 for **every** vision or LoRA llama.cpp model, breaking `perToken` vs `fixed` attribution in `Scheduler.measured()` (`scheduler.ts:539-541`).
- **Fix:** Spread `...measured[first]!` on both lines 321 and 326.
- **Test:** Add a focused test in `host/test/scheduler.test.ts` or `host/test/placement.test.ts` for a vision (mmproj) or LoRA GGUF model whose measurement exceeds estimate, asserting `cache` and `cacheAll` are preserved and `autoContext` shrinks context properly on round 2.

### 2.3 Fix Maya RAM budget using Linux `MemAvailable` instead of `os.freemem()`
- **Where:** `host/src/scheduler.ts:365-370`
- **Problem:** `ramFor()` uses `os.freemem() - 8 GiB` for Maya. On Linux, `os.freemem()` reports `MemFree` (excluding reclaimable page cache). After reading a 150–300 GB GGUF, `MemFree` is near zero while `MemAvailable` in `/proc/meminfo` is large, causing Maya's `autoContext()` to severely under-size context.
- **Fix:** Read `MemAvailable:` from `/proc/meminfo` (falling back to `os.freemem()` if unavailable/non-Linux).
- **Test:** Unit test with a fake `/proc/meminfo` reader verifying `MemAvailable` is used over `MemFree`.

### 2.4 Disable `cache-ram` on llama.cpp embedding and rerank models
- **Where:** `host/src/backends.ts:167-169`
- **Problem:** `[*]` sets `cache-ram` globally (up to 64 GiB per loaded model). Embedding and rerank models inherit it even though they never reuse prompt caches (`runtime.ts:662`).
- **Fix:** Emit `cache-ram = 0` in per-model preset sections when `model.kind === "embedding" || model.kind === "rerank"`.
- **Test:** Assert `cache-ram = 0` appears in the generated `llamacpp.ini` section for embedding/rerank models and not for chat models.

### 2.5 Streaming backpressure in `Runtime.pass()` & fast-path in `Scrubber.line()`
- **Where:** `host/src/runtime.ts:897-909`, `host/src/api-access.ts:157-210`
- **Problem:**
  1. `Runtime.pass()` calls `res.write(out)` without checking backpressure (`!res.write(out)` → `upstream.pause()` + `res.once("drain", () => upstream.resume())`), risking unbounded memory growth on slow clients.
  2. `Scrubber.line()` runs `JSON.parse` (and `JSON.stringify` when `!shareCache`) on every SSE token chunk even though `usage`, `timings`, and `kv_transfer_params` only appear on final chunks.
- **Fix:**
  1. Wire `pause()`/`drain`/`resume()` in `Runtime.pass()` (cleaning up listeners on close/error).
  2. In `Scrubber.line()`, if `data` does not contain `"usage"`, `"timings"`, or `"kv_transfer_params"` (exact substring check on the JSON string), pass the line through untouched without `JSON.parse`/`JSON.stringify`. Ensure any chunk containing any of those substrings still takes the full parse+scrub path.
- **Test:** In `host/test/api-access.test.ts`, verify SSE chunks without those fields pass through identically, while chunks with `usage`, `timings`, or `kv_transfer_params` are still scrubbed identically when `!shareCache` and counted when `shareCache`.

### 2.6 Release user prompt/media buffers early & eliminate duplicate copies
- **Where:**
  - `host/src/runtime.ts:50-85` (`UsageSniffer`), `645-672` (`proxy`), `678-694` (`transcribe`), `724-748` (`koharuRead`), `791-829` (`serveApiAccess`)
  - `host/src/images.ts:168-172, 970-1091` (`make`), `1104-1278` (`video`), `1286-1340` (`upscaleClip`)
  - `host/src/comfy.ts:89-100` (`upload`)
  - `host/src/http.ts:31-47` (`readJson`), `63-95` (`readJob`), `104-113` (`sendJob`)
- **Problem:** Large user prompts, images, audio, and up to 1 GiB video clips are copied 2–3× via `Blob`/`FormData` and held strongly in closure scope across multi-minute (or 2-hour) GPU queues and generation runs.
- **Fix:**
  1. `Runtime.transcribe`: Read WAV duration from `file.slice(0, 4096)` *before* `pass()`, then release `form`/`file` references before awaiting `pass()`.
  2. `Images.make`/`video`/`upscaleClip`: Extract the small metadata needed for `unusedField()` and `previousFrames` (don't call `mp4Video(previous)` 3×!) *before* queuing, and drop `body`/`previous`/`clip` references before awaiting `scheduler.run(...)`.
  3. `Runtime.proxy`/`serveApiAccess`/`koharuRead`: Drop parsed `body`/`mapped`/`parsed` references once serialized/decoded and handed to `pass()`. Also avoid calling `withLoras(mapped, model)` twice (`runtime.ts:658-659`).
  4. `readJson`: Reject early if `Content-Length > limit`.
  5. `sendJob` & `Comfy.upload`: Stream multipart boundaries + raw `Buffer`s directly (no `new Blob([bytes])` copy).
  6. `UsageSniffer` (non-streaming): Release `this.whole` immediately in `done()`, and consider bounding or streaming tail extraction if practical without breaking usage counts.

### 2.7 `host-api` Docker healthcheck & per-request DNS lookup
- **Where:** `host/compose.yaml:79-82`, `host/src/main.ts:136-139`, `host/src/fetch/main.ts:25`
- **Problem:**
  1. `compose.yaml` spawns `node -e ...` every 2 s just to stat `/serving/llamacpp.ini`.
  2. `fetch/main.ts:isCaller` calls `dns.lookup(...)` on libuv's 4-thread pool for every incoming request.
- **Fix:**
  1. Change healthcheck to `["CMD", "test", "-e", "/serving/llamacpp.ini"]`.
  2. Replace `dns.lookup` with a coalesced `dns.promises.resolve4` (c-ares, off libuv's threadpool; fall back to `lookup` only if needed for `/etc/hosts` in tests), or skip lookup when the peer IP is not on a private/container subnet (e.g., loopback). Preserve the no-stale-IP invariant when `fetch` restarts.

---

## Batch 3: Model Load/Unload Latency, Placement & Backend Supervisors

### 3.1 Eliminate duplicate `LlamaCpp` preset write, reload, and trailing status check
- **Where:** `host/src/backends.ts:105-111, 277-279, 366-369, 384, 406`
- **Problem:** `measure()` writes `llamacpp.ini` + `GET /models?reload=1`, then `load()` immediately repeats both with identical preset contents, and line 406 calls `status()` again right after the poll loop saw `loaded`. `Templates.write()` rewrites unchanged content-hashed `.jinja` files every time.
- **Fix:** Track the last written `llamacpp.ini` content (or hash) and skip writing/reloading when unchanged; skip writing a `.jinja` file if its content-addressed path already exists; use the `loaded` status already returned by the poll loop at line 384 instead of an extra `GET /models`.

### 3.2 Multi-GPU intermediate subsets & finer `autoSplit()` precision
- **Where:** `host/src/placement.ts:322-325, 336-338, 476-489`
- **Problem:** `gpuOptions()` in `Auto` mode only considers single GPUs or *all* allowed GPUs, skipping 2-GPU (or k-GPU) subsets on 3–4 GPU hosts (forcing vLLM onto 3-GPU pipeline parallel instead of 2-GPU tensor parallel, and spreading llama.cpp across unnecessary cards). `autoSplit()` truncates free VRAM to whole `GiB`.
- **Fix:** Generate intermediate GPU subsets (ordered by smallest GPU count, preferring matching VRAM sizes for vLLM tensor-parallel powers of two, and preferring idle GPUs requiring no evictions). Use finer ratio units (e.g., 128 MiB or 256 MiB) in `autoSplit()`.
- **Test:** Add 3-GPU and 4-GPU placement cases in `host/test/placement.test.ts`.

### 3.3 ComfyUI unload, warm-load, parallel uploads, and `gate.py` startup/teardown
- **Where:** `host/src/comfy.ts:133, 232-233, 243-257, 266-276`, `host/comfyui/gate.py:103-135, 165-192`
- **Fix:**
  1. In `Comfy.unload(..., release = true)`, when `this.loaded.size === 0` and we are about to kill the process (`this.ask(null)`), skip posting `/free` so ComfyUI doesn't spend seconds offloading 16+ GB to RAM right before exit.
  2. In `Comfy.load()`, if the ComfyUI instance is already running for the current run, skip re-fetching multi-MB `/object_info`.
  3. Parallelize multi-image uploads (`Promise.all`) and parallelize blanking + `/history` clear in `finally` (preserving exact cleanup guarantees).
  4. In `comfyui/gate.py`: run the `torch.cuda.get_arch_list()` check for all GPUs in a single subprocess; pass `start_new_session=True` and kill the process group (`os.killpg`) on `stop()`; reset `self.started = 0` in `stop()` so intentional stop→start doesn't hit the 5 s crash-throttle; wake the loop immediately on `SIGTERM`/`SIGINT` via `threading.Event` and stop instances concurrently; close `urlopen` responses in `health()`.

### 3.4 Parallelize independent unloads/evictions/erases & fix Koharu double-restart
- **Where:** `host/src/scheduler.ts:766, 1188, 1235-1242, 1285-1293`, `host/src/backends.ts:245-257, 435-441, 618`, `host/src/koharu.ts:126-140`
- **Fix:**
  1. Use `Promise.allSettled` for evictions in `Scheduler.pump()` and `reload()`, for `unloadAll()`, for `LlamaCpp.eraseSlots()`, `LlamaCpp.reset()`, and `Vllm.reset()`.
  2. In `unloadAll()`, don't call `Koharu.reset()` if `Koharu` was just unloaded (or make `Koharu.reset()` a no-op when nothing is loaded), avoiding a double container restart.
  3. Group `loadPins()` by disjoint target GPUs/CPU where safe.

### 3.5 Polling intervals, HTTP timeouts, abort propagation, keep-alive draining & speech `/load` race
- **Where:**
  - `host/src/scheduler.ts:599-601, 1272-1274`
  - `host/src/backends.ts:217, 224, 231, 234, 252, 261, 285, 290, 552, 567, 600-602, 618`
  - `host/src/speech.ts:50, 56-71`, `host/src/whispercpp.ts:44-67`, `host/src/sdcpp.ts:175, 202, 224, 235-251`, `host/src/koharu.ts:108, 111-131`
  - `host/vllm/supervisor.py:431-525`, `host/sdcpp/gate.sh:27-55`, `host/whispercpp/gate.sh:21-51`
  - `host/speech/server.py:266-274`, `host/speech-qwen/server.py:356-365`
- **Fix:**
  1. Replace `Scheduler.idle()` 50 ms busy-wait with an event/resolver list notified when `active`/`changing`/`pumping` hit 0; remove the abort listener in `runRequest()` when the job starts/finishes.
  2. Add per-call `AbortSignal.timeout(...)` to `LlamaCpp`/`Vllm` internal HTTP calls; drain/cancel `res.body` (`await res.body?.cancel()`) on `res.ok` in health/POST helpers so undici reuses keep-alive sockets.
  3. Propagate `signal` in `Speech.load()`, `WhisperCpp.load()`, `Koharu.load()`, and `SdCpp.job()`.
  4. Use shorter / stepped poll backoff in `LlamaCpp.measure()` (50→100→250→500 ms) and `Vllm.load()` (500 ms instead of 2 s); collapse `Vllm.unload()`'s two sequential poll loops.
  5. In `vllm/supervisor.py`: check `STATE` `mtime_ns`/`size`/`ino` before re-parsing; use `threading.Event` woken by `SIGTERM`; send `SIGTERM` to all doomed process groups first and wait with a shared deadline before `SIGKILL`.
  6. In `sdcpp/gate.sh` and `whispercpp/gate.sh`: read `$STATE` with bash builtin `raw=$(<"$STATE")` and only fork `jq` when changed; add a bounded wait + `kill -9` fallback in `stop()`.
  7. In `speech/server.py` and `speech-qwen/server.py`: serialize/deduplicate concurrent `/load` calls for the same model name so two requests cannot both load into VRAM and leak the first `Model` (and daemon thread in `speech-qwen`).

### 3.6 vLLM system-RAM KV-cache offloading
- **Where:** `host/vllm/supervisor.py:83-125`, `host/src/backends.ts:494-513`, `host/src/placement.ts`, `host/README.md:2210`
- **Problem:** llama.cpp already caches prompts in host RAM (`cache-ram`, up to `min(64 GiB, hostRAM / 8)`) and Maya streams GLM-5.3-Flash KV cache from RAM, but vLLM currently keeps its automatic prefix cache strictly in GPU VRAM—evicted blocks are dropped and re-prefilled on multi-thread switching.
- **Fix:**
  1. Verify the exact RAM KV-offloading flags supported by the pinned vLLM images (`vllm/vllm-openai:muse-glimmer-15` on CUDA and `rocm/vllm:...vllm-0.32.0` on ROCm; e.g., `--kv-offloading-backend native --kv-offloading-size <GiB>` or `--kv-transfer-config` with `OffloadingConnector`). Ensure it is strictly RAM-only (zero disk writes).
  2. Enable it for vLLM chat models (not embedding or dictation models) with a bounded host-RAM budget (similar to llama.cpp's `cache-ram`, accounting for available RAM in `placement.ts`/`scheduler.ts` so multiple loaded models cannot OOM the host).
  3. Update `host/README.md` ("What a request leaves behind") to state that vLLM's prefix cache lives in VRAM and host RAM until evicted or unloaded, matching llama.cpp's `cache-ram` retention boundary.
- **Test:** Unit test in `host/test/supervisor.test.ts` verifying the generated vLLM argv includes the RAM-offload flags for chat models and omits them for embedding/dictation models.

---

## Batch 4: Media, Speech & Koharu Processing Hotspots

Each of these is localized to a single container service and can be landed together or per-service.

### 4.1 `speech-qwen`: $O(1)$ streaming `Stretch` (WSOLA) + pre-import `torch`
- **Where:** `host/speech-qwen/server.py:116-159, 199-207`
- **Problem:** `Stretch.feed()` and `_window()` concatenate/pad `self.src` and `self.out` from index 0 without trimming consumed samples (~$O(W^2)$ copies, ~2 GB traffic for a 30 s utterance, retaining the full utterance twice in RAM). Also, `import torch` / `faster_qwen3_tts` is deferred until the first `/load`.
- **Fix:** Trim consumed prefixes of `self.src` (keep from `prev`) and `self.out` (keep only the `N - hs` overlap tail after `_take()`). Pre-import `torch` and `faster_qwen3_tts` at startup (without initializing CUDA).
- **Test:** Verify bit-identical (or within float tolerance) output of `Stretch` on a 10–30 s synthetic waveform at `speed = 0.85` and `speed = 1.25` while verifying bounded internal buffer lengths.

### 4.2 `speech` (Kokoro): sentence-first incremental phonemization
- **Where:** `host/speech/server.py:155-179, 185`
- **Problem:** `Model.parts()` phonemizes the full input string, splits in half if over `MAX_TOKENS`, and re-phonemizes recursively (~3–4× redundant G2P before the first audio chunk). Line 185 also calls `.astype(np.float32)` on an already-`float32` array.
- **Fix:** Split on sentence boundaries (`BREAKS[0]`) first and pack sentences incrementally up to `MAX_TOKENS`, only sub-splitting an individual overlong sentence. Drop the redundant `.astype(np.float32)`.

### 4.3 ComfyUI custom nodes (`mask_crop.py`, `clip_chain.py`, `websocket_video_save.py`)
- **Where:** `host/comfyui/mask_crop.py:27-32`, `host/comfyui/clip_chain.py:73-77`, `host/comfyui/websocket_video_save.py:40-52`
- **Fix:**
  1. Replace `_grow()`'s per-pixel `F.pad` + 5-tensor `torch.stack` loop with `cv2.dilate` (`MORPH_CROSS`, `iterations=pixels`) or in-place `torch.maximum`.
  2. In `clip_chain.py`, when `keep == 0`, return `added` (`VideoFromComponents`) directly so `SaveVideoWebsocket` doesn't immediately decode 0.5 s (~12 frames) of a freshly encoded MP4 just to grab frame 0. For `VideoFromList`, trim to `1 / fps` (or `0.05` s) instead of `0.5` s.
  3. In `websocket_video_save.py`, reuse a single `bytearray` (`struct.pack_into` + `clip.readinto(memoryview(buf)[4:])`) instead of allocating+copying 64 MiB per chunk, and `clip.close()` immediately after sending.

### 4.4 Headless Koharu (`koharu/server/src/main.rs` & `koharu/textfind/src/lib.rs`)
- **Where:** `host/koharu/server/src/main.rs:261-297, 379, 473, 501, 545-588, 725, 771-800, 858-879`; `host/koharu/textfind/src/lib.rs:229-359`
- **Fix:**
  1. Reuse the already-decoded image from `Stage::Detect` on `Route::Picture` instead of decoding the full upload twice, and move image decode + PNG encoding onto `tokio::task::spawn_blocking`.
  2. Use `PngEncoder::new_with_quality(..., CompressionType::Fast, FilterType::Sub)` for internal `host-api` PNGs/crops.
  3. Replace the 4 `Vec<f64>` full sorts in `free_space()` with 256-bin `[u32; 256]` histograms; hoist `neighbours()` out of loops and use `[_; 4]` in `clear_of()`; in `fit_down()`, only re-layout lines that overflowed in the previous round.
  4. In `textfind/src/lib.rs`, precompute the crop mask once in `glyphs()` and avoid redundant `pixels.clone()` / duplicate `connected_components` calls.

---

## Batch 5: Scanner, GGUF/Safetensors Parsing, `fetch/` & Event-Loop Sync I/O

### 5.1 Single-pass library scan & cached folder/template lookups
- **Where:** `host/src/scan-worker.ts:13-23`, `host/src/folders.ts:59-81`, `host/src/library.ts:197-238, 268-317, 372, 397, 419, 561, 591-592, 636, 801, 843-871`, `host/src/parts.ts:241, 264-302`, `host/src/scanner.ts:17-22`
- **Fix:**
  1. Unify `scanTextModels`, `projectorFiles`, and `scanParts` in `scan-worker.ts` into one directory traversal using `readdirSync(dir, { withFileTypes: true })`, passing `Dirent` / `BigIntStats` down to eliminate 3–5× redundant `stat`/`lstat` syscalls per file.
  2. Cache `Folders.readable` / `present()` per `discover()` pass (and avoid sync `mounts()` blocking on the main HTTP thread in `scanner.ts` by checking mounts inside the worker or via `fs/promises`).
  3. Parse `config.json` once per model folder and compute `effortWords(template)` once per chat template (gating `l.match(/\w+/g)` on lines containing target keywords).

### 5.2 GGUF & safetensors parser allocations and compact cache
- **Where:** `host/src/gguf.ts:17-50, 63-103, 116-181, 230-231`, `host/src/parts.ts:35-53, 72-224, 248, 255-261, 293`, `host/src/fetch/downloads.ts:873-879`
- **Fix:**
  1. `gguf.ts`: Reuse a single `Buffer.allocUnsafe` scratch buffer in `Reader.need()` (with a smaller initial chunk, e.g. 64 KiB, for `readGguf(path, until)`); cache `fileSize` lazily on `Reader`; read scalars directly at `this.buf` + `this.pos` without per-scalar `subarray` allocations; cache only the 4 aggregated byte totals `expertsOf()` needs instead of serializing thousands of tensor names into `v8.serialize`.
  2. `parts.ts` & `fetch/downloads.ts`: Use `Buffer.allocUnsafe(n)` + a `readFull` loop (handling short reads) for safetensors headers; replace anchored exact-name regexes in `classify()` with O(1) `key in shapes` checks and eliminate `Object.entries(shapes).find(...)` allocations; use LRU eviction on `parts.ts` cache and reuse cached GGUF headers for Wan GGUFs.

### 5.3 `fetch/` download & upload throughput
- **Where:** `host/src/fetch/downloads.ts:140, 254-267, 531-629, 656, 687-723, 744, 787-804, 832-843`, `host/src/downloads.ts:136, 155, 230-239, 309`, `host/src/fetch/hubs.ts:89-115, 148, 168`
- **Fix:**
  1. Raise `highWaterMark` to 1–4 MiB on download/upload `Transform`, `createWriteStream`, and `createReadStream`.
  2. Hash uploaded pieces incrementally in memory (matching `this.hashes` for downloads), falling back to a full disk read only after a restart.
  3. On download resume (`have && !reuse`), compute only `sha256`—skip `sha1` since it is unused when `have > 0`.
  4. Do not block the entire download queue during `retryLater()` backoff (re-queue with a `retryAt` timestamp and process the next ready download).
  5. Cache `record.json` in memory in `Downloader` (write-through on change, batching multi-file deletions) and avoid rebuilding `runtime.record` on every 3 s poll when unchanged.
  6. Debounce/async `downloads.json` saves out of `_transform`; replace the 20 ms `statSync` busy-poll for out-of-order upload pieces with a promise/waiter notified on piece completion; deduplicate parallel `hub.list()` calls inside `Downloads.lookup()`; bound `civitai()`'s `links` map (LRU).

### 5.4 Remaining `host-api` event-loop sync I/O & redundant per-request work
- **Where:** `host/src/runtime.ts:556-600`, `host/src/server.ts:58-65, 141-148, 161, 198-211, 264, 310, 337`, `host/src/state.ts:85-92`, `host/src/images.ts:371, 978, 993`, `host/src/recipes.ts:169-182, 269`, `host/src/disk.ts:14-65`, `host/src/dashboard-auth.ts:37-52`
- **Fix:**
  1. `Runtime.describe()`: Compute `contextOf(m, served)` and `scheduler.cacheBytes(m, served)` directly instead of calling `servingEntry(m)` (which calls `served()` 4× and triggers sync `readFileSync` + SHA-256 in `Vllm.calibration()` just to read `.kvBytes`). Cache `Vllm.calibration()` by `(file mtime/size)` or invalidate on status change.
  2. `Host.route()`: Cache the 7 static dashboard assets in memory (with ETag + `304 Not Modified`) instead of `readFileSync` + `no-store` on every page load.
  3. `Host.status()`: Reuse `folders.status()`'s main-folder `statfs` result (and use `fs/promises.statfs` so a sleeping extra drive never blocks inference streams).
  4. `Images.route()`: Maintain `partsFiles: Set<string>` when `this.parts` updates instead of rebuilding `new Set(...)` on every HTTP request; use `part.size` instead of `statSync` in `Images.make()`; precompute template `hasCount`/`hasEditLimit`/unbound blanks on load (`templates.ts`).
  5. `Host`: Cache peer cert fingerprint per `TLSSocket` (`WeakMap<TLSSocket, string>`); read `/proc/diskstats` once per poll in `diskReads()`; sweep expired tokens in `Sessions.start()`.

---

## Explicitly Out of Scope / Deferred Decisions

- **No disk-backed prompt/KV caches or checkpoints:** Forbidden by the no-data-retained guarantee. (System-RAM-only prompt/KV caches—llama.cpp `cache-ram`, Maya live/streaming RAM state, and Batch 3.6's vLLM RAM KV offloading—are permitted; swap encryption is documented in `host/README.md`.)
- **llama.cpp default `kvCacheType` (`f16`) and `ubatch-size` (`512`):** Quality/VRAM trade-offs; keep user-configurable rather than changing defaults.
- **`vllm/Dockerfile.maya` runtime image slimming** (`COPY --from=build /src .`, `/tmp/packages.txt`): Low priority; handle separately if touching the Maya build.

*(Note: Moving vLLM's `/root/.cache` from `tmpfs` to the `vllm-cache` volume was approved and implemented separately.)*

---

## Handoff Instructions & Review Rubric

### How to implement (per `AGENTS.md`)
1. Implement **one batch per PR** (Batch 1 → Batch 2 → Batch 3 → Batch 4 → Batch 5), or split a batch if a diff gets large. Do not bundle unrelated changes.
2. Before editing each item, reproduce or verify the exact code path with a focused test or measurement.
3. Run only the targeted tests while working (`npx vitest run host/test/<file>.test.ts`, `cargo test` in `host/koharu/`, Python unit checks for `speech`/`comfyui`/`vllm`), then run `npm run typecheck` and `npx vitest run host/test/` once before pushing.
4. Update `host/README.md` in the same PR wherever documented behaviour changes (e.g., container `read_only`/`tmpfs` caps, Koharu scan expiry, `cache-ram = 0` on embeddings).
5. End each PR description with the principle served, confirmation that `local/` needs no changes, and `$LYRICA_TOKENS_USED`.

### Critique checklist (what review will verify)
- [ ] **Privacy & no-data-retained intact:** No prompt/media/token writes to disk, no new request-content logging, `Scrubber` fast-path cannot bypass any of `usage`/`timings`/`kv_transfer_params`, `isCaller` cannot trust a stale IP after `host-api` restarts, and early buffer drops don't break retries or error reporting.
- [ ] **No regressions under load:** `nvidia-smi` TTL cache is explicitly bypassed (`fresh: true`) after unloads/loads so VRAM planning never acts on stale free-memory readings; `LlamaCpp.measure` fix preserves `cache`/`cacheAll` across vision + LoRA + MTP combinations; `Runtime.pass` backpressure cleans up `drain` listeners on client abort.
- [ ] **Linear regexes & no new sync I/O:** Any new regex over outside text is linear; no new `*Sync` calls added on `host-api` request paths.
- [ ] **Tests match production callers:** Tests feed real production shapes and assert post-hook/post-rewrite behaviour—no tautological mocks.
- [ ] **Docs in sync:** `host/README.md` reflects any changed runtime/container behaviour, and this brief is removed once all batches land.
