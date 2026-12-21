import { describe, expect, it } from "vitest";
import type { CallInfo, PaceInfo, ProjectOverview, ThreadUsage, AdminStatus, AdminStatusReset } from "../src/api.ts";
import { factsWindow, MODEL_FACTS_MAX_MS, MODEL_FACTS_WINDOW_MS, modelFacts } from "../src/model-facts.ts";
import { apiRoutes } from "../src/routes.ts";
import { match, statusOf, type Request } from "../src/http.ts";
import { Lyricad } from "../src/lyricad.ts";
import { runtime, ARGON2, KDF_ITER } from "./helpers.ts";

// Synthetic rows only: no text of any real conversation, and nothing copied from real data.
const NOW = Date.UTC(2026, 9, 25, 12, 0, 0);
const MIN = 60_000;
const iso = (msFromNow: number) => new Date(NOW + msFromNow).toISOString();

function call(over: Partial<CallInfo> & { offeringId: string }): CallInfo {
  return { at: iso(-60 * MIN), pool: "general", threadId: "t1", task: "chat", label: "Model", endpointName: "Endpoint", kind: "local", ...over };
}
/** The same model copy, recorded at a moment relative to the request. */
const at = (id: string, msFromNow: number, over: Partial<CallInfo> = {}): CallInfo => call({ offeringId: id, at: iso(msFromNow), ...over });
/** A turn's measurements; `speeds` leaves `tokPerSec` out when a time is too short to mean anything. */
const pace = (tokPerSec?: number): PaceInfo => ({
  promptTokens: 100, outputTokens: 50, window: 8192, ttftMs: 400, genMs: 1000, processed: 100,
  ...(tokPerSec !== undefined ? { tokPerSec } : {}),
});

describe("model facts for the last 24 hours", () => {
  it("counts rows inside the window at both ends and leaves out those outside, in the future or unreadable", () => {
    const r = modelFacts([
      at("in-old", -MODEL_FACTS_WINDOW_MS),         // exactly 24 hours ago: in
      at("in-now", 0),                               // the moment of the request: in
      at("out-early", -MODEL_FACTS_WINDOW_MS - 1),   // a millisecond older: out
      at("out-future", MIN),                         // the future says nothing about this day: out
      call({ offeringId: "bad-time", at: "not a date" }),
    ], ["general"], NOW);
    expect(r.models.map((m) => m.offeringId)).toEqual(["in-now", "in-old"]);
  });

  it("starts at the user's reset inside the window, and ignores one older than 24 hours, in the future or unreadable", () => {
    const rows = [at("before", -2 * MIN), at("after", -MIN)];
    const from = (reset: string) => modelFacts(rows, ["general"], NOW, reset);
    expect(from(iso(-90_000)).models.map((m) => m.offeringId)).toEqual(["after"]);
    expect(from(iso(-90_000)).since).toBe(iso(-90_000));
    expect(from(iso(-MODEL_FACTS_WINDOW_MS - MIN)).since).toBe(iso(-MODEL_FACTS_WINDOW_MS));
    expect(from("not a date").since).toBe(iso(-MODEL_FACTS_WINDOW_MS));
    // A reset in the future (a clock set back since) counts from now, so nothing yet.
    expect(from(iso(MIN))).toMatchObject({ since: iso(0), models: [] });
  });

  it("reports the window as its bounds and the pools it was given, with no models from nothing", () => {
    expect(modelFacts([], ["general", "private"], NOW)).toEqual({ from: iso(-MODEL_FACTS_WINDOW_MS), since: iso(-MODEL_FACTS_WINDOW_MS), until: iso(0), pools: ["general", "private"], models: [], calls: [] });
  });

  it("covers the window asked for, up to 31 days back, ending no later than now", () => {
    const DAY = MODEL_FACTS_WINDOW_MS;
    const rows = [at("month", -30 * DAY), at("week", -6 * DAY), at("today", -MIN)];
    const ids = (w: { from: number; to: number }) => modelFacts(rows, ["general"], NOW, undefined, w).models.map((m) => m.offeringId);
    expect(ids(factsWindow(NOW, iso(-30 * DAY - MIN)))).toEqual(["month", "today", "week"]);
    expect(ids(factsWindow(NOW, iso(-7 * DAY)))).toEqual(["today", "week"]);
    // A span in the past: only what fell inside it, and its end is the end it asked for.
    const span = factsWindow(NOW, iso(-7 * DAY), iso(-5 * DAY));
    expect(ids(span)).toEqual(["week"]);
    expect(modelFacts(rows, ["general"], NOW, undefined, span)).toMatchObject({ from: iso(-7 * DAY), since: iso(-7 * DAY), until: iso(-5 * DAY) });
    // Clamped: never before 31 days ago, never after now, and an upside-down window is the hour before its end.
    expect(factsWindow(NOW, iso(-90 * DAY), iso(DAY))).toEqual({ from: NOW - MODEL_FACTS_MAX_MS, to: NOW });
    expect(factsWindow(NOW, iso(-DAY), iso(-2 * DAY))).toEqual({ from: NOW - 2 * DAY - 60 * MIN, to: NOW - 2 * DAY });
    expect(factsWindow(NOW, "not a date", null)).toEqual({ from: NOW - DAY, to: NOW });
    // A reset after the span ends leaves it empty; one inside it starts it there.
    expect(modelFacts(rows, ["general"], NOW, iso(-2 * DAY), span)).toMatchObject({ since: iso(-5 * DAY), models: [] });
    expect(modelFacts(rows, ["general"], NOW, iso(-10 * DAY), factsWindow(NOW, iso(-30 * DAY - MIN))).models.map((m) => m.offeringId)).toEqual(["today", "week"]);
  });

  it("counts every row once, whatever its task, and only in the pools shown", () => {
    const r = modelFacts([
      call({ offeringId: "a", task: "chat" }), call({ offeringId: "a", task: "compaction" }), call({ offeringId: "a", task: "title" }),
      call({ offeringId: "b", pool: "general" }), call({ offeringId: "b", pool: "private" }),
      call({ offeringId: "c", pool: "private", task: "sleep.dream" }),
    ], ["general"], NOW);
    expect(r.models.map((m) => [m.offeringId, m.calls])).toEqual([["a", 3], ["b", 1]]);
  });

  it("keeps two copies of one label apart by offering ID, naming each from its newest row", () => {
    const r = modelFacts([
      at("copy-1", -5 * MIN, { label: "GLM 4.6V", endpointName: "LM Studio" }),
      at("copy-1", -3 * MIN, { label: "GLM 4.6V Fast", endpointName: "Llama.cpp" }),
      at("copy-2", -1 * MIN, { label: "GLM 4.6V Fast", endpointName: "vLLM" }),
    ], ["general"], NOW);
    expect(r.models).toEqual([
      { offeringId: "copy-1", label: "GLM 4.6V Fast", endpointName: "Llama.cpp", kind: "local", calls: 2, speedSamples: 0, promptSamples: 0, outputTokens: 0, fallbacks: 0 },
      { offeringId: "copy-2", label: "GLM 4.6V Fast", endpointName: "vLLM", kind: "local", calls: 1, speedSamples: 0, promptSamples: 0, outputTokens: 0, fallbacks: 0 },
    ]);
  });

  it("sorts by label, then by offering ID", () => {
    const r = modelFacts([
      call({ offeringId: "z", label: "b model" }), call({ offeringId: "a", label: "b model" }), call({ offeringId: "m", label: "a model" }),
    ], ["general"], NOW);
    expect(r.models.map((m) => [m.label, m.offeringId])).toEqual([["a model", "m"], ["b model", "a"], ["b model", "z"]]);
  });

  it("gives an image model its sampling speed from the rows its host measured: medians per image, in clips for a video model", () => {
    const r = modelFacts([
      // Two images in 10 s at 8 steps each; one image in 20 s at 8 steps; one row the host didn't measure; one too short to mean anything.
      at("art", -1 * MIN, { task: "image.create", sampling: { ms: 10_000, steps: 16, images: 2, pixels: 1_048_576 } }),
      at("art", -2 * MIN, { task: "image.edit", sampling: { ms: 20_000, steps: 8, images: 1, pixels: 2_097_152 } }),
      at("art", -3 * MIN, { task: "image.upscale" }),
      at("art", -4 * MIN, { task: "image.create", sampling: { ms: 10, steps: 1, images: 1 } }),
      at("clip", -5 * MIN, { task: "video", sampling: { ms: 240_000, steps: 20, images: 1, pixels: 1280 * 704 } }),
      at("chat", -6 * MIN, { pace: pace(12) }),
    ], ["general"], NOW);
    const by = Object.fromEntries(r.models.map((m) => [m.offeringId, m.sampling]));
    expect(by.art).toEqual({ secondsPer: 12.5, steps: 8, stepsPerSec: 1, pixels: 1_572_864, samples: 2, unit: "image" });
    expect(by.clip).toEqual({ secondsPer: 240, steps: 20, stepsPerSec: 20 / 240, pixels: 1280 * 704, samples: 1, unit: "clip" });
    expect(by.chat).toBeUndefined();
    // Sampling is no tok/s: the text speed stays unmeasured, and the speed chart gets no point from it.
    expect(r.models.find((m) => m.offeringId === "art")).toMatchObject({ speedSamples: 0, promptSamples: 0, outputTokens: 0 });
    expect(r.calls.filter((c) => c.offeringId === "art").every((c) => c.tokPerSec === undefined)).toBe(true);
  });

  it("counts what an image or video model made: recorded counts, else one per call; nothing for a text model", () => {
    const r = modelFacts([
      at("art", -1 * MIN, { task: "image.create", images: 4 }),
      at("art", -2 * MIN, { task: "image.create", sampling: { ms: 10_000, steps: 16, images: 2 } }),
      at("art", -3 * MIN, { task: "image.edit" }),
      at("clip", -4 * MIN, { task: "video", images: 1 }),
      at("clip", -5 * MIN, { task: "video" }),
      at("chat", -6 * MIN, { pace: pace(12) }),
    ], ["general"], NOW);
    const by = Object.fromEntries(r.models.map((m) => [m.offeringId, m.made]));
    expect(by.art).toEqual({ count: 7, unit: "image" });
    expect(by.clip).toEqual({ count: 2, unit: "clip" });
    expect(by.chat).toBeUndefined();
  });

  it("adds up the seconds of audio a speech model heard or spoke; a speech call with none counts none; nothing for a text model", () => {
    const r = modelFacts([
      at("hear", -1 * MIN, { task: "speech.transcribe", audioSeconds: 4.2 }),
      at("hear", -2 * MIN, { task: "speech.transcribe", audioSeconds: 10.05 }),
      at("speak", -3 * MIN, { task: "speech.speak", audioSeconds: 61 }),
      at("speak", -4 * MIN, { task: "speech.speak" }),
      at("chat", -5 * MIN, { pace: pace(12) }),
    ], ["general"], NOW);
    const by = Object.fromEntries(r.models.map((m) => [m.offeringId, m.audioSeconds]));
    expect(by.hear).toBe(14.3);
    expect(by.speak).toBe(61);
    expect(by.chat).toBeUndefined();
  });

  it("counts an upscale that took a clip as a clip, in its count and its speed", () => {
    const r = modelFacts([
      at("up", -1 * MIN, { task: "image.upscale", images: 1, clip: true, sampling: { ms: 60_000, steps: 10, images: 1 } }),
      at("up", -2 * MIN, { task: "image.upscale", images: 1, clip: true, sampling: { ms: 80_000, steps: 10, images: 1 } }),
      at("up", -3 * MIN, { task: "image.upscale", images: 1 }),
    ], ["general"], NOW);
    expect(r.models[0]!.made).toEqual({ count: 3, unit: "clip" });
    expect(r.models[0]!.sampling).toMatchObject({ secondsPer: 70, unit: "clip" });
  });

  it("medians recorded speeds, averaging the central pair when there are an even number", () => {
    const odd = modelFacts(["10", "30", "20"].map((s, i) => at("odd", -(i + 1) * MIN, { pace: pace(Number(s)) })), ["general"], NOW);
    expect(odd.models.map((m) => [m.speedSamples, m.medianTokPerSec])).toEqual([[3, 20]]);

    const even = modelFacts(["10", "40", "20", "30"].map((s, i) => at("even", -(i + 1) * MIN, { pace: pace(Number(s)) })), ["general"], NOW);
    expect(even.models.map((m) => [m.speedSamples, m.medianTokPerSec])).toEqual([[4, 25]]);

    const pair = modelFacts([at("pair", -MIN, { pace: pace(10.1) }), at("pair", -2 * MIN, { pace: pace(10.2) })], ["general"], NOW);
    expect(pair.models[0]!.speedSamples).toBe(2);
    expect(pair.models[0]!.medianTokPerSec).toBeCloseTo(10.15);
  });

  it("reports speed as unavailable rather than zero when nothing measured it, and still counts the calls", () => {
    const r = modelFacts([
      call({ offeringId: "no-pace" }),
      call({ offeringId: "zero", pace: pace(0) }),
      call({ offeringId: "nan", pace: pace(Number.NaN) }),
      call({ offeringId: "infinite", pace: pace(Number.POSITIVE_INFINITY) }),
      call({ offeringId: "negative", pace: pace(-1) }),
    ], ["general"], NOW);
    expect(r.models.map((m) => [m.offeringId, m.calls, m.speedSamples, m.medianTokPerSec])).toEqual([
      ["infinite", 1, 0, undefined], ["nan", 1, 0, undefined], ["negative", 1, 0, undefined], ["no-pace", 1, 0, undefined], ["zero", 1, 1, 0],
    ]);
    const without = r.models.find((m) => m.offeringId === "no-pace")!;
    expect("medianTokPerSec" in without).toBe(false);
    expect(r.models.find((m) => m.offeringId === "infinite")!.speedSamples).toBe(0);
  });

  it("counts recorded fallback markers, and never reads one out of a note", () => {
    const r = modelFacts([
      call({ offeringId: "f", fallback: "GLM 4.6V was down" }),
      call({ offeringId: "f", fallback: "GLM 4.6V was too slow" }),
      call({ offeringId: "f", note: "fallback to a cheaper model; the request errored and retried" }),
      call({ offeringId: "f", fallback: "" }),
      call({ offeringId: "f", fallback: "   " }),
    ], ["general"], NOW);
    expect(r.models.map((m) => [m.offeringId, m.calls, m.fallbacks])).toEqual([["f", 5, 2]]);
  });

  it("adds up output and medians prompt speed over paced rows only", () => {
    const r = modelFacts([
      at("p", -3 * MIN, { pace: { ...pace(30), promptTokPerSec: 400 } }),
      at("p", -2 * MIN, { pace: { ...pace(), promptTokPerSec: 600 } }),
      at("p", -1 * MIN),
    ], ["general"], NOW);
    expect(r.models.map((m) => [m.outputTokens, m.promptSamples, m.medianPromptTokPerSec, m.speedSamples])).toEqual([[100, 2, 500, 1]]);
  });

  it("gives each row in the window as numbers for the charts, newest first, with no thread, note or fallback text", () => {
    const r = modelFacts([
      at("a", -2 * MIN, { task: "title", pace: pace(40), threadId: "secret-thread", note: "a note", fallback: "the first was down" }),
      at("a", -25 * 60 * MIN, { pace: pace(10) }),
      at("b", -1 * MIN, { task: "watching" }),
      at("c", -1 * MIN, { pool: "private" }),
    ], ["general"], NOW);
    expect(r.calls).toEqual([
      { at: iso(-1 * MIN), offeringId: "b", task: "watching" },
      { at: iso(-2 * MIN), offeringId: "a", task: "title", outputTokens: 50, tokPerSec: 40, fallback: true },
    ]);
    expect(JSON.stringify(r)).not.toMatch(/secret-thread|a note|was down/);
  });

  it("reads past any preview limit: every row and every model given counts", () => {
    const many = Array.from({ length: 120 }, (_, i) => at(`model-${i % 60}`, -(i + 1) * MIN));
    const r = modelFacts(many, ["general"], NOW);
    expect(r.models).toHaveLength(60);
    expect(r.models.reduce((n, m) => n + m.calls, 0)).toBe(120);
  });
});

// Real route handlers, sessions and encrypted stores; no sockets or model requests.
describe("spend-share routes", () => {
  it("uses the same durable total in usage and overview, sorts thread shares, and filters calls by project and pool", async () => {
    const rt = await runtime();
    const d = new Lyricad({ home: rt.home, port: 0, selfTest: false, log: () => {}, argon2: { memoryCost: 1024, timeCost: 1, parallelism: 1 }, kdfIter: 1 });
    await d.unlock("passphrase");
    try {
      await d.services!.users.authenticate("ada", "pw");
      await d.services!.users.authenticate("sam", "pw2");
      const cookie = d.sessions.login(undefined, rt.ada.id, () => false).id;
      const other = d.sessions.login(undefined, rt.sam.id, () => false).id;
      const routes = apiRoutes(d);
      const request = async <T>(path: string, session: string | undefined = cookie) => {
        const url = new URL(path, "http://localhost");
        const found = match(routes, "GET", url.pathname);
        if (!found || found === "method") throw new Error("route not found");
        const req = { params: found.params, query: url.searchParams, cookie: session } as Request;
        try { return { status: 200, body: await found.route.handler(req) as T }; }
        catch (err) { return { status: statusOf(err), body: undefined }; }
      };
      const view = d.services!.memory.openThreadView(rt.ada.id, "general");
      const project = view.own.createThread({ interface: "web", title: "Usage project", project: true });
      const work = view.own.createThread({ interface: "web", title: "Counted work", parent: project.id, child: true });
      view.close();
      const u = `/api/u/${rt.ada.id}`;
      const path = `${u}/threads/general/${encodeURIComponent(project.id)}`;
      const db = d.services!.users.userDb(rt.ada.id);
      const call = db.prepare(`INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind, prompt_tokens, read_tokens, output_tokens, ttft_ms, gen_ms)
        VALUES ('2026-01-01', ?, ?, 'chat', 'test', 'Test', 'fake', ?, 5, ?, 2, 10, 20)`);
      call.run("general", project.id, "local", 10);
      call.run("general", work.id, "cloud", 30);
      call.run("private", work.id, "local", 900);
      call.run("general", "unrelated", "local", 900);
      db.prepare("INSERT INTO call_totals (pool, thread, label, kind, tokens, gpu_ms, calls) VALUES ('general', ?, 'Old', 'local', 50, 100, 1)").run(work.id);
      db.prepare(`INSERT INTO subagent_runs (pool, thread, run, parent, role, model, background, status, input_tokens, output_tokens, started_at)
        VALUES ('general', 'sub', 'run', ?, 'worker', 'Gone', 0, 'done', 7, 3, '2026-01-01')`).run(work.id);
      const usage = (await request<ThreadUsage>(`${path}/usage`)).body!;
      expect(usage.tokens).toBe(104);
      expect(usage.gpuMs).toBe(130);
      // Input and output split the total, except the 50 folded before the split was kept, which count in tokens alone.
      expect(usage.threads).toEqual([{ threadId: project.id, tokens: 12, input: 10, output: 2, gpuMs: 30 }, { threadId: work.id, tokens: 92, input: 37, output: 5, gpuMs: 100 }]);
      expect([usage.input, usage.output]).toEqual([47, 7]);
      expect((await request<ProjectOverview>(`${path}/overview`)).body?.tokens).toBe(usage.tokens);
      const calls = (await request<CallInfo[]>(`${u}/models/calls?project=${encodeURIComponent(project.id)}&pool=general`)).body!;
      expect(calls.map(c => [c.pool, c.threadId])).toEqual([["general", work.id], ["general", project.id]]);
      const thread = (await request<ThreadUsage>(`${u}/threads/general/${encodeURIComponent(work.id)}/usage`)).body!;
      expect(thread.tokens).toBe(92);
      expect(thread.threads).toBeUndefined();
      expect(thread.models.find(m => m.kind === "cloud")?.gpuMs).toBeUndefined();
      expect((await request(`${u}/threads/general/missing/usage`)).status).toBe(404);
      expect((await request(`${path}/usage`, "no-session")).status).toBe(401);
      expect((await request(`${path}/usage`, other)).status).toBe(401);
    } finally { await d.stop(); }
  });
});

it("Status reads all retained calls, but only this administrator's displayed pools, with existing facts intact", async () => {
  const rt = await runtime();
  const d = new Lyricad({ home: rt.home, port: 0, selfTest: false, log: () => {}, argon2: ARGON2, kdfIter: KDF_ITER });
  await d.unlock("passphrase");
  try {
    const users = d.services!.users;
    await users.authenticate("ada", "pw");
    await users.authenticate("sam", "pw2");
    const cookie = d.sessions.login(undefined, rt.ada.id, () => false).id;
    const routes = apiRoutes(d);
    const request = async (userId: string, session = cookie) => {
      const url = new URL(`/api/u/${userId}/admin/status`, "http://localhost");
      const found = match(routes, "GET", url.pathname);
      if (!found || found === "method") throw new Error("route not found");
      try { return { status: 200, body: await found.route.handler({ params: found.params, query: url.searchParams, cookie: session } as Request) as AdminStatus }; }
      catch (err) { return { status: statusOf(err), body: undefined }; }
    };
    const now = new Date().toISOString();
    for (const [userId, offering, count, pool] of [[rt.ada.id, "visible", 125, "general"], [rt.ada.id, "private-only", 80, "private"], [rt.sam.id, "other-user-only", 20, "general"]] as const) {
      const db = users.userDb(userId);
      const insert = db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind) VALUES (?, ?, 'fixture', 'chat', ?, ?, 'fixture', 'local')");
      for (let i = 0; i < count; i++) insert.run(now, pool, offering, offering);
    }
    const both = (await request(rt.ada.id)).body!;
    expect(both.savedPassphrase).toBeTypeOf("boolean");
    expect(both.credentials).toHaveProperty("available");
    expect(both.modelFacts!.models.map((m) => [m.offeringId, m.calls])).toEqual([["private-only", 80], ["visible", 125]]);
    const db = users.userDb(rt.ada.id);
    db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('display', ?)").run(JSON.stringify({ showPrivate: false }));
    const shown = (await request(rt.ada.id)).body!.modelFacts!;
    expect(shown.pools).toEqual(["general"]);
    expect(shown.models).toEqual([{ offeringId: "visible", label: "visible", endpointName: "fixture", kind: "local", calls: 125, speedSamples: 0, promptSamples: 0, outputTokens: 0, fallbacks: 0 }]);
    expect(shown.calls).toHaveLength(125);
    expect(JSON.stringify(shown)).not.toContain("private-only");
    expect(JSON.stringify(both)).not.toContain("other-user-only");
    // A signed-in normal user and a cross-account request cannot read the admin facts.
    const normalCookie = d.sessions.login(undefined, rt.sam.id, () => false).id;
    expect((await request(rt.sam.id, normalCookie)).status).toBe(403);
    expect((await request(rt.sam.id)).status).not.toBe(200);
    const emptyDb = users.userDb(rt.ada.id);
    emptyDb.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('display', ?)").run(JSON.stringify({ showGeneral: false, showPrivate: false }));
    expect((await request(rt.ada.id)).body!.modelFacts).toMatchObject({ pools: [], models: [] });
  } finally { await d.stop(); }
});

it("Reset on Model calls counts only later calls and keeps the records", async () => {
  const rt = await runtime();
  const d = new Lyricad({ home: rt.home, port: 0, selfTest: false, log: () => {}, argon2: ARGON2, kdfIter: KDF_ITER });
  await d.unlock("passphrase");
  try {
    const users = d.services!.users;
    await users.authenticate("ada", "pw");
    const cookie = d.sessions.login(undefined, rt.ada.id, () => false).id;
    const routes = apiRoutes(d);
    const call = async <T>(method: string, path: string) => {
      const url = new URL(`/api/u/${rt.ada.id}/admin/${path}`, "http://localhost");
      const found = match(routes, method, url.pathname);
      if (!found || found === "method") throw new Error("route not found");
      return await found.route.handler({ params: found.params, query: url.searchParams, cookie, json: async () => ({}) } as unknown as Request) as T;
    };
    const insert = (at: string, n: number) => {
      const db = users.userDb(rt.ada.id);
      for (let i = 0; i < n; i++) db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind) VALUES (?, 'general', 'fixture', 'chat', 'm', 'm', 'fixture', 'local')").run(at);
    };
    insert(new Date(Date.now() - 60_000).toISOString(), 3);
    expect((await call<AdminStatus>("GET", "status")).modelFacts!.models[0]!.calls).toBe(3);
    const { since } = await call<AdminStatusReset>("POST", "status/reset");
    const after = (await call<AdminStatus>("GET", "status")).modelFacts!;
    expect(after.since).toBe(since);
    expect(after.models).toEqual([]);
    insert(new Date(Date.parse(since) + 1).toISOString(), 2);
    expect((await call<AdminStatus>("GET", "status")).modelFacts!.models[0]!.calls).toBe(2);
    // The records themselves stay for thread usage, speeds and history.
    expect(d.services!.models.callHistory(rt.ada.id, { limit: -1, offset: 0, q: "", pools: ["general"] }).total).toBe(5);
  } finally { await d.stop(); }
});
