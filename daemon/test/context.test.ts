import { describe, expect, it } from "vitest";
import { fakeEmbed } from "../../core/test/fake-embed.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { CODING_GUIDELINE, CONTINUATION_GUIDELINES, MODEL_CHOICE_TEXT, RECALL_GUIDELINES, SKILL_TOOL_TEXT, THREAD_MODEL_TEXT, WORK_GUIDELINES } from "@lyrica/extension";
import type { CallInfo, EndpointInfo, MessagePage, ThreadEvent, ThreadSettings, ThreadSummary } from "../src/api.ts";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

/** An unlocked lyricad, Ada logged in, a local model with a 16k window, and one thread in `pool`. */
async function setup(pool: "general" | "private" = "general", window = 16_384) {
  const rt = await runtime();
  const dm = await daemon(rt);
  await browser(dm.base).post("/api/unlock", { passphrase: "passphrase" });
  const ada = await login(dm.base, "ada", "pw");
  const model = await fakeOpenAI({ label: "local", models: [{ id: "qwen3.8-27b" }] });
  const ref = await localModel(ada, rt.ada.id, model.baseUrl);
  await ada.patch(`/api/u/${rt.ada.id}/offerings/${ref.offeringId}`, { contextWindow: window });
  const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool, title: "long work" })).body;
  const path = `/api/u/${rt.ada.id}/threads/${pool}/${enc(thread.id)}`;
  const stream = ada.events(`${path}/events`);
  await stream.ready;
  const turn = async (text: string) => {
    const ends = stream.events.filter((e) => e.event.type === "turn_end").length;
    await ada.post(`${path}/messages`, { text });
    await stream.until((e) => e.type === "turn_end" && stream.events.filter((x) => x.event.type === "turn_end").length > ends, 0, 20_000);
  };
  /**
   * After the agent's first turn, sets the window to that turn's context plus `headroom`, so a boundary
   * scenario holds whatever the machine adds to the agent's prompt (paths, tools), which a fixed window doesn't.
   */
  const fitAfterFirst = (headroom: number) => {
    const first = stream.events.find((e) => e.event.type === "context")!.event as Extract<ThreadEvent, { type: "context" }>;
    return ada.patch(`/api/u/${rt.ada.id}/offerings/${ref.offeringId}`, { contextWindow: first.context.tokens + headroom });
  };
  return { rt, ...dm, ada, model, ref, thread, path, stream, turn, fitAfterFirst };
}

// Keep these boundary scenarios at the same headroom over the agent's first turn as before the new
// operational guidance. The fake endpoint estimates one token per four chars;
// allow for JSON/bullet formatting and Pi's 8% reserve at the window's edge.
const guidanceTokens = Math.ceil((JSON.stringify([...CONTINUATION_GUIDELINES, ...WORK_GUIDELINES, CODING_GUIDELINE, ...MODEL_CHOICE_TEXT, ...THREAD_MODEL_TEXT, ...RECALL_GUIDELINES, ...Object.values(SKILL_TOOL_TEXT)]).length + 96) / (4 * 0.92));
/** The window over the agent's first turn context (a long message on top of its prompt) where Pi compacts by the third. */
const TIGHT = 1406 + guidanceTokens;
/**
 * The window over the agent's first turn context where three long turns and a short one still fit, with no compaction.
 * Pi's reserve is 8% of the whole window, which grows with the agent's prompt while this headroom doesn't: 5090 had left
 * the short turn two tokens under Pi's edge, so a few more tokens of tool text compacted it early.
 */
const ROOMY = 5600 + guidanceTokens;
/**
 * The window over the agent's first, medium turn context where ten more medium turns and a short one fit. It stays above
 * 20,480, where Pi's reserve is a flat 5,120: just under it the reserve is 8%, and a slightly longer prompt (CI's,
 * or a tool's new text) crossed the line, so Pi compacted on its own and the agent's had "Nothing to compact". Above it the
 * room for turns is this headroom less 5,120, whatever the agent's prompt, while the newest quarter Pi keeps grows by only
 * a quarter of any growth in the agent's prompt: the turns overrun it by about 2,000 tokens, which holds to roughly 8,000
 * more prompt tokens.
 */
const MANY = 13500 + guidanceTokens;
/** The medium turns after the first. */
const MORE = ["SECOND", "THIRD", "FOURTH", "FIFTH", "SIXTH", "SEVENTH", "EIGHTH", "NINTH", "TENTH", "ELEVENTH"];

/**
 * Like ROOMY, for turns twice as long (13,400 was the edge; this leaves room). Compacting before a turn needs the newest
 * turns Pi keeps (a quarter of the window, keepRecentFor) to leave an older turn to summarise. Two turns must outweigh a
 * quarter of the agent's prompt and three turns: with long turns that held only while that prompt stayed under about 11,000
 * tokens, which the image tool's video fields crossed; with these it holds to about 22,000.
 */
const ROOMY_LONGER = 15_000 + guidanceTokens;

/** A long message with a word to find it by. */
const long = (mark: string) => `${mark} ${"the quick brown fox jumps over the lazy dog ".repeat(200)}`;
/** Twice a long one. */
const longer = (mark: string) => `${mark} ${"the quick brown fox jumps over the lazy dog ".repeat(400)}`;
/** A third of a long one. */
const medium = (mark: string) => `${mark} ${"the quick brown fox jumps over the lazy dog ".repeat(66)}`;
const SUMMARY = (`SUMMARY-MARK. We are writing the migration guide for the offering IDs. Decided: one transaction per database, redirects one hop long. ` +
  `Open: whether Clean up should suggest groups. Paths: docs/models.md, core/src/models/schema.ts. Names: Ada, the blackwell host. `.repeat(3)).trim();
const sent = (r: { messages: { content?: unknown }[] }) => JSON.stringify(r.messages);

/**
 * The window the first test measures the agent's prompt in. It was 16,384 until CI's sandbox prompt (every tool, browse
 * included) reached 16,422 tokens; the owner chose to raise it by 1,024 (2026-12-13) rather than cut tool text. Raise
 * it again only by the same kind of agreed decision: the test fails when the agent's prompt leaves Pi no reserve.
 */
const MEASURED = 17_408;

describe("the agent's context", () => {
  it("is measured each turn, carried in the agent's status line, and recorded on the call with speeds and no text", async () => {
    const { rt, ada, model, path, stream, turn } = await setup("general", MEASURED);
    model.reply({ text: "Here is a careful answer about Miso.", slowMs: 120 });
    await turn("tell me about Miso the cat");
    const context = stream.events.find((e) => e.event.type === "context")?.event as Extract<ThreadEvent, { type: "context" }>;
    expect(context.context).toMatchObject({ window: MEASURED, parts: expect.arrayContaining([{ name: "conversation", tokens: expect.any(Number) }]) });
    const settings = (await ada.get<ThreadSettings>(`${path}/settings`)).body;
    // Pi's reserve, 8% of the window, or what the agent's prompt leaves of it where the sandbox's tools (browse) make it longer.
    // Some must be left: a prompt that fills the window is the growth this test is here to catch (principle 8).
    expect(settings.context).toMatchObject({ window: MEASURED, reserve: Math.min(Math.ceil(MEASURED * 0.08), MEASURED - settings.context!.tokens) });
    expect(settings.context!.reserve).toBeGreaterThan(0);
    const used = settings.context!.parts.filter((p) => p.name !== "reserve" && p.name !== "free").reduce((a, p) => a + p.tokens, 0);
    expect(used).toBe(settings.context!.tokens);

    // The next turn's context carries the numbers, and only the numbers.
    await turn("and her sister?");
    expect(sent(model.requests[1]!)).toMatch(/<context>\\nContext \d+% of 17k · [\d.]+k? free/);

    const calls = (await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body.filter((c) => c.task === "chat");
    expect(calls[1]!.pace).toMatchObject({ window: MEASURED, outputTokens: 5, promptTokens: expect.any(Number), tokPerSec: expect.any(Number) });
    expect(calls[1]!.pace!.genMs).toBeGreaterThanOrEqual(100);
    expect(JSON.stringify(calls)).not.toMatch(/Miso|sister/);
    // The text library shows each copy's median speed.
    const lib = (await ada.get<{ entries: { copies: { speed?: { tokPerSec?: number } }[] }[] }>(`/api/u/${rt.ada.id}/library/text`)).body;
    expect(lib.entries.flatMap((e) => e.copies).some((c) => c.speed?.tokPerSec !== undefined)).toBe(true);
    stream.close();
  });

  it("once the session closes, reads the last request's prompt from the call record, not every call's output added to it", async () => {
    const { rt, d, ada, model, path, thread, stream, turn } = await setup();
    model.reply({ tools: [{ name: "recall", args: { query: "Miso" } }] }, { text: "Nothing on Miso yet." });
    await turn("what do you remember about Miso?");
    await d.services!.host.forget(rt.ada.id, "general", thread.id);
    const settings = (await ada.get<ThreadSettings>(`${path}/settings`)).body;
    const calls = (await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body.filter((c) => c.task === "chat");
    expect(settings.context).toMatchObject({ parts: [], tokens: calls[0]!.pace!.promptTokens, compactions: 0 });
    stream.close();
  });

  it("never recalls a local-only thread's words into a thread that may use cloud models, and does once it is local-only too", async () => {
    const { rt, d, ada, model, path, stream, turn } = await setup();
    const view = d.services!.memory.openThreadView(rt.ada.id, "general");
    const say = (thread: string, text: string) => view.own.appendEntry(thread, { piId: `p${Math.random()}`, role: "user", data: { type: "message", message: { role: "user", content: text } }, text });
    const open = view.own.createThread({ interface: "web" });
    say(open.id, "the zebra vet visit went well");
    const quiet = view.own.createThread({ interface: "web" });
    d.services!.models.setLocalOnly(rt.ada.id, "general", quiet.id, true);
    const secret = say(quiet.id, "the zebra vet found a diagnosis after looking at the bloodwork twice, and wants another visit in spring to see whether the new food helps");
    const note = lineOn(view.own, "The zebra", "{user} got a zebra diagnosis", { thread: quiet.id, entry: secret });
    view.close();
    const seen = () => JSON.stringify(model.requests.slice(asked));
    let asked = model.requests.length;
    model.reply({ tools: [{ name: "recall", args: { query: "zebra vet" } }] }, { tools: [{ name: "read_memory", args: { id: secret } }] }, { tools: [{ name: "read_memory", args: { id: note } }] }, { text: "Noted." });
    await turn("how did the zebra vet visit go?");
    expect(seen()).toContain("went well");
    expect(seen()).not.toMatch(/diagnosis/);
    // The same thread made local-only may read them.
    expect((await ada.patch(`${path}/settings`, { localOnly: true })).status).toBe(200);
    asked = model.requests.length;
    model.reply({ tools: [{ name: "recall", args: { query: "zebra vet diagnosis" } }] }, { text: "I remember." });
    await turn("and the zebra vet's findings?");
    expect(seen()).toMatch(/diagnosis/);
    stream.close();
  });

  it("sends nothing more to a cloud embedder from a turn whose thread was switched to local-only while it ran", async () => {
    const { rt, d, ada, model, path, stream, turn } = await setup();
    const models = d.services!.models;
    const user = d.services!.users.get(rt.ada.id)!;
    const cloud = await fakeEmbed({ label: "api", models: [{ id: "cloud-embed" }] });
    const ep = models.addEndpoint(user, { name: "api", kind: "cloud", baseUrl: cloud.baseUrl });
    const found = await models.discover(user, ep.id);
    models.setColumnTask(rt.ada.id, "general", "embedding", [{ offeringId: models.setCapabilities(user, found[0]!.id, { embedding: true }).id }]);
    // The person switches the thread to local-only while the agent works; the agent then searches its memory.
    model.reply(async () => {
      expect((await ada.patch(`${path}/settings`, { localOnly: true })).status).toBe(200);
      return { tools: [{ name: "recall", args: { query: "the walrus clinic results" } }] };
    }, { text: "Searched." });
    await turn("what did the walrus clinic say?");
    expect(JSON.stringify(cloud.heard)).not.toMatch(/walrus clinic results/);
    stream.close();
  });

  it("stops a turn on a cloud model when its thread is switched to local-only, and says why", async () => {
    const { rt, ada, path, stream, turn } = await setup();
    const cloud = await fakeOpenAI({ label: "cloud", models: [{ id: "big-cloud" }] });
    const ep = await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "api", kind: "cloud", baseUrl: cloud.baseUrl });
    await ada.put(`/api/u/${rt.ada.id}/columns/general/chat`, { model: { offeringId: ep.body.models[0]!.id } });
    let asked = 0;
    cloud.reply(async () => {
      expect((await ada.patch(`${path}/settings`, { localOnly: true })).status).toBe(200);
      asked = cloud.requests.length;
      return { tools: [{ name: "recall", args: { query: "the otter plans" } }] };
    }, { text: "Here is more for the cloud." });
    await turn("tell me about the otters");
    // Nothing more of the thread went to the cloud model after the switch.
    expect(cloud.requests.length).toBe(asked);
    expect(stream.events.map((e) => e.event).filter((e) => e.type === "notice").map((e) => (e as { text: string }).text)).toContainEqual(expect.stringMatching(/local-only/));
    stream.close();
  });

  it("doesn't ask a reranker in a thread with no Reranking model, and keeps the recall's judge as off", async () => {
    const { rt, d, model, thread, stream, turn } = await setup();
    const view = d.services!.memory.openThreadView(rt.ada.id, "general");
    const old = view.own.createThread({ interface: "web" });
    const said = view.own.appendEntry(old.id, { piId: "o1", role: "user", data: { type: "message", message: { role: "user", content: "my heron is called Pip" } }, text: "my heron is called Pip" });
    lineOn(view.own, "Heron", "{user}'s heron is called Pip", { thread: old.id, entry: said });
    model.reply({ text: "Pip." });
    await turn("what is my heron called?");
    const recalled = view.own.loadEntries(thread.id).map((e) => (e as { details?: { recalled?: { judge: string; lines: string[] } } }).details?.recalled).find(Boolean);
    expect(recalled).toMatchObject({ judge: "off" });
    expect(recalled!.lines).toHaveLength(1);
    view.close();
    stream.close();
  });

  it("keeps a thread's earlier subagents' words out of cloud recall once the thread is switched to local-only", async () => {
    const { rt, d, ada, model, stream, turn } = await setup();
    const view = d.services!.memory.openThreadView(rt.ada.id, "general");
    const top = view.own.createThread({ interface: "web", title: "garden" });
    const sub = view.own.createThread({ interface: "web", parent: top.id, subagent: true, title: "researcher: soil" });
    view.own.appendEntry(sub.id, { piId: "s1", role: "user", data: { type: "message", message: { role: "user", content: "the zebra soil diagnosis" } }, text: "the zebra soil diagnosis" });
    view.close();
    const topPath = `/api/u/${rt.ada.id}/threads/general/${enc(top.id)}`;
    expect((await ada.patch(`${topPath}/settings`, { localOnly: true })).status).toBe(200);
    expect(d.services!.models.callContext(rt.ada.id, "general", sub.id).localOnly).toBe(true);
    const asked = model.requests.length;
    model.reply({ tools: [{ name: "recall", args: { query: "zebra soil" } }] }, { text: "Nothing." });
    await turn("what about the zebra soil?");
    expect(JSON.stringify(model.requests.slice(asked))).not.toMatch(/diagnosis/);
    stream.close();
  });

  it("switches the branches of a thread with it, which work in its folder, and not one of them alone", async () => {
    const { rt, d, ada, model, path, stream, turn } = await setup();
    model.reply({ text: "Noted." });
    await turn("plant garlic");
    const branch = (await ada.post<{ id: string }>(`${path}/messages/1/branch`, {})).body;
    const branchPath = `/api/u/${rt.ada.id}/threads/general/${enc(branch.id)}`;
    const local = () => d.services!.models.callContext(rt.ada.id, "general", branch.id).localOnly;
    expect((await ada.patch(`${branchPath}/settings`, { localOnly: true })).status).toBe(400);
    expect((await ada.patch(`${path}/settings`, { localOnly: true })).status).toBe(200);
    expect(local()).toBe(true);
    // Its other settings are still its own.
    expect((await ada.patch(`${branchPath}/settings`, { internet: false })).status).toBe(200);
    expect((await ada.patch(`${path}/settings`, { localOnly: false })).status).toBe(200);
    expect(local()).toBe(false);
    stream.close();
  });

  it("follows a window changed while the thread is open, without reopening it", async () => {
    const { rt, ada, model, ref, path, stream, turn } = await setup();
    model.reply({ text: "First." }, { text: "Second." });
    await turn("one");
    // The user sets the copy's context by hand on the Models page, mid-conversation.
    const offering = (await ada.get<ThreadSettings>(`${path}/settings`)).body;
    await ada.patch(`/api/u/${rt.ada.id}/offerings/${ref.offeringId}`, { contextWindow: 65_536 });
    await turn("two");
    const windows = stream.events.filter((e) => e.event.type === "context").map((e) => (e.event as Extract<ThreadEvent, { type: "context" }>).context.window);
    expect(offering.context?.window).toBe(16_384);
    expect(windows.at(-1)).toBe(65_536);
    stream.close();
  });

  it("is compacted by Pi at the window's edge when the agent doesn't, with a marker", async () => {
    // Principle 8: the window follows the seed persona and tool definitions; a turn must land between Pi's reserve and the window.
    const { ada, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(long("FIRST-MARK"));
    await fitAfterFirst(TIGHT);
    await turn(long("SECOND-MARK"));
    await turn(long("THIRD-MARK"));
    // Pi keeps a quarter of the window, which grows with the agent's prompt: where the sandbox has a browser, browse's text makes
    // that just more than two long turns, so there is something to compact only once a fourth is in.
    await turn(long("FOURTH-MARK"));
    expect(stream.events.some((e) => e.event.type === "compacted")).toBe(true);
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.flatMap((m) => m.parts).some((p) => p.type === "compacted")).toBe(true);
    stream.close();
  });

  it("compacts before a turn the conversation no longer fits, after the window shrank, instead of sending it whole", async () => {
    const { rt, ada, model, ref, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(longer("FIRST-MARK"));
    await fitAfterFirst(ROOMY_LONGER);
    await turn(longer("SECOND-MARK"));
    await turn(longer("THIRD-MARK"));
    expect(stream.events.some((e) => e.event.type === "compacted")).toBe(false);
    // The copy now runs at a window the conversation fills (a switch to a smaller model, or a load at a smaller context).
    const last = stream.events.filter((e) => e.event.type === "context").at(-1)!.event as Extract<ThreadEvent, { type: "context" }>;
    await ada.patch(`/api/u/${rt.ada.id}/offerings/${ref.offeringId}`, { contextWindow: last.context.tokens });
    const before = model.requests.length;
    await turn("go on");
    expect(stream.events.some((e) => e.event.type === "compacted")).toBe(true);
    // The summary was written first; the turn's own request went without the old messages.
    const asked = model.requests.slice(before);
    expect(asked[0]!.tools?.length ?? 0).toBe(0);
    const chat = asked.find((r) => r.tools?.length)!;
    expect(sent(chat)).not.toContain("FIRST-MARK");
    expect(sent(chat)).toContain("go on");
    stream.close();
  });

  it("compacts with the agent's summary when the turn ends: the old messages go, the recent ones stay, and a marker holds the summary", async () => {
    const { ada, model, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    expect(stream.events.filter((e) => e.event.type === "compacted")).toHaveLength(0);
    const requestsBefore = model.requests.length;
    model.reply({ tools: [{ name: "threads", args: { action: "compact", summary: SUMMARY } }] }, { text: "Compacting now." });
    await turn("let's tidy up before the next part");
    const compacted = stream.events.find((e) => e.event.type === "compacted")?.event as Extract<ThreadEvent, { type: "compacted" }>;
    expect(stream.events.filter((e) => e.event.type === "compacted")).toHaveLength(1);
    // The agent's summary needs no extra model request, even if the final reply crosses Pi’s threshold.
    expect(model.requests.length - requestsBefore).toBe(2);
    expect(compacted.summary).toBe(SUMMARY);
    expect(compacted.after).toBeLessThan(compacted.before);

    // The marker stays in the thread, and expands to the agent's summary.
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.flatMap((m) => m.parts)).toContainEqual({ type: "compacted", before: compacted.before, after: compacted.after, summary: SUMMARY });

    // The next request holds the agent's summary and the recent messages, not the old ones.
    const before = model.requests.length;
    await turn("go on");
    const next = sent(model.requests[before]!);
    expect(next).toContain("SUMMARY-MARK");
    expect(next).not.toContain("FIRST-MARK");
    expect(next).toContain("let's tidy up before the next part");
    // The meter counts the compaction and reports what is left after it.
    const after = (await ada.get<ThreadSettings>(`${path}/settings`)).body.context!;
    expect(after.compactions).toBe(1);
    expect(after.tokens).toBeLessThan(compacted.before);
    stream.close();
  });

  it("in a private thread, compacts with its local model when the agent's summary is too short to stand on its own", async () => {
    const { ada, model, path, stream, turn, fitAfterFirst } = await setup("private", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    model.reply(
      { tools: [{ name: "threads", args: { action: "compact", summary: "NOTES-MARK keep the migration plan" } }] },
      { text: "Compacting." },
      { text: "PI-SUMMARY-MARK: the migration plan, decided and open points." },
    );
    await turn("tidy up");
    // Pi wrote the summary, with the agent's notes as its instructions, on the thread's own local model.
    const summarising = model.requests.find((r) => sent(r).includes("NOTES-MARK") && !r.tools?.length);
    expect(summarising).toBeDefined();
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.flatMap((m) => m.parts).find((p) => p.type === "compacted")).toMatchObject({ summary: expect.stringContaining("PI-SUMMARY-MARK") });
    stream.close();
  });

  it("compacts when the person asks with /compact: Pi's summary, their text as its notes, at once", async () => {
    const { ada, model, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    model.reply({ text: "PI-SUMMARY-MARK: the migration plan, decided and open points." });
    const res = await ada.post<{ queued: boolean }>(`${path}/compact`, { notes: "NOTES-MARK keep the migration plan" });
    expect(res.body).toEqual({ queued: false });
    expect(model.requests.find((r) => sent(r).includes("NOTES-MARK") && !r.tools?.length)).toBeDefined();
    const page = (await ada.get<MessagePage>(`${path}/messages`)).body;
    expect(page.messages.flatMap((m) => m.parts).find((p) => p.type === "compacted")).toMatchObject({ summary: expect.stringContaining("PI-SUMMARY-MARK") });
    const before = model.requests.length;
    await turn("go on");
    expect(sent(model.requests[before]!)).not.toContain("FIRST-MARK");
    stream.close();
  });

  it("runs /compact on the model that would answer when the first in the list is away", async () => {
    const { rt, d, ada, model, thread, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    const { models } = d.services!;
    const local = models.resolve("chat", models.callContext(rt.ada.id, "general", thread.id)).ref;
    const away = await fakeOpenAI({ label: "away", models: [{ id: "big", context_length: 262_144 }] });
    const ep = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "away", kind: "local", baseUrl: away.baseUrl })).body;
    expect((await ada.patch(`${path}/settings`, { models: { chat: [{ offeringId: ep.models[0]!.id }, local] } })).status).toBe(200);
    await away.stop();
    models.reportDown(ep.id);
    const calls = async () => (await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body.length;
    const before = await calls();
    model.reply({ text: "PI-SUMMARY-MARK, with every decision and the open points kept for later." });
    expect((await ada.post(`${path}/compact`, { notes: "NOTES-MARK" })).status).toBe(200);
    expect(sent(model.requests.at(-1)!)).toContain("NOTES-MARK");
    // It is no turn: Recent calls and the thread's last answer stay as they were.
    expect(await calls()).toBe(before);
    stream.close();
  });

  it("never runs /compact on a cloud model once the thread is local-only, whatever the open session was on", async () => {
    const { rt, d, ada, model, thread, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    const u = `/api/u/${rt.ada.id}`;
    const local = d.services!.models.resolve("chat", d.services!.models.callContext(rt.ada.id, "general", thread.id)).ref;
    const window = d.services!.models.offering(rt.ada.id, local.offeringId)!.offering.contextWindow;
    const cloud = await fakeOpenAI({ label: "cloud", models: [{ id: "big", context_length: window }] });
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "cloud", kind: "cloud", baseUrl: cloud.baseUrl })).body;
    expect((await ada.patch(`${path}/settings`, { models: { chat: [{ offeringId: ep.models[0]!.id }, local] } })).status).toBe(200);

    // The switch comes while a /compact runs on the cloud model. The next one goes to the local model.
    cloud.reply({ text: "a summary cut off by the switch", slowMs: 1_000 });
    const from = stream.events.length;
    const first = ada.post(`${path}/compact`, {});
    await stream.until((e) => e.type === "compacting" && e.running, from);
    expect((await ada.patch(`${path}/settings`, { localOnly: true, models: { chat: local } })).status).toBe(200);
    await first;
    const sentToCloud = cloud.requests.length, sentToLocal = model.requests.length;
    model.reply({ text: "PI-SUMMARY-MARK, with every decision and the open points kept for later." });
    await ada.post(`${path}/compact`, { notes: "NOTES-MARK" });
    expect(cloud.requests).toHaveLength(sentToCloud);
    expect(sent(model.requests[sentToLocal]!)).toContain("NOTES-MARK");
    stream.close();
  });

  it("starts nothing when it is stopped while it compacts at the end of a turn", async () => {
    const { rt, d, model, ada, thread, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    const host = d.services!.host.get(rt.ada.id, "general", thread.id);
    model.reply({ text: "On it.", slowMs: 300 }, { text: "a summary nobody waits for", slowMs: 1_500 });
    const from = stream.events.length;
    await ada.post(`${path}/messages`, { text: "go" });
    await ada.post(`${path}/compact`, {});
    await stream.until((e) => e.type === "compacting" && e.running, from);
    // As Pause does, with a follow-up waiting: it is kept in the thread, and no turn answers it.
    await ada.post(`${path}/messages`, { text: "FOLLOW-UP-MARK" });
    await host.stop();
    await stream.until((e) => e.type === "turn_end" && e.aborted, from);
    await host.settled();
    expect(model.requests.some((r) => sent(r).includes("FOLLOW-UP-MARK"))).toBe(false);
    expect(JSON.stringify((await ada.get<MessagePage>(`${path}/messages`)).body)).toContain("FOLLOW-UP-MARK");
    stream.close();
  });

  it("holds the thread only while /compact runs: Stop ends it alone, and what came meanwhile goes after it", async () => {
    const { rt, d, ada, model, thread, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(medium("FIRST-MARK"));
    await fitAfterFirst(MANY);
    for (const mark of MORE) await turn(medium(`${mark}-MARK`));
    const host = d.services!.host.get(rt.ada.id, "general", thread.id);
    const compacting = async () => {
      const from = stream.events.length;
      const done = ada.post(`${path}/compact`, {});
      await stream.until((e) => e.type === "compacting" && e.running, from);
      return { from, done };
    };
    // Stopped: a view that shows Stop hears it ended, and the next message is answered.
    model.reply({ text: "a summary nobody waits for", slowMs: 1_500 });
    const stopped = await compacting();
    let settled = false;
    const waited = host.settled().then(() => { settled = true; });
    await new Promise((r) => setTimeout(r, 50));
    expect(settled).toBe(false);
    await ada.post(`${path}/stop`);
    await stopped.done;
    await waited;
    await stream.until((e) => e.type === "turn_end" && e.aborted, stopped.from);
    model.reply({ text: "Answered." });
    await turn("AFTER-STOP");
    expect(sent(model.requests.at(-1)!)).toContain("AFTER-STOP");

    // The answer to a held request, given while it compacts, reaches the agent once it is done.
    model.reply({ text: "PI-SUMMARY-MARK, with every decision and the open points kept for later.", slowMs: 500 });
    const { from, done } = await compacting();
    await host.resume("HELD-ANSWER-MARK");
    await done;
    await stream.until((e) => e.type === "text", from);
    await host.settled();
    expect(sent(model.requests.at(-1)!)).toContain("HELD-ANSWER-MARK");
    stream.close();
  });

  it("doesn't compact when the turn that asked for it was stopped", async () => {
    const { ada, model, path, stream, turn, fitAfterFirst } = await setup("general", 16_384 + guidanceTokens);
    await turn(long("FIRST-MARK"));
    await fitAfterFirst(ROOMY);
    await turn(long("SECOND-MARK"));
    await turn(long("THIRD-MARK"));
    model.reply({ tools: [{ name: "threads", args: { action: "compact", summary: SUMMARY } }] }, { text: "Compacting now, once I finish this long thought.", slowMs: 5000 });
    const ends = stream.events.filter((e) => e.event.type === "turn_end").length;
    const from = stream.events.length;
    await ada.post(`${path}/messages`, { text: "tidy up" });
    await stream.until((e) => e.type === "tool_end", from);
    await stream.until((e) => e.type === "message_start", stream.events.length);
    await ada.post(`${path}/stop`);
    await stream.until((e) => e.type === "turn_end" && stream.events.filter((x) => x.event.type === "turn_end").length > ends, 0, 20_000);
    expect(stream.events.some((e) => e.event.type === "compacted")).toBe(false);
    const before = model.requests.length;
    await turn("go on");
    expect(sent(model.requests[before]!)).toContain("FIRST-MARK");
    stream.close();
  });

  it("records counts only in a thread that isn't logged", async () => {
    const { rt, ada, path, stream, turn } = await setup();
    expect((await ada.patch(`${path}/settings`, { unlogged: true })).status).toBe(200);
    await turn("a secret about the garden");
    const calls = (await ada.get<CallInfo[]>(`/api/u/${rt.ada.id}/models/calls`)).body.filter((c) => c.task === "chat");
    expect(calls[0]!.pace).toMatchObject({ promptTokens: expect.any(Number), outputTokens: 5 });
    expect(JSON.stringify(calls)).not.toMatch(/secret|garden/);
    stream.close();
  });
});

// Keeps the endpoint type import used by tools that check unused imports.
export type { EndpointInfo };
