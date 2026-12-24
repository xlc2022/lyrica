# Keeping Lyrica responsive during model scans

**Proposed implementation brief** · Based on `main` at `45fe322a` (#1673). No runtime changes yet.

A user downloading a model should still see the current reply stream, be
able to stop it, and be able to open the model list. Measure these operations
during a rescan. If discovery stalls them, move discovery to **one worker
thread in host-api**. Keep the last complete catalogue available while it runs.

This serves principles 1, 2 and 8. Keep the conversation responsive, preserve
privacy boundaries and keep the operating cost small. No new service, user
setting, UI, API endpoint or runtime dependency is proposed.

## Why start here

Lyrica already runs conversations concurrently, up to 32 per user. The daemon
(`lyricad`) and the model host (`host-api`) are separate Node processes. Each
has its own JavaScript event loop. A long synchronous scan delays unrelated
work in the host even when the inference engine is generating tokens normally.
A worker in the daemon would leave that delay untouched.

During #1672, a local test of seven Muse GGUF starters sharing five distinct
drafts took about 4.06 s before the draft lookup changes and 2.32 s after.
Draft reads fell from 14 opens and 182 MiB to five opens and 5 MiB. The test
used published headers and sparse files. It timed `scanTextModels` alone.
**The delay a client experiences during a full scan is still unknown.**

Start with [AGENTS.md](../../AGENTS.md), [PRINCIPLES.md](../../PRINCIPLES.md),
[the architecture](../architecture.md), [the host](../../host/README.md) and
[the host API](../../host/API.md). See `core/src/remove-tree.ts` for an existing
case where a worker keeps the daemon responsive during filesystem work.

## 1. Establish a baseline

Build an opt-in local benchmark. Use the same script, fixtures and machine
on the starting revision and the proposed change. Record the commands, commit,
CPU quota, RAM, storage, Node version, model counts and fixture revisions.

- Use a small library as a control. Then use the seven starter layouts above
  plus a second drive, a split model, duplicate paths, projectors, adapters
  and image parts. Generate small fixtures with `ggufBytes` in
  `host/src/gguf.ts`. For a representative run, use complete metadata from
  pinned public revisions with sparse weight data. Document how to recreate
  it. Keep downloads, large fixtures and timing thresholds out of CI.
- From a **separate process**, run a 60-second control and a 60-second scan
  workload. Stream a deterministic reply through the real host route from a
  fake engine emitting every 25 ms. Probe `GET /host/v1/models` every 100 ms
  on a separate connection. During the scan workload, request
  `POST /host/v1/scan` every five seconds. Cancel a stream during a scan and
  time when the engine sees the abort. Count missed probes and timeouts.
- Repeat at least three times. Report first scan separately from warm rescans.
  Also exercise a burst of completed downloads and a delete during discovery.
  If hardware is available, repeat alongside real generation on a constrained
  host and record tokens/s. Label simulated and hardware results separately.
- Sample both processes independently with `node:perf_hooks`
  `monitorEventLoopDelay` at 10 ms resolution. Convert ns to ms. Reset after
  warmup. Record p50, p95, p99 and maximum delay, probe latency, longest chunk
  gap, abort latency, scan duration, queue wait, CPU time and peak process RSS.
  Time discovery, result transfer, catalogue publication and image side
  effects separately. Use aggregate numbers only.

**Proposed decision rule.** Aim for host p99 event-loop delay below 50 ms
during the warm workload and no scan-induced pauses over 100 ms above the
control in probes, stream delivery or cancellation. Check the maxima even
when p99 passes. These are trial targets, outside the project's settled
budgets. If the baseline already meets them, report the evidence and stop.
If a different stage causes the delay, address that stage first. Report any
increase in scan time, memory or inference contention before accepting the
trade-off. Do not infer a daemon improvement from a host result.

## 2. Move discovery off the host event loop

Keep one implementation of scanning. Extract a function that takes an ordered
list of folder descriptors and returns plain catalogue data. First compare
its output with the current scan on the same fixtures. Then call it in one
reusable `node:worker_threads` worker owned by the host runtime.

| Owner | Responsibilities |
| --- | --- |
| Worker | Rebuild `Folders` from plain data. Walk present roots, read metadata, discover text models, adapters, projectors, duplicates and image parts. Run `pairDrafts` after collecting all roots. Return compact descriptors and a generation number. |
| Host event loop | Own requests, scheduler, settings, download records, recipe book and serving links. Validate the result, apply current settings and publish a complete catalogue. Account for worker errors and shutdown. |

Use `host/src/folders.ts`, `library.ts`, `gguf.ts` and `parts.ts` directly.
Preserve marker checks, main-folder precedence, relative IDs, path resolution
across drives and the distinction between host and container paths. Pass
only the inputs required for discovery. Avoid inheriting secrets through
the worker environment. Keep raw headers, tensors and file handles in the
worker. Measure the cost of cloning its result.

In `host/src/runtime.ts`, keep starter sampling, engine selection and
`serves` filtering on the host. Save automatic projector matches before
applying manual projector and LoRA choices. Use settings current at publication
so edits made during a scan survive. Stage the next snapshot locally and
replace the visible data in one turn. Existing streams keep their handles.

In `host/src/images.ts`, separate `scanParts` from `book.propose` and
`linkSeedvr2`. Apply those side effects once per accepted result. A discarded
result must never create a recipe or modify serving links. Check for partial
writes on failure and make retries safe. Measure any remaining synchronous
work on the host.

### Coordinate every caller

| Path | Required behaviour |
| --- | --- |
| `host/src/main.ts`, `Runtime.start` | Listeners and download refresh can start before image discovery is wired. Avoid publishing a partial initial scan. Await the first complete catalogue before starting the scheduler. Define a clear startup failure when there is no usable snapshot. |
| `Runtime` HTTP routes | Await a scan covering the request. Return the existing counts `{ models, parts, proposals }`. Reads during a refresh see a complete snapshot. Never return early success for a queued scan. |
| `Downloads.refresh` | The three-second poll can overlap a scan. Deduplicate completed IDs while pending, mark them done only after successful publication and then look up recommendations. Retry on failure even if no downloads remain active. |
| `Downloads.remove`, image and Koharu removal | Preserve access, unload and drive checks. Invalidate stale work at mutation time. Prevent new loads of removed files. Await the covering scan and avoid redundant scans for a batch. Distinguish a successful deletion followed by a failed refresh from a failed deletion. |
| `Runtime.close`, `host/src/server.ts` | Stop accepting scans, settle waiting calls, terminate the worker and ignore late messages. Verify shutdown with a scan in progress. |

Allow one running job and one coalesced follow-up. Track the revision a
caller needs. A request arriving after traversal began can join the follow-up.
A read-only request must never invalidate ongoing work. A known filesystem
mutation or changed drive configuration invalidates older results. Recheck
mount identity before publication. If a job is stale, carry its callers to
the next valid scan. Bound wait times and detach disconnected callers.

On crash, timeout or malformed output, reject affected requests with the
existing error conventions. Keep the last good snapshot with known removals
excluded. Retry with a fresh worker under bounded backoff. Avoid a blocking
fallback or a restart loop. Log counts, durations and error categories only.

## 3. Verify the change

- Hold a real worker at a deterministic barrier after discovery starts.
  While it waits, read the old model list, receive a stream chunk and cancel
  the stream. Confirm the fake engine sees the abort **before releasing the
  worker**. Release it and verify the scan response and new list. Use ordering
  assertions for CI so slow runners can pass.
- Compare public results and scheduler inputs before and after the move.
  Cover shared and missing DFlash drafts, disabled drafting, split files,
  cross-drive pairing, duplicates, manual overrides, image proposals and
  SeedVR2 links. Keep #1672's reduction in redundant draft reads.
- Force overlapping polls, a settings edit, deletion and re-addition at the
  same path, a missing drive and a worker crash. Verify that old results
  cannot resurrect files, no completion is lost and a later scan recovers.
  Exercise startup failure, shutdown and a burst of manual scans.
- Run `npm run typecheck` and the relevant Vitest suites one at a time.
  Start with `host/test/host-api.test.ts`, `folders.test.ts`,
  `downloads.test.ts`, `images.test.ts` and `text-starters.test.ts`.
  Smoke-test the worker entry point in the production Node image from
  `host/Dockerfile`, which executes TypeScript directly. Check packaged paths.
- Repeat the benchmark. Include before/after results, reproduction commands,
  known limitations and the decision in the PR. Update host documentation
  and any affected contracts. Explain why existing web and Local clients
  require no changes if the API stays identical. Follow
  [the review workflow](../workflow.md) for host boundary code.

## Later work, conditional on evidence

**Incremental scans.** If repeat scans still cost too much CPU or disk I/O,
try a bounded, in-memory cache of parsed file metadata. Key by drive identity,
relative path, inode, size and high-resolution modification time. Recompute
relationships across files and roots. Test replaced shards, indexes, projectors,
adapters, drafts and Maya companions against a forced full scan. Directory
timestamps alone miss in-place changes.

**Memory recall.** Use #1673 as the baseline. In `core/src/store/vector-cache.ts`,
`warmVectors` already yields after roughly 5 ms of work. Candidate search
uses WebAssembly SIMD in `core/src/store/vector-scan.ts`, then rescoring
reads the selected rows by ID. Benchmark the extension and Memory page
paths separately from callers that skip warmup and load synchronously.

Use 10,000, 100,000 and one million synthetic vectors. Record dimensions,
cold load, warm search, invalidation and over-budget disk fallback. Separate
candidate search, exact rescoring and remote reranker time. Consider a
worker only if local computation still delays unrelated requests.

Keep `openThreadView`, encrypted database access and eligibility decisions in
the daemon. Preserve pool and project boundaries, lock and revocation,
`watchVectors`, `forgetVectors`, eviction, exact scores, ties, salience and
ranking. Discard results invalidated while in flight. Stay within the existing
2 GiB aggregate vector cache budget across workers. Never duplicate the
cache per worker or write plaintext memory to disk.

Profile large exports, context assembly and document parsing only if stalls
remain. Keep conversation scheduling, inference, database ownership and
permissions unchanged. Avoid per-conversation workers, a general worker pool
and additional daemon replicas.

## Handoff

**Goal.** Keep model listing, streaming and cancellation responsive while
the model host discovers files. Start at `Runtime.scan` in
`host/src/runtime.ts`. Trace `main.ts`, `downloads.ts` and `images.ts`
before changing its return type.

**Done.** Traced model discovery and its callers on `main` at `45fe322a`.
The prior Muse measurement covers text discovery only. The full workload,
worker and regression tests remain to be built.

**Next.** Read `docs/briefs/selective-multithreading.md` and `AGENTS.md` in
the Lyrica repository. Refresh from current `main` and recheck scan callers.
Start with the independent client benchmark in section 1. If it confirms
scan-induced stalls, implement one host discovery worker and the tests in
sections 2–3 in a focused PR. Preserve the public API and all current model
behaviour. Keep daemon and memory changes out of this PR.

**Acceptance.** Show before/after client latency, event-loop delay, scan
duration, CPU and peak RSS. Prove that clients can read, stream and cancel
while discovery is held open. Test that an outdated scan cannot restore a
deleted entry and that failed scans recover. Run the host worker from the
production image. Follow `docs/workflow.md` for host review and approval.

**Open questions.** Which stage accounts for the longest client pause?
Does the worker meet the proposed responsiveness targets on a host sharing
CPU with inference? What is the peak memory cost of holding both snapshots?
Report these measurements before proposing caching or additional workers.
