import { describe, expect, it } from "vitest";
import { initialLive, liveReducer, repeatedFailures, storedLiveCopies, storedUserItems, tailKey, type Live, type LiveAction, type LiveItem } from "../src/live.ts";

import type { Message } from "../src/api.ts";

const run = (actions: LiveAction[], from: Live = initialLive) => actions.reduce(liveReducer, from);

describe("the live view of a thread's stream", () => {
  it("keeps what is being made by image call until it is made, and takes the list from hello", () => {
    const at = "2026-10-29T04:00:00.000Z";
    const s = run([
      { type: "hello", busy: true, queued: [], permissions: [], making: [{ toolCallId: "clip", startedAt: at, queued: true }] },
      { type: "making", toolCallId: "img", startedAt: at },
      { type: "making", toolCallId: "img", startedAt: at, progress: 0.4 },
      { type: "made", toolCallId: "clip" },
    ]);
    expect(s.making).toEqual({ img: { toolCallId: "img", startedAt: at, progress: 0.4 } });
    expect(run([{ type: "reset" }], s).making).toEqual({});
  });

  it("shows a compaction while it runs, and reloads the stored marker after one between turns", () => {
    const s = run([{ type: "compacting", running: true }]);
    expect(s.compacting).toBe(true);
    const done = run([{ type: "compacting", running: false }, { type: "compacted", before: 41000, after: 6000, summary: "kept" }], s);
    expect(done.compacting).toBeUndefined();
    expect(done.reload).toBe(s.reload + 1);
    // Its end missed (a restart, a long disconnect), or its start (a view opened during one): hello says how it stands.
    const hello = (compacting?: true): LiveAction => ({ type: "hello", busy: false, queued: [], permissions: [], making: [], compacting });
    expect(run([{ type: "reset" }, hello()], s).compacting).toBeUndefined();
    expect(run([hello(true)]).compacting).toBe(true);
    // During a turn the turn's end reloads them.
    const busy = run([{ type: "hello", busy: true, queued: [], permissions: [], making: [] }]);
    expect(run([{ type: "compacted", before: 1, summary: "x" }], busy).reload).toBe(busy.reload);
  });

  it("says what a reply waits for on the GPU until it no longer waits or the turn ends", () => {
    const s = run([
      { type: "hello", busy: true, queued: [], permissions: [], making: [], gpuWait: { busyWith: "a chat model" } },
      { type: "gpu_wait", wait: { loading: true } },
    ]);
    expect(s.gpuWait).toEqual({ loading: true });
    expect(run([{ type: "gpu_wait", wait: null }], s).gpuWait).toBeUndefined();
    expect(run([{ type: "turn_end", aborted: false }], s).gpuWait).toBeUndefined();
  });

  it("keeps the request's counts with its start by this clock until it ends or the turn does", () => {
    const before = Date.now();
    const s = run([
      { type: "hello", busy: true, queued: [], permissions: [], making: [], liveCall: { ms: 4_000, prompt: 48_213 } },
      { type: "live_call", call: { ms: 5_000, prompt: 48_213, cached: 46_001, read: 1_340 } },
    ]);
    expect(s.liveCall?.call.read).toBe(1_340);
    expect(s.liveCall!.since).toBeLessThanOrEqual(before - 5_000 + 50);
    expect(run([{ type: "live_call", call: null }], s).liveCall).toBeUndefined();
    expect(run([{ type: "turn_end", aborted: false }], s).liveCall).toBeUndefined();
    // An idle thread's hello has no request.
    expect(run([{ type: "hello", busy: false, queued: [], permissions: [], making: [], liveCall: { ms: 1 } }]).liveCall).toBeUndefined();
  });

  it("shows a message the person comes back to mid-reasoning from its start, and keeps adding to it", () => {
    // lyricad sends the message so far, joined, before hello; the stream then goes on.
    const s = run([
      { type: "message_start", model: "m" },
      { type: "thinking", delta: "First I weigh it." },
      { type: "hello", busy: true, queued: [], permissions: [], making: [] },
      { type: "thinking", delta: " Then I answer." },
    ]);
    expect(s.busy).toBe(true);
    expect(s.items).toEqual([{ role: "assistant", model: "m", parts: [{ type: "thinking", text: "First I weigh it. Then I answer." }] }]);
  });

  it("builds the agent's reply from deltas, markers and tool results, and drops it once the stored copy is loaded", () => {
    const s = run([
      { type: "hello", busy: false, queued: [], permissions: [], making: [] },
      { type: "received", text: "hi" },
      { type: "turn_start" },
      { type: "message_start", model: "m" },
      { type: "recall", ids: ["n:1"] },
      { type: "text", delta: "Hel" },
      { type: "text", delta: "lo" },
      { type: "tool_start", toolCallId: "c1", name: "bash", args: { command: "ls" } },
      { type: "tool_end", toolCallId: "c1", name: "bash", result: "a b", isError: false },
      { type: "text", delta: "Done." },
    ]);
    expect(s.busy).toBe(true);
    expect(s.items).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", model: "m", parts: [
        { type: "recall", ids: ["n:1"] },
        { type: "text", text: "Hello" },
        { type: "tool", toolCallId: "c1", name: "bash", args: { command: "ls" }, result: "a b", isError: false },
        { type: "text", text: "Done." },
      ] },
    ]);
    const ended = run([{ type: "turn_end", aborted: false }], s);
    expect(ended.busy).toBe(false);
    expect(ended.reload).toBe(s.reload + 1);
    // A new turn may start before the reload arrives; only the stored turn goes.
    const next = run([{ type: "received", text: "again" }, { type: "stored" }], ended);
    expect(next.items).toEqual([{ role: "user", text: "again" }]);
  });

  it("keeps a failed reply's error under that reply, so a retry's output follows it", () => {
    const s = run([
      { type: "received", text: "hi" },
      { type: "turn_start" },
      { type: "message_start", model: "m" },
      { type: "error", message: "502: Provider returned error", reply: true },
      { type: "message_start", model: "m" },
      { type: "text", delta: "Back." },
    ]);
    expect(s.errors).toEqual([]);
    expect(s.items).toEqual([
      { role: "user", text: "hi" },
      { role: "assistant", model: "m", parts: [], error: "502: Provider returned error" },
      { role: "assistant", model: "m", parts: [{ type: "text", text: "Back." }] },
    ]);
    // With no reply of this turn to hang it on, and for a turn's own errors, it stays the turn's.
    const early = run([{ type: "received", text: "hi" }, { type: "error", message: "No model", reply: true }]);
    expect(early.errors).toEqual(["No model"]);
    expect(run([{ type: "error", message: "The thread couldn't compact." }], s).errors).toEqual(["The thread couldn't compact."]);
  });

  it("shows a call as soon as the model starts writing it, its arguments as written, and the whole of them in place when it runs", () => {
    const s = run([
      { type: "turn_start" },
      { type: "message_start", model: "m" },
      { type: "tool_call", toolCallId: "c1", name: "image" },
      { type: "tool_call", toolCallId: "c2", name: "bash" },
      { type: "tool_call", toolCallId: "c1", name: "image" },
    ]);
    expect(s.items).toEqual([{ role: "assistant", model: "m", parts: [
      { type: "tool", toolCallId: "c1", name: "image", args: {} },
      { type: "tool", toolCallId: "c2", name: "bash", args: {} },
    ] }]);
    // Its arguments as written so far ride beside `args`, which the cards read only once it runs.
    const writing = run([
      { type: "tool_args", toolCallId: "c2", args: { command: "ls" } },
      { type: "tool_args", toolCallId: "c2", args: { command: "ls -la" } },
    ], s);
    expect((writing.items[0] as { parts: unknown[] }).parts[1]).toEqual({ type: "tool", toolCallId: "c2", name: "bash", args: {}, draft: { command: "ls -la" } });
    expect((run([{ type: "tool_start", toolCallId: "c2", name: "bash", args: { command: "ls -la /" } }], writing).items[0] as { parts: unknown[] }).parts[1])
      .toEqual({ type: "tool", toolCallId: "c2", name: "bash", args: { command: "ls -la /" } });
    const ran = run([
      { type: "tool_start", toolCallId: "c1", name: "image", args: { action: "create", prompt: "A garden" } },
      { type: "tool_end", toolCallId: "c1", name: "image", result: "made", isError: false },
    ], s);
    expect((ran.items[0] as { parts: unknown[] }).parts).toEqual([
      { type: "tool", toolCallId: "c1", name: "image", args: { action: "create", prompt: "A garden" }, result: "made", isError: false },
      { type: "tool", toolCallId: "c2", name: "bash", args: {} },
    ]);
  });

  it("keeps a delegate call's subagent threads, and shows a delivered notice", () => {
    const s = run([
      { type: "turn_start" },
      { type: "tool_start", toolCallId: "d1", name: "delegate", args: { task: "look" } },
      { type: "tool_end", toolCallId: "d1", name: "delegate", result: "done", isError: false, threads: [{ pool: "general", id: "web/sub1" }] },
      { type: "notice", text: "Subagent run r1 finished" },
    ]);
    expect(s.items[0]).toMatchObject({ role: "assistant", parts: [{ type: "tool", threads: [{ pool: "general", id: "web/sub1" }] }] });
    expect(s.items[1]).toEqual({ role: "notice", text: "Subagent run r1 finished" });
  });

  it("shows an image result beside its call while the reply streams, until the stored copy arrives", () => {
    const image = { type: "image" as const, paths: ["/workspace/images/garden.png", "/workspace/images/pond.png"], model: "box/Z-Image", tier: "fast" as const };
    const s = run([
      { type: "turn_start" },
      { type: "tool_start", toolCallId: "i1", name: "image", args: { action: "create", tier: "fast", prompt: "A garden" } },
      { type: "tool_end", toolCallId: "i1", name: "image", result: "Made two images.", isError: false, image },
      { type: "text", delta: "Here is the garden." },
    ]);
    expect(s.items[0]).toMatchObject({ role: "assistant", parts: [
      { type: "tool", toolCallId: "i1", result: "Made two images.", isError: false }, image,
      { type: "text", text: "Here is the garden." },
    ] });
    expect(run([{ type: "turn_end", aborted: false }, { type: "stored" }], s).items).toEqual([]);
  });

  it("a steered follow-up leaves the queue but shows only when the agent takes it", () => {
    const s = run([
      { type: "hello", busy: true, queued: [], permissions: [], making: [] },
      { type: "queue", queued: [{ id: "q1", text: "one" }, { id: "q2", text: "two" }] },
      { type: "queue", queued: [{ id: "q2", text: "two" }], steered: true },
    ]);
    expect([s.queued, s.items]).toEqual([[{ id: "q2", text: "two" }], []]);
  });

  it("removes a deleted follow-up without showing anything as sent", () => {
    const first = { id: "q1", text: "one" }, last = { id: "q3", text: "three" };
    const s = run([
      { type: "hello", busy: true, queued: [first, { id: "q2", text: "two" }, last], permissions: [], making: [] },
      { type: "queue", queued: [first, last], deleted: true },
    ]);
    expect(s.queued).toEqual([first, last]);
    expect(s.items).toEqual([]);
  });

  it("shows a follow-up once it leaves the queue", () => {
    const s = run([
      { type: "turn_start" },
      { type: "queue", queued: [{ id: "q1", text: "one" }, { id: "q2", text: "two" }] },
      { type: "queue", queued: [{ id: "q2", text: "two" }] },
    ]);
    expect(s.queued).toEqual([{ id: "q2", text: "two" }]);
    expect(s.items).toEqual([{ role: "user", text: "one" }]);
  });

  it("shows every held message once they are taken, when another one is sent as they start", () => {
    const s = run([
      { type: "queue", queued: [{ id: "q1", text: "one" }, { id: "q2", text: "two" }] },
      { type: "queue", queued: [{ id: "q3", text: "three" }] },
    ]);
    expect(s.queued).toEqual([{ id: "q3", text: "three" }]);
    expect(s.items).toEqual([{ role: "user", text: "one" }, { role: "user", text: "two" }]);
    // Held again, joined under a new ID: still waiting, so none shows as sent.
    expect(run([{ type: "queue", queued: [{ id: "q4", text: "three\n\nfour" }] }], s).items).toEqual(s.items);
  });

  it("shows another thread's message where it reached the turn, never as waiting", () => {
    const s = run([
      { type: "turn_start" },
      { type: "message_start" },
      { type: "text", delta: "Checking." },
      { type: "received", text: "[From t:web/p1]\n\nAdd tulips." },
      { type: "message_start" },
    ]);
    expect(s.queued).toEqual([]);
    expect(s.items.map((i) => i.role)).toEqual(["assistant", "user", "assistant"]);
    expect(s.items[1]).toEqual({ role: "user", text: "[From t:web/p1]\n\nAdd tulips." });
  });

  it("counts a child thread's update or wait as a change to its threads, so a project chat's cards reload", () => {
    const threads = [{ id: "child", pool: "general" as const }];
    expect(run([{ type: "notice", text: "Child thread [t:child] is waiting on the person:\nWhich scope?", status: "waiting", threads }]).children).toBe(1);
    expect(run([{ type: "notice", text: "Update from child thread [t:child]:\nDone.", status: "update", threads }]).children).toBe(1);
    expect(run([{ type: "notice", text: "Subagent run r1 finished" }]).children).toBe(0);
  });

  it("keeps who a look told on its notice, for the marker", () => {
    const told = [{ threadId: "b", text: "Go." }];
    const text = "[Watching threads]\n\nIn [t:a]: it posted.\n\nTold [t:b]: \"Go.\"";
    const s = run([{ type: "notice", text, status: "watching", told }]);
    expect(s.items).toEqual([{ role: "notice", text, status: "watching", told }]);
  });

  it("reloads for a notice between turns, and drops its live copy with that reload, so a reload already on its way can't show it twice", () => {
    const opened = run([{ type: "hello", busy: false, queued: [], permissions: [], making: [] }]);
    const s = run([{ type: "notice", text: "[Watching threads]\n\nTold no thread.", status: "watching" }], opened);
    expect(s.reload).toBe(opened.reload + 1);
    expect(run([{ type: "stored" }], s).items).toEqual([]);
    // Mid-turn, the turn's end reloads it.
    const busy = run([{ type: "turn_start" }, { type: "notice", text: "Subagent run r1 finished" }]);
    expect(busy.reload).toBe(0);
    expect(run([{ type: "stored" }], busy).items).toHaveLength(1);
  });

  it("shows a clip made in the background as the agent's, under its call's marker", () => {
    const video = { type: "video" as const, path: "/workspace/videos/a.mp4", model: "box/Clip", width: 704, height: 704, duration: 5, audio: false };
    const call = { type: "tool" as const, name: "image", toolCallId: "c1:made", args: { action: "animate", prompt: "She waves" }, result: "The clip is ready.", isError: false };
    expect(run([{ type: "notice", text: "The clip is ready.", status: "clip", video, call }]).items).toEqual([{ role: "assistant", parts: [call, video] }]);
    expect(run([{ type: "notice", text: "The clip is ready.", status: "clip", video }]).items).toEqual([{ role: "assistant", parts: [video] }]);
  });

  it("shows a message no model took as waiting, once, until a turn starts", () => {
    const tried = [{ label: "gpu/qwen", reason: "gpu is down" }];
    const s = run([
      { type: "hello", busy: false, queued: [], permissions: [], making: [] },
      { type: "received", text: "hi" },
      { type: "queue", queued: [{ id: "q1", text: "hi" }] },
      { type: "offline", task: "chat", tried },
    ]);
    expect([s.items, s.queued, s.offline]).toEqual([[], [{ id: "q1", text: "hi" }], { task: "chat", tried }]);
    // A message sent while one was held goes with it, joined: neither shows twice.
    const joined = run([{ type: "received", text: "there" }, { type: "queue", queued: [{ id: "q2", text: "hi\n\nthere" }] }, { type: "offline", task: "chat", tried }], s);
    expect([joined.items, joined.queued]).toEqual([[], [{ id: "q2", text: "hi\n\nthere" }]]);
    // One message with a blank line in it, held on its own, shows once too.
    const lines = run([{ type: "received", text: "a\n\nb" }, { type: "queue", queued: [{ id: "q3", text: "a\n\nb" }] }, { type: "offline", task: "chat", tried }]);
    expect([lines.items, lines.queued]).toEqual([[], [{ id: "q3", text: "a\n\nb" }]]);
    const back = run([{ type: "queue", queued: [] }, { type: "turn_start" }], s);
    expect([back.items, back.offline]).toEqual([[{ role: "user", text: "hi" }], undefined]);
  });

  it("holds a message on the context window question, and shows the answer under it as it goes", () => {
    const ask = { offeringId: "o1", model: "Qwen3-Coder-Next", canSet: true };
    const s = run([
      { type: "hello", busy: false, queued: [], permissions: [], making: [] },
      { type: "received", text: "hi" },
      { type: "queue", queued: [{ id: "q1", text: "hi" }] },
      { type: "context_unknown", ask },
    ]);
    expect([s.items, s.queued, s.contextAsk]).toEqual([[], [{ id: "q1", text: "hi" }], ask]);
    // A reload of the stream keeps the question.
    expect(run([{ type: "hello", busy: false, queued: [{ id: "q1", text: "hi" }], permissions: [], making: [], contextAsk: ask }]).contextAsk).toEqual(ask);
    const saved = run([{ type: "context_unknown", answered: 262_144 }, { type: "queue", queued: [] }, { type: "turn_start" }], s);
    expect([saved.items, saved.contextAsk, saved.contextAnswered]).toEqual([[{ role: "user", text: "hi" }, { role: "context", model: "Qwen3-Coder-Next", tokens: 262_144 }], undefined, undefined]);
    // Not now: the question stays, dismissed, and the message keeps waiting.
    const later = run([{ type: "context_unknown", ask: { ...ask, dismissed: true } }], s);
    expect([later.contextAsk, later.queued, later.items]).toEqual([{ ...ask, dismissed: true }, [{ id: "q1", text: "hi" }], []]);
  });

  it("drops the offline notice once a model answers, as a retry that got through does", () => {
    const tried = [{ label: "gpu/qwen", reason: "gpu is down" }];
    const s = run([
      { type: "hello", busy: true, queued: [], permissions: [], making: [] },
      { type: "message_start" },
      { type: "offline", task: "chat", tried },
    ]);
    expect(s.offline).toEqual({ task: "chat", tried });
    expect(run([{ type: "message_start" }], s).offline).toBeUndefined();
  });

  it("tracks permission prompts until they are answered", () => {
    const req = { requestId: "r1", toolCallId: "c1", tool: "bash", args: {}, askedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-10-09T00:00:00Z" };
    const asked = run([{ type: "permission", ...req }]);
    expect(asked.permissions).toEqual([req]);
    expect(run([{ type: "permission_end", requestId: "r1", allowed: true, reason: "answered" }], asked).permissions).toEqual([]);
  });

  it("keeps a held prompt past its turn, as the daemon sent it again, until it ends", () => {
    const own = { requestId: "r1", toolCallId: "c1", tool: "bash", args: { command: "make deploy" }, askedAt: "2026-01-01T00:00:00.000Z" };
    const held = { ...own, held: true as const };
    const s = run([{ type: "turn_start" }, { type: "permission", ...own }, { type: "permission", ...held }, { type: "turn_end", aborted: false }]);
    expect(s.permissions).toEqual([held]);
    expect(run([{ type: "permission_end", requestId: "r1", allowed: true, reason: "answered" }], s).permissions).toEqual([]);
  });

  it("keeps a subagent's prompt past the parent's turn, and reloads when a subagent's thread changes", () => {
    const sub = { requestId: "r2", toolCallId: "c2", tool: "bash", args: {}, askedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-10-09T00:00:00Z", subagent: { runId: "d-1", threadId: "t2", parentThreadId: "t1", role: "worker" } };
    const own = { requestId: "r1", toolCallId: "c1", tool: "bash", args: {}, askedAt: "2026-01-01T00:00:00.000Z", expiresAt: "2026-10-09T00:00:00Z" };
    const s = run([{ type: "turn_start" }, { type: "permission", ...own }, { type: "permission", ...sub }, { type: "turn_end", aborted: false }]);
    expect(s.permissions).toEqual([sub]);
    const refreshed = run([{ type: "refresh" }], s);
    expect(refreshed.reload).toBe(s.reload + 1);
    // A subagent's stored work changed: its transcript in a delegate card reloads.
    const ref = { userId: "u", pool: "general" as const, parentThreadId: "t1", runId: "d-1", threadId: "t2" };
    const worked = run([{ type: "delegation", event: { ...ref, type: "output", delta: "x" } }, { type: "delegation", event: { ...ref, type: "finished", status: "finished" } }], s);
    expect(worked.subagents).toEqual({ t2: 1 });
  });

  it("reloads after a reconnect finds the turn over, and after a reset", () => {
    const mid = run([{ type: "turn_start" }, { type: "text", delta: "partial" }]);
    const back = run([{ type: "hello", busy: false, queued: [], permissions: [], making: [] }], mid);
    expect(back.reload).toBe(mid.reload + 1);
    expect(run([{ type: "stored" }], back).items).toEqual([]);
    const reset = run([{ type: "reset" }], mid);
    expect(reset.items).toEqual([]);
    expect(reset.reload).toBe(mid.reload + 1);
  });

  it("reloads when the stream opens on an idle thread, in case a turn ended after the messages were fetched", () => {
    // A child thread opened as its first turn ends: fetched while busy, the stream opens idle with nothing live.
    const opened = run([{ type: "hello", busy: false, queued: [], permissions: [], making: [] }]);
    expect(opened.reload).toBe(1);
  });

  it("reloads once for a view that opens mid-turn, and not when its stream reconnects", () => {
    const hello: LiveAction = { type: "hello", busy: true, queued: [], permissions: [], making: [] };
    const opened = run([{ type: "message_start" }, { type: "text", delta: "Hel" }, hello]);
    expect(opened).toMatchObject({ reload: 1, ended: 0, items: [{ parts: [{ text: "Hel" }] }] });
    expect(run([hello], opened).reload).toBe(1);
  });

  it("forgets on a reset what the missed events may have changed, and hears from hello why a message waits", () => {
    const old = run([{ type: "title", title: "Old" }, { type: "steps", steps: [{ text: "one", state: "done" }] },
      { type: "offline", task: "chat", tried: [] }, { type: "error", message: "It failed." }]);
    const s = run([{ type: "reset" }], old);
    expect([s.title, s.steps, s.offline, s.errors]).toEqual([undefined, undefined, undefined, []]);
    const offline = { task: "chat" as const, tried: [{ label: "gpu", reason: "gpu is down" }] };
    expect(run([{ type: "hello", busy: false, queued: [], permissions: [], making: [], offline }], s).offline).toEqual(offline);
  });

  it("replaces a message stored between turns with its stored copy", () => {
    const s = run([{ type: "turn_end", aborted: false }, { type: "stored" }, { type: "received", text: "[From t:web/a]\n\nhi", stored: true }]);
    expect(s).toMatchObject({ reload: 2, ended: 1 });
    expect(run([{ type: "stored" }], s).items).toEqual([]);
  });

  it("keeps the latest context for the header's meter, marks it unmeasured when turns are rewound, and keeps it through a reset", () => {
    const context = { tokens: 900, window: 1000, percent: 90, reserve: 80, free: 20, parts: [], measuredAt: "2026-10-12T10:00:00Z" };
    const later = { ...context, tokens: 400, percent: 40, free: 520, measuredAt: "2026-10-12T10:05:00Z" };
    const s = run([{ type: "turn_start" }, { type: "turn_end", aborted: false }, { type: "context", context }, { type: "context", context: later }]);
    expect(s.context).toEqual(later);
    expect(run([{ type: "stored" }], s).context).toEqual(later);
    expect(run([{ type: "rewound", from: 3 }], s).context).toBeNull();
    // A reset is the stream reconnecting past its replay buffer mid-turn: the reading still holds, so Context stays in the header.
    expect(run([{ type: "reset" }], s).context).toEqual(later);
    expect(run([{ type: "rewound", from: 3 }, { type: "context", context }], s).context).toEqual(context);
  });
});

// Principle 1: an early persisted upload must appear once while the reply streams.
describe("stored user messages replacing live copies", () => {
  const message = (n: number, text: string): Message => ({
    id: `e:web/test#${n}`, n, role: "user", parts: [{ type: "text", text }], createdAt: "2026-10-12T10:00:00Z",
  });
  const text = "/workspace/uploads/plan.md";

  it("shows the sent message until its stored copy arrives, preserving the streaming reply", () => {
    const live = run([{ type: "received", text, afterN: 7 }, { type: "turn_start" }, { type: "text", delta: "Reading." }]);
    expect(storedUserItems(live.items, [message(7, text)])).toEqual(new Set());
    const hidden = storedUserItems(live.items, [message(7, text), message(8, text)]);
    expect(hidden).toEqual(new Set([0]));
    expect(live.items.filter((_, i) => !hidden.has(i))).toEqual([{ role: "assistant", parts: [{ type: "text", text: "Reading." }] }]);
  });

  it("dedupes a send response that arrives after the turn's stored reload", () => {
    const live = run([{ type: "turn_start" }, { type: "text", delta: "Done." },
      { type: "turn_end", aborted: false }, { type: "stored" }, { type: "received", text, afterN: 7 }]);
    expect(storedUserItems(live.items, [message(8, text)])).toEqual(new Set([0]));
  });

  it("replaces the message a regenerate sent again once the stored copy arrives at or after the rewind point", () => {
    // Its live copy counts from just before the rewind point.
    const live = run([{ type: "rewound", from: 8, resend: text }, { type: "turn_start" }, { type: "text", delta: "Again." }]);
    expect(storedUserItems(live.items, [message(7, text)])).toEqual(new Set());
    expect(storedUserItems(live.items, [message(8, text)])).toEqual(new Set([0]));
  });

  it("matches a card's answer to its stored copy, whose mark is told apart from its words", () => {
    const live = run([{ type: "received", text: "[Answer to q:4]\n\nTulips", afterN: 7 }]);
    expect(storedUserItems(live.items, [message(8, "Tulips")])).toEqual(new Set());
    expect(storedUserItems(live.items, [{ ...message(8, "Tulips"), from: { kind: "user", userId: "u", name: "Ada" } }])).toEqual(new Set([0]));
  });

  it("matches repeated sends once each in order, without hiding an unstored repeat", () => {
    const live = run([{ type: "received", text, afterN: 7 }, { type: "received", text, afterN: 7 }]);
    expect(storedUserItems(live.items, [message(7, text), message(8, text)])).toEqual(new Set([0]));
    expect(storedUserItems(live.items, [message(8, text), message(10, text)])).toEqual(new Set([0, 1]));
    expect(storedUserItems(live.items, [{ ...message(8, text), from: { kind: "parent", threadId: "web/parent" } }])).toEqual(new Set());
    expect(storedUserItems(live.items, [message(8, "another file")])).toEqual(new Set());
  });

  it("replaces a follow-up taken from the queue once a reload brings its stored copy mid-turn", () => {
    // The last turn's end starts a reload; the follow-up is taken and stored before that reload lands.
    const follow = "Another one, with a more dynamic pose.";
    const live = run([{ type: "hello", busy: true, queued: [], permissions: [], making: [] }, { type: "queue", queued: [{ id: "q1", text: follow }] },
      { type: "turn_end", aborted: false }, { type: "queue", queued: [], afterN: 7 }, { type: "turn_start" }, { type: "stored" },
      { type: "text", delta: "Making it." }]);
    expect(storedUserItems(live.items, [message(7, "first")])).toEqual(new Set());
    expect(storedUserItems(live.items, [message(7, "first"), message(9, follow)])).toEqual(new Set([0]));
    const took = run([{ type: "received", text: follow, afterN: 7 }]);
    expect(storedUserItems(took.items, [message(9, follow)])).toEqual(new Set([0]));
  });

  it("keeps the same words sent again until they have a stored copy of their own", () => {
    const twice = run([{ type: "received", text: "go on", afterN: 0 }, { type: "turn_end", aborted: false },
      { type: "received", text: "go on", afterN: 0 }, { type: "stored", messages: [message(1, "go on")] }]);
    expect(storedUserItems(twice.items, [message(1, "go on")])).toEqual(new Set());
    expect(storedUserItems(twice.items, [message(1, "go on"), message(3, "go on")])).toEqual(new Set([0]));
  });
});

// Principle 1: a thread opened mid-turn shows the agent's question card once, not its stored copy beside the live one.
describe("stored messages the stream is also showing", () => {
  const ask = (n: number, toolCallId: string): Message => ({
    id: `e:web/test#${n}`, n, role: "assistant", parts: [{ type: "tool", toolCallId, name: "threads", args: { action: "ask" } }], createdAt: "2026-10-12T10:00:00Z",
  });

  it("leaves a stored message to the live copy that shares its tool call", () => {
    const live = run([{ type: "turn_start" }, { type: "tool_call", toolCallId: "call_1", name: "threads" }]);
    expect(storedLiveCopies(live.items, [ask(2, "call_1")])).toEqual(new Set([2]));
    expect(storedLiveCopies(live.items, [ask(2, "call_0")])).toEqual(new Set());
  });

  it("hides nothing once the turn's end has replaced the live copy", () => {
    const live = run([{ type: "turn_start" }, { type: "tool_call", toolCallId: "call_1", name: "threads" }, { type: "turn_end", aborted: false }, { type: "stored" }]);
    expect(storedLiveCopies(live.items, [ask(2, "call_1")])).toEqual(new Set());
  });
});

// An arrival is new tail content while scrolled up; the key follows the real ordered tail, not just the agent's reply.
describe("the conversation's tail key", () => {
  const assistant = (n: number, text: string): Message => ({ id: `e:web/test#${n}`, n, role: "assistant", parts: [{ type: "text", text }], createdAt: "2026-10-12T10:00:00Z" });
  const user = (n: number, text: string): Message => ({ id: `e:web/test#${n}`, n, role: "user", parts: [{ type: "text", text }], createdAt: "2026-10-12T10:00:00Z" });
  const liveWith = (items: LiveItem[]): Live => ({ ...initialLive, items });

  it("grows while a reply streams into the same tail, so a scrolled-up person is offered the jump", () => {
    expect(tailKey([], liveWith([{ role: "assistant", parts: [{ type: "text", text: "Hel" }] }]))).not.toBe(tailKey([], liveWith([{ role: "assistant", parts: [{ type: "text", text: "Hello" }] }])));
  });

  it("grows when a user or notice lands below the tail, and stays put when older history is prepended", () => {
    expect(tailKey([assistant(2, "hi")], initialLive)).not.toBe(tailKey([user(3, "you there?")], initialLive));
    // A second identical message is still a new arrival: stored tails carry their entry identity.
    expect(tailKey([user(3, "ping")], initialLive)).not.toBe(tailKey([user(4, "ping")], initialLive));
    const withNotice = liveWith([{ role: "assistant", parts: [{ type: "text", text: "Hello." }] }, { role: "notice", text: "A subagent finished." }]);
    const bare = liveWith([{ role: "assistant", parts: [{ type: "text", text: "Hello." }] }]);
    expect(tailKey([], withNotice)).not.toBe(tailKey([], bare));
    expect(tailKey([assistant(4, "old"), assistant(3, "hi")], initialLive)).toBe(tailKey([assistant(3, "hi")], initialLive));
  });

  it("shows retries that failed the same way as one error", () => {
    const failed = { role: "assistant", parts: [], error: "llama.cpp couldn't load this model." };
    expect(repeatedFailures([{ role: "user", parts: [] }, failed, failed, failed])).toEqual(new Set([1, 2]));
    expect(repeatedFailures([failed, { ...failed, error: "Another reason." }])).toEqual(new Set());
    expect(repeatedFailures([{ ...failed, parts: [{ type: "text", text: "Hi" }] }, failed])).toEqual(new Set());
  });
});
