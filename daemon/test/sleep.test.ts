import { OPENING } from "@lyrica/extension";
import { describe, expect, it, vi } from "vitest";
import { PoolStore } from "@lyrica/core";
import { fakeOpenAI, type ChatRequest, type Reply } from "../../core/test/fake-openai.ts";
import type { EndpointInfo, HistoryPage, MessagePage, OfferingInfo, SendResponse, SleepEvent, SleepOverview, SleepRunDetail, SleepRunInfo, SleepStarted, ThreadEvent, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime, sse } from "./helpers.ts";

// Sleep through lyricad: the nightly schedule, /sleep, the Sleep section's API.
// The fake model plays each phase, told apart by the tools it is offered.

const MARKER = "PELICAN-MARKER-42";
const call = (name: string, args: unknown): Reply => ({ tools: [{ name, args }] });
const said = (c: ChatRequest) => JSON.stringify(c.messages);
const lastIsTool = (c: ChatRequest) => c.messages.at(-1)?.role === "tool";

/** Answers a phase once with its tool call, then "Done."; a conversation with a line saved; anything else with text. */
function night(c: ChatRequest, o: { note?: () => string | undefined; hold?: Promise<void> } = {}): Reply | Promise<Reply> {
  const tools = (c.tools ?? []).map((t) => t.function.name);
  if (lastIsTool(c)) return { text: "Done." };
  if (tools.includes("write_page")) {
    const note = o.note?.();
    if (o.hold) return o.hold.then(() => call("recall", { query: "anything" }));
    return note ? call("write_page", { page: "p:birds", summary: "What {user} thinks of birds" }) : { text: "Done." };
  }
  if (tools.includes("write_journal")) return call("write_journal", { text: "I dreamt of pelicans over a harbour." });
  if (tools.includes("write_wake")) return call("write_wake", { text: `Waking up. ${"word ".repeat(420)}` });
  if (tools.includes("remember") && said(c).includes(MARKER)) return call("remember", { lines: [{ page: "Birds", summary: "{user} and birds", text: `{user} loves pelicans (${MARKER})` }] });
  return { text: "Lovely." };
}

async function setup() {
  const rt = await runtime();
  const dm = await daemon(rt, { sleep: { retries: 0 } });
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  await localModel(ada, rt.ada.id, model.baseUrl);
  const u = `/api/u/${rt.ada.id}`;
  const note = () => {
    const o = dm.d.services!.memory.openOwnerView(rt.ada.id);
    try { return o.general.search("pelicans", { kinds: ["line"] })[0]?.id; } finally { o.close(); }
  };
  model.respond((c) => night(c, { note }));
  /** A conversation where Ada mentions the marker and the agent saves a line. */
  const talk = async () => {
    const thread = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general" })).body;
    const path = `${u}/threads/general/${enc(thread.id)}`;
    const stream = ada.events(`${path}/events`);
    await ada.post(`${path}/messages`, { text: `I love pelicans, remember ${MARKER}` });
    await stream.until((e: ThreadEvent) => e.type === "turn_end");
    stream.close();
    return path;
  };
  const sleepEvents = () => sse(`${dm.base}${u}/sleep/events`, { cookie: ada.cookie! });
  return { rt, ...dm, ada, model, u, talk, note, sleepEvents };
}

const finished = (pool: string) => (e: unknown) => (e as SleepEvent).type === "finished" && (e as SleepEvent).pool === pool;

describe("sleep in lyricad", () => {
  it("sleeps every pool at night, and shows what it did", async () => {
    const s = await setup();
    await s.talk();
    await s.d.sleepNight();
    const overview = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body;
    expect(overview).toMatchObject({ time: "04:00", pools: { general: { mode: "scheduled", time: "04:00", fallback: true }, private: { mode: "scheduled", time: "04:00", fallback: true } } });
    expect(overview.runs.map((r) => [r.pool, r.status, r.skipReason])).toEqual(expect.arrayContaining([
      ["general", "complete", undefined], ["private", "skipped", "no-activity"],
    ]));
    const run = overview.runs.find((r) => r.pool === "general")!;
    const detail = (await s.ada.get<SleepRunDetail>(`${s.u}/sleep/general/runs/${enc(run.id)}`)).body;
    expect(detail.pages).toEqual([{ id: "p:birds", title: "Birds" }]);
    expect(detail.lines).toEqual([]);
    expect(detail.dream[0]!.text).toContain("pelicans over a harbour");
    expect(detail.wake).toMatch(/^Waking up/);
    expect(detail.users[s.rt.ada.id]!.displayName).toBe("Ada");
    // The phases are threads of the sleep interface.
    const sleepThreads = (await s.ada.get<ThreadSummary[]>(`${s.u}/threads?interface=sleep&all=1`)).body;
    expect(sleepThreads.map((t) => t.title).sort()).toEqual(["Sleep: dream", "Sleep: tidy", "Sleep: wake"]);
  });

  it("sleeps each user at the sleep time in their own time zone, once a night", async () => {
    const s = await setup();
    await s.ada.patch(`${s.u}/me/profile`, { timeZone: "Asia/Tokyo" });
    await s.talk();
    const runs = async () => (await s.ada.get<{ entries: unknown[] }>(`${s.u}/sleep/history`)).body.entries.length;
    const tick = (iso: string) => (s.d as unknown as { tick(now: Date): void }).tick(new Date(iso));
    tick("2026-10-22T04:00:10Z"); // the server's 04:00 (UTC in tests): not the user's
    await new Promise((r) => setTimeout(r, 100));
    expect(await runs()).toBe(0);
    const events = s.sleepEvents();
    await events.ready;
    tick("2026-10-22T19:00:10Z"); // 04:00 in Tokyo
    tick("2026-10-22T19:00:40Z"); // the same minute again: no second run
    await events.until(finished("private"));
    events.close();
    await new Promise((r) => setTimeout(r, 300));
    expect(await runs()).toBe(2); // general and private, each once
  });

  it("sleeps users side by side, and leaves a user's next pool for after a drain that begins while their first sleeps", async () => {
    const s = await setup();
    await s.talk();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    s.model.respond((c) => night(c, { note: s.note, hold }));
    const run = vi.spyOn(s.d.services!.sleep, "run");
    const slept = () => run.mock.calls.map(([userId, pool]) => `${userId}/${pool}`);
    const queued = s.d.sleepNight([s.rt.ada.id, s.rt.sam.id]);
    await expect.poll(() => s.d.services!.sleep.working()).toContain(s.rt.ada.id);
    // Sam's night doesn't wait for Ada's, still in its Tidy.
    await expect.poll(slept).toContain(`${s.rt.sam.id}/general`);
    s.d.draining = true;
    release();
    await queued;
    expect(slept()).not.toContain(`${s.rt.ada.id}/private`);
    s.d.draining = false;
    s.d.undrained();
    await expect.poll(slept).toContain(`${s.rt.ada.id}/private`);
  });

  it("in manual mode sleeps only on /sleep, and asks first", async () => {
    const s = await setup();
    for (const pool of ["general", "private"]) await s.ada.patch(`${s.u}/sleep/${pool}`, { mode: "manual" });
    const path = await s.talk();
    await s.d.sleepNight();
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.runs).toEqual([]);

    // Typed in a thread, /sleep asks first.
    const asked = (await s.ada.post<SendResponse>(`${path}/messages`, { text: "/sleep" })).body;
    expect(asked.sleep).toEqual({ confirm: expect.stringContaining("Sleep now?") });
    const events = s.sleepEvents();
    await events.ready;
    const started = await s.ada.post<SleepStarted>(`${s.u}/sleep/general`, { confirm: true });
    expect(started.body).toEqual({ started: true });
    await events.until((e) => (e as unknown as SleepEvent).type === "finished");
    events.close();
    const types = events.events.map((e) => (e.event as unknown as SleepEvent).type);
    expect(types).toEqual(["queued", "started", "phase", "phase", "phase", "phase", "phase", "phase", "finished"]);
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.runs.map((r) => [r.status, r.reason])).toEqual([["complete", "manual"]]);
  });

  it("shows a pool asked to sleep behind another run as waiting, and a second press adds no run", async () => {
    const s = await setup();
    for (const pool of ["general", "private"]) await s.ada.patch(`${s.u}/sleep/${pool}`, { mode: "manual" });
    await s.talk();
    const priv = (await s.ada.post<ThreadSummary>(`${s.u}/threads`, { pool: "private" })).body;
    const privPath = `${s.u}/threads/private/${enc(priv.id)}`;
    const stream = s.ada.events(`${privPath}/events`);
    await s.ada.post(`${privPath}/messages`, { text: `I love pelicans too, remember ${MARKER}` });
    await stream.until((e: ThreadEvent) => e.type === "turn_end");
    stream.close();
    let release!: () => void;
    const hold = new Promise<void>((r) => { release = r; });
    s.model.respond((c) => night(c, { note: s.note, hold }));
    const events = s.sleepEvents();
    await events.ready;
    expect((await s.ada.post<SleepStarted>(`${s.u}/sleep/general`, { confirm: true })).body).toEqual({ started: true });
    await expect.poll(() => s.d.services!.sleep.working()).toContain(s.rt.ada.id);
    expect((await s.ada.post<SleepStarted>(`${s.u}/sleep/private`, { confirm: true })).body).toEqual({ started: true });
    const waiting = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body;
    expect(waiting.waiting).toEqual(["private"]);
    expect(waiting.runs.map((r) => [r.pool, r.status])).toEqual([["general", "running"]]);
    // Pressed again while it waits, or while General sleeps: no dialog, and no second run.
    expect((await s.ada.post<SleepStarted>(`${s.u}/sleep/private`, {})).body).toEqual({ started: true });
    expect((await s.ada.post<SleepStarted>(`${s.u}/sleep/general`, {})).body).toEqual({ started: true });
    release();
    await events.until(finished("private"));
    events.close();
    expect(events.events.map((e) => (e.event as unknown as SleepEvent)).filter((e) => e.type === "queued").map((e) => e.pool)).toEqual(["general", "private"]);
    const after = (await s.ada.get<HistoryPage<SleepRunInfo>>(`${s.u}/sleep/history`)).body;
    expect(after.entries.map((r) => [r.pool, r.status]).sort()).toEqual([["general", "complete"], ["private", "complete"]]);
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.waiting).toEqual([]);
  });

  it("sleeps each pool on its own schedule", async () => {
    const s = await setup();
    await s.talk();
    // General sleeps at its own time; Private only when asked.
    const set = (await s.ada.patch<SleepOverview>(`${s.u}/sleep/general`, { time: "02:30", fallback: false })).body;
    expect(set.pools.general).toEqual({ mode: "scheduled", time: "02:30", fallback: false });
    expect((await s.ada.patch<SleepOverview>(`${s.u}/sleep/private`, { mode: "manual" })).body.pools.private).toEqual({ mode: "manual", time: "04:00", fallback: true });
    expect((await s.ada.patch(`${s.u}/sleep/general`, { time: "25:00" })).status).toBe(400);
    const tick = (at: string) => (s.d as unknown as { tick(now: Date): void }).tick(new Date(at));
    const runs = async () => (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.runs.map((r) => [r.pool, r.status]);
    const total = async () => (await s.ada.get<HistoryPage<SleepRunInfo>>(`${s.u}/sleep/history`)).body.total;
    tick("2026-11-16T04:00:00Z");
    await new Promise((r) => setTimeout(r, 200));
    expect(await runs()).toEqual([]);
    // A tick that comes late (a stalled event loop) still sleeps it, once.
    tick("2026-11-16T02:35:40Z");
    await expect.poll(runs).toEqual([["general", "complete"]]);
    tick("2026-11-16T02:36:00Z");
    await new Promise((r) => setTimeout(r, 200));
    expect(await total()).toBe(1);
    // Suspended over its time, the machine sleeps it on waking, however late.
    await s.talk();
    tick("2026-11-17T09:00:00Z");
    await expect.poll(total).toBe(2);
    tick("2026-11-17T09:00:20Z");
    // Past SLEEP_DUE_MS it waits for the next night: a time changed to one already past doesn't sleep at once.
    await s.ada.patch(`${s.u}/sleep/general`, { time: "01:00" });
    tick("2026-11-17T09:00:40Z");
    await new Promise((r) => setTimeout(r, 200));
    expect(await total()).toBe(2);
    await s.ada.patch(`${s.u}/sleep/general`, { time: "02:30" });
    // The server's time again: the pool follows it from then on.
    expect((await s.ada.patch<SleepOverview>(`${s.u}/sleep/general`, { time: "04:00" })).body.pools.general.time).toBe("04:00");
    await s.ada.put(`${s.u}/admin/sleep`, { time: "05:15" });
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.pools.general.time).toBe("05:15");
  });

  it("answers /sleep with a plain error when it can't run", async () => {
    const s = await setup();
    const nothing = await s.ada.post(`${s.u}/sleep/general`, {});
    expect(nothing).toMatchObject({ status: 409, body: { error: "Sleep can't run now: nothing is new since the last sleep." } });
    await s.talk();
    const dead = (await s.ada.post<EndpointInfo>(`${s.u}/endpoints`, { name: "dead", kind: "local", baseUrl: "http://127.0.0.1:9/v1" })).body;
    const m = (await s.ada.post<OfferingInfo>(`${s.u}/endpoints/${dead.id}/models`, { modelId: "m" })).body;
    await s.ada.put(`${s.u}/columns/general/sleep.wake`, { model: { offeringId: m.id } });
    const down = await s.ada.post(`${s.u}/sleep/general`, {});
    expect(down).toMatchObject({ status: 409, body: { error: "Sleep can't run now: no model for Sleep: wake can be reached now (dead/m: dead is down)." } });
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.runs.map((r) => r.skipReason)).toEqual(["endpoint-down"]);
    const history = (await s.ada.get<{ entries: { skipReason: string }[] }>(`${s.u}/sleep/history`)).body;
    expect(history.entries.map((r) => r.skipReason)).toEqual(["endpoint-down", "no-activity"]);
  });

  it("starts a chat from an item, where the agent speaks first, and dismisses others", async () => {
    const s = await setup();
    await s.talk();
    s.model.respond((c) => {
      const tools = (c.tools ?? []).map((t) => t.function.name);
      // Only Tidy raises a question: the dream is for the person to read, and brings nothing up.
      if (tools.includes("merge_lines") && !lastIsTool(c)) {
        return { tools: [{ name: "raise", args: { text: "Ask whether the pelicans came back" }, id: "b" }, { name: "raise", args: { text: "A second thought" }, id: "c" }] };
      }
      if (said(c).includes("Ask whether the pelicans came back") && !tools.includes("raise")) return { text: "Did the pelicans come back?" };
      return night(c, { note: s.note });
    });
    await s.d.sleepNight();
    const items = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.items;
    expect(items.map((i) => [i.text, i.new])).toEqual(expect.arrayContaining([["Ask whether the pelicans came back", true], ["A second thought", true]]));
    const item = items.find((i) => i.text.startsWith("Ask"))!;
    const other = items.find((i) => i.text.startsWith("A second"))!;

    const thread = (await s.ada.post<ThreadSummary>(`${s.u}/sleep/general/items/${enc(item.id)}/chat`)).body;
    const path = `${s.u}/threads/general/${enc(thread.id)}`;
    let page = (await s.ada.get<MessagePage>(`${path}/messages`)).body;
    for (const end = Date.now() + 5000; !page.messages.length && Date.now() < end; await new Promise((r) => setTimeout(r, 20))) {
      page = (await s.ada.get<MessagePage>(`${path}/messages`)).body;
    }
    expect(page.messages.map((m) => m.role)).toEqual(["assistant"]);
    expect(page.messages[0]!.parts).toContainEqual({ type: "text", text: "Did the pelicans come back?" });
    // The agent's turn and its title call are done before counting.
    await s.d.services!.host.get(s.rt.ada.id, "general", thread.id).settled();
    await new Promise((r) => setTimeout(r, 200));
    const calls = s.model.requests.length;
    const again = await s.ada.post<ThreadSummary>(`${s.u}/sleep/general/items/${enc(item.id)}/chat`);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(thread.id);
    expect(s.model.requests).toHaveLength(calls);

    await s.ada.del(`${s.u}/sleep/general/items/${enc(other.id)}`);
    const after = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.items;
    expect(after.map((i) => [i.text, i.new, i.thread])).toEqual([["Ask whether the pelicans came back", false, thread.id]]);
    await s.ada.del(path);
    expect((await s.ada.post(`${s.u}/sleep/general/items/${enc(item.id)}/chat`)).status).toBe(409);
  });

  it("starts the chat of a project's question in that project", async () => {
    const s = await setup();
    s.model.respond(() => ({ text: "About the migration." }));
    const o = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    let project: string, item: string;
    try {
      project = o.general.createThread({ interface: "web", project: true, title: "Garden app" }).id;
      item = o.general.addItem("s:fixture", { kind: "question", text: "Should the migration drop the old table?", project });
    } finally { o.close(); }
    const thread = (await s.ada.post<ThreadSummary>(`${s.u}/sleep/general/items/${enc(item)}/chat`)).body;
    await s.d.services!.host.get(s.rt.ada.id, "general", thread.id).settled();
    const after = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    try {
      expect(after.general.getThread(thread.id)).toMatchObject({ parent: project, child: true });
      expect(after.general.projectFor(thread.id)).toBe(project);
    } finally { after.close(); }
  });

  it("keeps a line for tonight per pool, and undoes the newest night through the Sleep section's API", async () => {
    const s = await setup();
    const set = await s.ada.put<SleepOverview>(`${s.u}/sleep/general/focus`, { text: "the harbour" });
    expect(set.body.focus).toEqual({ general: "the harbour" });
    expect((await s.ada.put(`${s.u}/sleep/general/focus`, { text: "x".repeat(301) })).status).toBe(400);
    await s.talk();
    await s.d.sleepNight();
    // Dreamt on, so it's spent.
    expect((await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.focus).toEqual({});
    const run = (await s.ada.get<SleepOverview>(`${s.u}/sleep`)).body.runs.find((r) => r.pool === "general")!;
    const detail = (await s.ada.get<SleepRunDetail>(`${s.u}/sleep/general/runs/${enc(run.id)}`)).body;
    expect(detail.undo).toEqual({});
    expect(detail.pages.map((p) => p.id)).toEqual(["p:birds"]);
    const undone = await s.ada.post<SleepRunDetail>(`${s.u}/sleep/general/runs/${enc(run.id)}/undo`);
    expect(undone.status).toBe(200);
    expect(undone.body).toMatchObject({ status: "skipped", skipReason: "undone", pages: [], dream: [], items: [] });
    expect(undone.body.undo).toBeUndefined();
    expect((await s.ada.post(`${s.u}/sleep/general/runs/${enc(run.id)}/undo`)).status).toBe(409);
    const o = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    // The page was made in conversation before the night: it is back as it was.
    try { expect(o.general.get("p:birds")).toMatchObject({ summary: "Ada and birds" }); } finally { o.close(); }
  });

  it("retries an interrupted item opening after restart", async () => {
    const s = await setup();
    const owner = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    let item: string;
    try {
      const run = owner.general.startSleepRun("manual", new Date().toISOString());
      item = owner.general.addItem(run, { kind: "thought", text: "Ask about the harbour" });
    } finally { owner.close(); }
    let reached!: () => void;
    const requested = new Promise<void>((resolve) => { reached = resolve; });
    s.model.respond(() => { reached(); return new Promise<Reply>(() => {}); });
    const route = `${s.u}/sleep/general/items/${enc(item!)}/chat`;
    await s.ada.post(route);
    await requested;
    const linked = s.d.services!.memory.openOwnerView(s.rt.ada.id);
    let thread: string;
    try { thread = linked.general.getItem(item!)!.thread!; } finally { linked.close(); }
    const busy = await s.ada.post<ThreadSummary>(route);
    expect(busy.body.id).toBe(thread!);
    expect(s.model.requests).toHaveLength(1);
    // A crash cannot flush Pi's pending opening or an abort reply at shutdown.
    const append = vi.spyOn(PoolStore.prototype, "appendEntry").mockImplementation(() => "");
    try { await s.stop(); } finally { append.mockRestore(); }
    s.model.respond(() => ({ text: "How was the harbour?" }));
    const restarted = await daemon(s.rt, { sleep: { retries: 0 } });
    await browser(restarted.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(restarted.base, "ada", "pw");
    const again = await ada.post<ThreadSummary>(route);
    expect(again.status).toBe(200);
    expect(again.body.id).toBe(thread!);
    await restarted.d.services!.host.get(s.rt.ada.id, "general", thread!).settled();
    const view = restarted.d.services!.memory.openOwnerView(s.rt.ada.id);
    try {
      const entries = view.general.loadEntries(thread!) as { type: string; message?: { role: string; content: unknown } }[];
      expect(entries.filter((e) => e.message?.role === "assistant")).toHaveLength(1);
      expect(entries.filter((e) => e.message?.role === "user")).toHaveLength(1);
    } finally { view.close(); }
    // The agent's turns carry tools; a title call that may land after its reply doesn't count.
    const turns = s.model.requests.filter((r) => r.tools?.length);
    expect(turns).toHaveLength(2);
    // Pi also projects the agent's per-turn context as a user message. Count the opening itself.
    expect(turns[1]!.messages.filter((m) => m.role === "user" && JSON.stringify(m.content).includes(OPENING))).toHaveLength(1);
  });

  it("stops at Lock with the run partial, and logs no text", async () => {
    const s = await setup();
    await s.talk();
    let release!: () => void;
    const reached = new Promise<void>((r) => (release = r));
    const never = new Promise<void>(() => {});
    s.model.respond((c) => {
      if ((c.tools ?? []).some((t) => t.function.name === "write_page") && !lastIsTool(c)) { release(); return night(c, { hold: never }); }
      return night(c, { note: s.note });
    });
    const running = s.d.services!.sleep.run(s.rt.ada.id, "general", "manual");
    await reached;
    await s.ada.post(`${s.u}/lock`);
    expect((await running).status).toBe("partial");
    expect(s.logs.join("\n")).toContain("sleep general: partial");
    expect(s.logs.join("\n")).not.toContain(MARKER);
  });
});
