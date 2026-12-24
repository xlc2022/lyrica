# Keeping Lyrica responsive during model scans

**Status** · Implemented in the model host. See [Scanning the library](../../host/README.md#scanning-the-library)
and [the scan API](../../host/API.md). The daemon and inference engines are unchanged.

## Why one worker

The host event loop serves the model list, forwards reply chunks and
cancels requests. In the original GGUF reader, discarding a tokenizer
array still decoded every string. The first shard's metadata was also
read again to measure tensor sizes. Skipping discarded values and reusing
header data make discovery faster. A worker keeps the event loop free
even when every file changes and the cache cannot help.

## Verification

Compare against `551cae2b` on Node 24. Use four copies each of the first
16 MiB (or the full file if smaller) of the first GGUF in the pinned
`muse-glimmer-1.5-30b-q4`, `qwen3.5-4b` and `glm-5.3-flash-q4` starters.
These prefixes contain the metadata and tensor directories. Compare
parsed values, tensor shapes, byte counts and the complete text model
descriptors on the same files. The file sizes and final tensor lengths
in this fixture differ from full weights.

Use an independent client and a simulated engine emitting a chunk every
25 ms through the host. Probe the model list every 100 ms. Compare a
60-second control with three 60-second runs that rescan every five seconds.
Rotate through zero, one, three and twelve changed files by touching the
copies. Cancel a second stream 15 ms after requesting each scan. Record
the longest stream gap and cancellation delay as well as p99 event-loop
delay. A percentile alone can miss one long pause.

Use ordering assertions in CI. The routing tests hold a real worker
result until the paired client lists models, receives a chunk and cancels.
They also cover stale results, worker loss, retry and shutdown. The host
image runs TypeScript directly, so check startup and a rescan in the
image when changing the worker entry point.

### Results on a four-CPU host

The 12 model descriptions, parsed metadata, tensor shapes and tensor byte
counts matched the baseline. On Node 24.22.3, the first text discovery
pass took 246 ms, down from 4,013 ms. The two unchanged passes took 11 ms
and 12 ms. These figures measure text discovery alone.

With the real scheduler and simulated inference, the three scan runs
completed 1,797 model-list probes. The longest list request took 15 ms
and cancellation reached the engine within 3 ms. A separate run after
the final edits completed 599 probes. Its longest list request took
25 ms, cancellation took at most 12 ms, and the longest stream gap
was 62 ms. Peak host memory in that run was 204 MiB. This includes
the worker, loaded fixtures and the rest of the host process.

## Remaining measurements

Measure CPU contention and tokens per second on a GPU host during a batch
download. Check large image libraries and extra drives for slow recipe
publication or mount checks. The simulated engine cannot measure these costs.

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
