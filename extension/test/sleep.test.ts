import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Memory, PersonaProposals, PersonaStore, projectSlug, searchView, WATCHING_MARK, type Pool, type PoolView } from "@lyrica/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deadUrl, type ChatRequest, type Reply } from "../../core/test/fake-openai.ts";
import { profile, withModels } from "../../core/test/helpers.ts";
import { memorySections, Sleep, type SleepLimits } from "../src/index.ts";
import { readMemory } from "../src/memory.ts";
import { asUserToken } from "../src/sleep.ts";

// Sleep against scripted fake model servers. Each phase is told apart by the
// tools it is offered; each step of a phase answers the next model call.

const SEED = fileURLToPath(new URL("../../persona", import.meta.url));
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Phase = "consolidate" | "dream" | "wake";
type Step = Reply | ((chat: ChatRequest) => Reply);
type Script = Partial<Record<Phase, Step[]>>;

const phaseOf = (c: ChatRequest): Phase | undefined => {
  const tools = (c.tools ?? []).map((t) => t.function.name);
  return tools.includes("write_page") ? "consolidate" : tools.includes("write_journal") ? "dream" : tools.includes("write_wake") ? "wake" : undefined;
};
const call = (name: string, args: unknown): Reply => ({ tools: [{ name, args }] });
const said = (c: ChatRequest) => JSON.stringify(c.messages);
const words = (n: number) => Array.from({ length: n }, (_, i) => `word${i}`).join(" ");

/** Ada (administrator) with cloud and local models, a Memory, the seed persona, and Sleep over them. */
async function setup(limits: Partial<SleepLimits> = {}) {
  const m = await withModels();
  m.models.setColumnTask(m.ada.id, "general", "chat", m.cloudRef);
  m.models.setColumnTask(m.ada.id, "private", "chat", m.localRef);
  const memory = new Memory(m.keyring, m.users);
  const persona = new PersonaStore(m.keyring.self());
  persona.importSeed(SEED);
  const proposals = new PersonaProposals(m.keyring.self(), m.users, persona);
  const cwd = mkdtempSync(join(tmpdir(), "lyrica-sleep-"));
  dirs.push(cwd);
  const logs: string[] = [];
  const sleep = new Sleep({
    users: m.users, memory, models: m.models, persona, proposals, cwd, hasKey: (id) => m.keyring.hasUserKey(id),
    limits: { retries: 0, ...limits }, log: (l) => logs.push(l),
  });
  /** Scripts both servers: each phase's steps in order, then "Done." A dream and a WAKE unless told otherwise. */
  const script = (given: Script) => {
    const s: Script = { dream: [call("write_journal", { text: "A quiet night." })], wake: [call("write_wake", { text: words(400) })], ...given };
    const at: Record<Phase, number> = { consolidate: 0, dream: 0, wake: 0 };
    const seen: Record<Phase, ChatRequest[]> = { consolidate: [], dream: [], wake: [] };
    const respond = (c: ChatRequest): Reply => {
      const phase = phaseOf(c);
      if (!phase) return { text: "ok" };
      seen[phase].push(c);
      const step = s[phase]?.[at[phase]++];
      return typeof step === "function" ? step(c) : step ?? { text: "Done." };
    };
    m.cloud.respond(respond);
    m.local.respond(respond);
    return seen;
  };
  const view = (pool: Pool = "general", userId = m.ada.id) => memory.openThreadView(userId, pool);
  /** A conversation in which Ada says something and Lyrica notes it. */
  const talk = (v: PoolView, said: string, note?: string) => {
    const t = v.own.createThread({ interface: "web" });
    const e = v.own.appendEntry(t.id, { piId: `p${Math.random()}`, role: "user", data: {}, text: said });
    v.own.appendEntry(t.id, { piId: `p${Math.random()}`, role: "assistant", data: {}, text: "I see." });
    const [n] = note ? v.own.addNotes([{ text: note, source: e }], { author: "lyrica", thread: t.id }) : [];
    return { thread: t.id, entry: e, note: n };
  };
  return { ...m, memory, persona, proposals, sleep, logs, script, view, talk };
}

describe("a night's sleep", () => {
  it("consolidates notes into cited pages, dreams as reflection, and writes WAKE last, which the next thread wakes up with", async () => {
    const s = await setup();
    const v = s.view();
    const { note, thread } = s.talk(v, "My homelab has three nodes now.", "{user}'s homelab has three nodes");
    const wake = `I'm waking up thinking about the homelab. ${words(450)}`;
    const seen = s.script({
      consolidate: [
        (c) => { expect(said(c)).toContain(note!); expect(said(c)).toContain(`t:${thread}`); return call("read_memory", { id: `t:${thread}` }); },
        call("write_page", { slug: "homelab", title: "Homelab", summary: "{user}'s homelab", text: `Three nodes [${note}].` }),
      ],
      dream: [call("write_journal", { text: "I dreamt of racks of humming machines." })],
      wake: [call("write_wake", { text: wake })],
    });

    const run = await s.sleep.run(s.ada.id, "general", "manual");
    expect(run).toMatchObject({ status: "complete", reason: "manual" });
    expect(Object.keys(run.phases)).toEqual(["consolidate", "dream", "wake"]);
    expect(seen.consolidate.length).toBeGreaterThan(0);

    const page = v.own.get("p:homelab")!;
    expect(page.text).toBe(`Three nodes [${note}].`);
    expect(v.own.cameFrom("p:homelab")).toEqual([note]);
    expect(v.own.usedIn(note!)).toEqual(["p:homelab"]);
    const [journal] = v.own.listJournal();
    expect(journal!.text).toBe("I dreamt of racks of humming machines.");
    // WAKE last: after the page and the dream.
    const at = (id: string) => v.own.revisions(id).at(-1)!.createdAt;
    expect(at("wake") >= at(journal!.id) && at(journal!.id) >= at("p:homelab")).toBe(true);
    // Each phase is a thread in the pool's sleep interface, so it can be recalled later.
    expect(Object.values(run.phases).map((p) => v.own.getThread(p!.thread)!.interface)).toEqual(["sleep", "sleep", "sleep"]);

    // The next new thread wakes up with WAKE and the time since they last talked.
    const next = v.own.createThread({ interface: "web" });
    const sections = await memorySections(v, "hello", { threadId: next.id, user: { id: s.ada.id, profile: s.ada.profile }, folders: [] });
    expect(sections.wake).toBe(wake);
    expect(sections.lastTalk).toBeInstanceOf(Date);
    expect(v.own.watermark()).toBe(run.until);
    v.close();
  });

  it("forgets its phase threads after 36 hours, keeping what they wrote, and recall never finds a deleted note in them", async () => {
    const s = await setup();
    const v = s.view();
    const { note } = s.talk(v, "My bike is a garnet tourer.", "{user} rides a garnet tourer");
    s.script({
      consolidate: [call("read_memory", { id: note! }), call("raise", { text: "Ask about the tourer" })],
    });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    const threads = Object.values(run.phases).map((p) => p!.thread);
    // The note's text is in consolidate's transcript, but deleted, nothing finds it there.
    expect(JSON.stringify(v.own.loadEntries(threads[0]!))).toContain("garnet");
    v.own.delete(note!, "lyrica");
    expect(v.own.search("garnet tourer", { limit: 10 }).filter((h) => h.id.startsWith("e:sleep/"))).toEqual([]);

    const later = (h: number) => new Date(Date.now() + h * 3600_000);
    expect(s.sleep.prune(later(35))).toBe(0);
    expect(s.sleep.prune(later(37))).toBe(3);
    for (const t of threads) {
      expect(v.own.getThread(t)).toBeUndefined();
      expect(v.own.getThreadTombstone(t)).toBeDefined();
    }
    // What sleep wrote stays: the journal, WAKE and the question.
    expect(v.own.listJournal()).toHaveLength(1);
    expect(v.own.getWake()).toBeDefined();
    expect(v.own.listItems().map((i) => i.text)).toEqual(["Ask about the tourer"]);
    v.close();
  });

  it("disconnects the dream: it raises nothing, cites nothing, and no thread recalls, finds or reads it", async () => {
    const s = await setup();
    const v = s.view();
    const { note } = s.talk(v, "I'm thinking about the garden.", "{user} is planning the garden");
    const seen = s.script({
      dream: [
        call("raise", { text: "Ask about the moonlit tomato idea" }),
        call("write_journal", { text: `Moonlit tomatoes climbing a ladder [${note}].` }),
      ],
      wake: [
        call("recall", { query: "moonlit tomatoes" }),
        call("read_memory", { id: v.own.listJournal(1)[0]?.id ?? "j:none" }),
        call("write_wake", { text: `The garden is in motion. ${words(420)}` }),
      ],
    });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    const [journal] = v.own.listJournal(1);
    expect(journal!.text).toContain("Moonlit tomatoes");

    // The dream has no raise: a persona suggestion is its only output.
    expect(v.own.listItems()).toEqual([]);
    // The wake phase never saw the dream: not in recall, not by reading it.
    expect(seen.wake.length).toBeGreaterThan(1);
    for (const c of seen.wake) expect(said(c)).not.toMatch(/Moonlit tomatoes|ladder/);
    expect(v.own.getWake()).not.toMatch(/moonlit|tomato/i);

    // No later thread finds it, by recall, search or ID, nor reads the dream's own thread; and it cites nothing.
    const user = { id: s.ada.id, profile: s.ada.profile };
    const other = v.own.createThread({ interface: "web" });
    const ctx = { threadId: other.id, user, folders: [] };
    expect(JSON.stringify(await memorySections(v, "moonlit tomatoes on a ladder", ctx))).not.toMatch(/Moonlit|ladder/);
    expect(searchView(v, "tomatoes ladder")).toEqual([]);
    expect(readMemory(v, journal!.id, ctx).text).toBe(`Nothing found for ${journal!.id}.`);
    expect(readMemory(v, `t:${run.phases.dream!.thread}`, ctx).text).toBe(`Nothing found for t:${run.phases.dream!.thread}.`);
    expect(v.own.usedIn(note!)).not.toContain(journal!.id);
    v.close();
  });

  it("keeps an item out of every thread but one started from it", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "I'm thinking about the garden.", "{user} is planning the garden");
    s.script({ wake: [call("raise", { text: "Ask about the moonlit tomato idea" }), call("write_wake", { text: `The garden is in motion. ${words(420)}` })] });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    const [item] = v.own.listItems();
    expect(item).toMatchObject({ kind: "thought", text: "Ask about the moonlit tomato idea", run: run.id });

    // No other thread has the item in its context, and recall can't find it.
    const user = { id: s.ada.id, profile: s.ada.profile };
    const other = v.own.createThread({ interface: "web" });
    const plain = await memorySections(v, "what about the tomato idea?", { threadId: other.id, user, folders: [] });
    expect(JSON.stringify(plain)).not.toContain("Ask about the moonlit tomato idea");
    expect(plain.opening).toBeUndefined();
    // A thread started from it has it, and she opens with it.
    const chat = v.own.createThread({ interface: "web" });
    v.own.startItem(item!.id, chat.id);
    const opened = await memorySections(v, "", { threadId: chat.id, user, folders: [] });
    expect(opened.opening).toContain("Ask about the moonlit tomato idea");
    v.close();
  });

  it("creates p:about-user from notes, updates it, and keeps the user's own words, asking instead", async () => {
    const s = await setup();
    const v = s.view();
    const first = s.talk(v, "Please don't call me sweetie.", "{user} can't stand being called sweetie");
    s.script({ consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `{user} can't stand being called sweetie [${first.note}].` })] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    expect(v.own.get("p:about-user")!.text).toBe(`Ada can't stand being called sweetie [${first.note}].`);

    // Ada writes her own line on the page; then says something new.
    const owner = s.memory.openOwnerView(s.ada.id);
    const mine = "I'm a night owl, and I like it that way.";
    owner.general.edit("p:about-user", { text: `${mine}\n\n${owner.general.get("p:about-user", { raw: true })!.text}` }, `user:${s.ada.id}`);
    owner.close();
    const second = s.talk(v, "I've started getting up at 6.", "{user} gets up at 6 now");

    const results: string[] = [];
    s.script({
      consolidate: [
        call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `{user} is an early riser [${second.note}].` }),
        (c) => { results.push(said(c)); return call("raise", { text: "You wrote you're a night owl, but now you get up at 6. Which is it?", source: "p:about-user" }); },
        call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `${mine}\n\n{user} can't stand being called sweetie [${first.note}]. {user} gets up at 6 now [${second.note}].` }),
      ],
    });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(results[0]).toContain("has text a user wrote");
    const page = v.own.get("p:about-user")!;
    expect(page.text).toContain(mine);
    expect(page.text).toContain(`gets up at 6 now [${second.note}]`);
    expect(v.own.listItems().find((i) => i.kind === "question")).toMatchObject({ source: "p:about-user" });
    v.close();
  });

  it("writes only to private in private sleep, citing general; general sleep never opens private", async () => {
    const s = await setup();
    const g = s.view("general");
    const p = s.view("private");
    const general = s.talk(g, "I run a homelab.", "{user} runs a homelab");
    const secret = s.talk(p, "I'm seeing Dr. Okafor.", "{user} sees Dr. Okafor");
    const openSpy = vi.spyOn(s.memory, "openThreadView");

    s.script({ consolidate: [call("write_page", { slug: "health", title: "Health", summary: "private", text: `Therapy [${secret.note}], and the homelab helps [general/${general.note}].` })] });
    await s.sleep.run(s.ada.id, "private", "manual");
    expect(p.own.cameFrom("p:health")).toEqual([`general/${general.note}`, secret.note]);
    expect(g.own.get("p:health")).toBeUndefined();
    expect(g.own.sleepChanges("", new Date().toISOString())).toEqual({ notes: [], edited: [], pages: [], journal: [] });
    // Private sleep ran on the local model only.
    expect(s.cloud.requests).toHaveLength(0);

    openSpy.mockClear();
    s.script({ consolidate: [(c) => { expect(said(c)).not.toContain("Okafor"); return call("recall", { query: "Okafor" }); }, (c) => { expect(said(c).split("Okafor").length).toBe(2); return { text: "Done." }; }] });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(openSpy.mock.calls.map((c) => c[1])).toEqual(["general"]);
    // General sleep ran on the general column's model.
    expect(s.cloud.requests.length).toBeGreaterThan(0);
    g.close();
    p.close();
  });

  it("keeps out of the private page about the user what general's page already says, and tidies it when general's changes", async () => {
    const s = await setup();
    const g = s.view("general");
    const p = s.view("private");
    const homelab = s.talk(g, "I run a homelab.", "{user} runs a homelab");
    s.script({ consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `{user} runs a homelab [${homelab.note}].` })] });
    await s.sleep.run(s.ada.id, "general", "manual");

    // The private page repeats the homelab beside something private.
    const secret = s.talk(p, "I'm seeing Dr. Okafor.", "{user} sees Dr. Okafor");
    const prompts: string[] = [];
    s.script({
      consolidate: [
        (c) => { prompts.push(said(c)); return call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `{user} runs a homelab [general/${homelab.note}]. {user} sees Dr. Okafor [${secret.note}].` }); },
      ],
    });
    await s.sleep.run(s.ada.id, "private", "manual");
    expect(prompts[0]).toContain("General memory's page about Ada [general/p:about-user]");
    expect(prompts[0]).toContain("Ada runs a homelab");
    expect(prompts[0]).toContain("Drop anything it already says");

    // General's page changes; private sleep runs with nothing else new, and drops the repeat.
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.edit("p:about-user", { text: `${g.own.get("p:about-user", { raw: true })!.text} {user} likes jazz.` }, `user:${s.ada.id}`);
    owner.close();
    s.script({ consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "who {user} is", text: `{user} sees Dr. Okafor [${secret.note}].` })] });
    expect((await s.sleep.run(s.ada.id, "private", "manual")).status).toBe("complete");
    expect(p.own.get("p:about-user")!.text).toBe(`Ada sees Dr. Okafor [${secret.note}].`);
    // Nothing is left to tidy, so the next night has nothing to do.
    expect((await s.sleep.run(s.ada.id, "private", "manual")).skipReason).toBe("no-activity");
    // General never sees the private page.
    expect(g.own.get("p:about-user")!.text).not.toContain("Okafor");
    g.close();
    p.close();
  });

  it("waits for a plan out of usage, and runs once the user falls back", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Hello there.", "{user} said hello");
    const plan = s.models.addPlan(s.ada, { name: "chatgpt", plan: "chatgpt", credential: { access: "a", refresh: "r", expires: Date.now() + 3_600_000 } });
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream", { offeringId: s.models.addModel(s.ada, plan.id, { modelId: "gpt-5" }).id });
    s.models.reportPlanLimit(plan.id, Date.now() + 40 * 60_000);
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "skipped", skipReason: "plan-limit" });
    expect(s.sleep.planWaits(s.ada.id)).toEqual([{ pool: "general", endpointId: plan.id }]);
    // Still limited: the tick leaves it waiting.
    s.sleep.resumeWaiting();
    expect(s.sleep.planWaits(s.ada.id)).toHaveLength(1);
    // The user falls back, so the dream goes to the next model and the run goes ahead.
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream", [{ offeringId: s.models.addModel(s.ada, plan.id, { modelId: "gpt-5.1" }).id }, s.cloudRef]);
    expect(s.models.fallBackFromLimit(plan.id)).toBe(true);
    s.script({});
    s.sleep.resumeWaiting();
    expect(s.sleep.planWaits(s.ada.id)).toEqual([]);
    await vi.waitFor(() => expect(v.own.listSleepRuns(5)[0]).toMatchObject({ status: "complete" }), { timeout: 20_000 });
    v.close();
  });

  it("forgets a deleted user: what waited for them goes, and a run for them does nothing", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Hello there.", "{user} said hello");
    const plan = s.models.addPlan(s.ada, { name: "chatgpt", plan: "chatgpt", credential: { access: "a", refresh: "r", expires: Date.now() + 3_600_000 } });
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream", { offeringId: s.models.addModel(s.ada, plan.id, { modelId: "gpt-5" }).id });
    s.models.reportPlanLimit(plan.id, Date.now() + 40 * 60_000);
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ skipReason: "plan-limit" });
    s.sleep.forget(s.ada.id);
    expect(s.sleep.planWaits(s.ada.id)).toEqual([]);
    v.close();
    const logged = s.logs.length;
    expect(await s.sleep.run("no-such-user", "general", "scheduled")).toMatchObject({ status: "skipped", id: "" });
    expect(s.logs).toHaveLength(logged);
  });

  it("skips when the endpoint is offline without moving the watermark, and resumes a partial run", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Hello there.", "{user} said hello");
    const dead = s.models.addEndpoint(s.ada, { name: "dead", kind: "cloud", baseUrl: await deadUrl() });
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream", { offeringId: s.models.addModel(s.ada, dead.id, { modelId: "m" }).id });
    const skipped = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(skipped).toMatchObject({ status: "skipped", skipReason: "endpoint-down", phases: {} });
    expect(v.own.watermark()).toBeUndefined();
    expect(await s.sleep.check(s.ada.id, "general")).toMatchObject({ skip: "endpoint-down" });

    // The endpoint is back, but drops during the dream: consolidate stays done.
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream");
    s.script({ dream: [{ status: 500 }] });
    const partial = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(partial.status).toBe("partial");
    expect(partial.phases.consolidate?.done).toBe(true);
    expect(partial.phases.dream?.done).toBe(false);
    expect(v.own.watermark()).toBe(partial.until);

    // Next time it carries on from the dream, as the same run.
    const seen = s.script({ dream: [call("write_journal", { text: "A quiet night." })], wake: [call("write_wake", { text: words(400) })] });
    const resumed = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(resumed).toMatchObject({ id: partial.id, status: "complete" });
    expect(resumed.phases.consolidate).toEqual(partial.phases.consolidate);
    expect(seen.consolidate).toHaveLength(0);
    await expect(s.sleep.check(s.ada.id, "general")).resolves.toMatchObject({ skip: "no-activity" });
    v.close();
  });

  it("gives each pool its own schedule", async () => {
    const s = await setup();
    expect([s.sleep.mode(s.ada.id, "general"), s.sleep.mode(s.ada.id, "private")]).toEqual(["scheduled", "scheduled"]);
    s.sleep.setMode(s.ada.id, "general", "manual");
    s.sleep.setFallback(s.ada.id, "private", false);
    expect([s.sleep.mode(s.ada.id, "general"), s.sleep.mode(s.ada.id, "private")]).toEqual(["manual", "scheduled"]);
    expect([s.sleep.fallback(s.ada.id, "general"), s.sleep.fallback(s.ada.id, "private")]).toEqual([true, false]);
    expect(s.sleep.time(s.ada.id, "private")).toBeUndefined();
    s.sleep.setTime(s.ada.id, "private", "02:30");
    expect([s.sleep.time(s.ada.id, "general"), s.sleep.time(s.ada.id, "private")]).toEqual([undefined, "02:30"]);
    expect(() => s.sleep.setTime(s.ada.id, "private", "2:30")).toThrow();
    s.sleep.setTime(s.ada.id, "private", null);
    expect(s.sleep.time(s.ada.id, "private")).toBeUndefined();
  });

  it("with Fallback off, skips a night whose phase's first model is away rather than use the next", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Hello there.", "{user} said hello");
    const dead = s.models.addEndpoint(s.ada, { name: "dead", kind: "cloud", baseUrl: await deadUrl() });
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream", [{ offeringId: s.models.addModel(s.ada, dead.id, { modelId: "m" }).id }, s.cloudRef]);
    expect(s.sleep.fallback(s.ada.id, "general")).toBe(true);
    s.sleep.setFallback(s.ada.id, "general", false);
    expect(s.sleep.fallback(s.ada.id, "general")).toBe(false);
    expect(s.sleep.fallback(s.ada.id, "private")).toBe(true);
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "skipped", skipReason: "endpoint-down" });
    expect(v.own.watermark()).toBeUndefined();
    // On, the next model in the list sleeps.
    s.sleep.setFallback(s.ada.id, "general", true);
    s.script({});
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    v.close();
  });

  it("never sleeps unlogged threads or entries written after the run began", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Logged and ordinary.", "{user} said something ordinary");
    const hidden = v.own.createThread({ interface: "web", unlogged: true });
    v.own.appendEntry(hidden.id, { piId: "u1", role: "user", data: {}, text: "UNLOGGED-MARKER" });
    const later = v.own.createThread({ interface: "web" });
    const future = new Date(Date.now() + 60_000).toISOString();
    v.own.appendEntry(later.id, { piId: "f1", role: "user", data: {}, text: "LATER-MARKER" }, future);
    let instruction = "";
    s.script({ consolidate: [(c) => { instruction = said(c); return { text: "Done." }; }] });
    const run = await s.sleep.run(s.ada.id, "general", "manual");
    expect(instruction).not.toContain(hidden.id);
    expect(instruction).not.toContain(later.id);
    // The later entry waits for the next sleep.
    expect(v.own.sleepMaterial(v.own.watermark(), new Date(Date.now() + 120_000).toISOString()).threads.map((t) => t.id)).toEqual([later.id]);
    expect(run.until < future).toBe(true);
    // An entry written at the very millisecond the watermark names is slept next time.
    v.own.appendEntry(later.id, { piId: "f2", role: "user", data: {}, text: "EDGE" }, run.until);
    expect(v.own.sleepMaterial(v.own.watermark(), future).threads.map((t) => t.id)).toEqual([later.id]);
    v.close();
  });

  it("never shows a local-only thread's words to general sleep, in its material or through recall and read_memory", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Ordinary zebra talk.", "{user} likes zebras");
    const quiet = s.talk(v, "The zebra diagnosis came back.", "{user} got a zebra diagnosis");
    s.models.setLocalOnly(s.ada.id, "general", quiet.thread, true);
    const seen = s.script({ consolidate: [call("recall", { query: "zebra" }), call("read_memory", { id: quiet.entry }), call("read_memory", { id: quiet.note })] });
    await s.sleep.run(s.ada.id, "general", "manual");
    const all = [...seen.consolidate, ...seen.dream, ...seen.wake].map(said).join("\n");
    expect(all).toContain("likes zebras");
    expect(all).not.toMatch(/diagnosis/);
    v.close();
  });

  it("makes a normal user's dream proposal a draft in their own user.db", async () => {
    const s = await setup();
    const sam = await s.users.createUser("sam", "pw2", profile("Sam"), { admin: false });
    await s.users.authenticate("sam", "pw2");
    const gpu = s.models.addEndpoint(sam, { name: "gpu", kind: "local", baseUrl: s.local.baseUrl });
    s.models.setColumnTask(sam.id, "general", "chat", { offeringId: (await s.models.discover(sam, gpu.id))[0]!.id });
    const v = s.view("general", sam.id);
    s.talk(v, "Tell me about friendship.", "{user} asked about friendship");
    s.script({ dream: [call("propose_persona", { path: "persona_topics/friends.md", text: "Friends are chosen family.", reason: "a dream about Sam" })] });
    await s.sleep.run(sam.id, "general", "manual");
    expect(s.proposals.drafts(sam.id)).toEqual([expect.objectContaining({ text: "Friends are chosen family.", author: "sleep" })]);
    expect(s.persona.proposals()).toEqual([]);
    expect(v.own.listItems()).toEqual([expect.objectContaining({ kind: "persona", source: expect.stringMatching(/^draft:\d+$/) })]);
    v.close();
  });

  it("respells renamed files first, as sleep, and lists them in the night's changes even when the night is otherwise skipped", async () => {
    const s = await setup();
    const v = s.view();
    const said = s.talk(v, "The cat photo is uploads/cat.png.", "{user}'s cat photo is /workspace/uploads/cat.png");
    s.script({});
    expect(await s.sleep.run(s.ada.id, "general", "manual")).toMatchObject({ status: "complete" });
    v.own.recordRename([{ thread: said.thread, swaps: [{ from: "/workspace/uploads/cat.png", to: "/workspace/uploads/tabby.png" }] }]);
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run).toMatchObject({ status: "skipped", skipReason: "no-activity" });
    expect(v.own.get(said.note!)?.text).toContain("/workspace/uploads/tabby.png");
    expect(v.own.revisions(said.note!).at(-1)?.author).toBe("sleep");
    // The skipped run began before its renamed-files step, so its changes name the note.
    expect(run.startedAt < run.finishedAt!).toBe(true);
    expect(v.own.sleepChanges(run.startedAt, run.finishedAt!).edited).toEqual([said.note]);
    expect(s.logs.join("\n")).not.toContain("tabby");
    v.close();
  });

  it("records no-activity and no-key skips, and logs no text", async () => {
    const s = await setup();
    const v = s.view();
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "skipped", skipReason: "no-activity" });
    v.close();

    s.keyring.lockUser(s.ada.id);
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "skipped", skipReason: "no-key" });
    await s.users.authenticate("ada", "pw");
    // Recorded once the key is back.
    const marker = "ZEBRA-MARKER-7";
    const again = s.view();
    s.talk(again, `My secret word is ${marker}.`, `{user}'s secret word is ${marker}`);
    s.script({ consolidate: [call("write_page", { slug: "secret", title: marker, summary: marker, text: `${marker} [${again.own.search(marker, { kinds: ["note"] })[0]!.id}]` })] });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(again.own.listSleepRuns().map((r) => [r.status, r.skipReason])).toEqual([["complete", undefined], ["skipped", "no-key"], ["skipped", "no-activity"]]);
    expect(s.logs.length).toBeGreaterThan(0);
    expect(s.logs.join("\n")).not.toContain(marker);
    again.close();
  });

  it("records a night missed without the key, even after a restart, and sleeps it once the key is back", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Something.", "{user} said something");
    s.script({});
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "complete" });
    s.talk(v, "Something else.", "{user} said something else");
    v.close();
    // The night came while the key was away and lyricad restarted, so nothing holds the skip.
    s.keyring.lockUser(s.ada.id);
    await new Promise((r) => setTimeout(r, 2));
    const night = new Date().toISOString();
    await s.users.authenticate("ada", "pw");
    s.script({});
    await s.sleep.catchUp(s.ada.id, () => night);
    const again = s.view();
    expect(again.own.listSleepRuns().map((r) => [r.status, r.skipReason])).toEqual([["complete", undefined], ["skipped", "no-key"], ["complete", undefined]]);
    expect(again.own.listSleepRuns()[1]!.startedAt).toBe(night);
    // Slept since that night: nothing more.
    await s.sleep.catchUp(s.ada.id, () => night);
    expect(again.own.listSleepRuns()).toHaveLength(3);
    again.close();
  });

  it("stops at Lock, or past a phase's limit, and marks the run partial", async () => {
    const s = await setup({ turns: 2 });
    const v = s.view();
    s.talk(v, "Something.", "{user} said something");
    s.script({ consolidate: [call("recall", { query: "a" }), call("recall", { query: "b" }), call("recall", { query: "c" })] });
    const limited = await s.sleep.run(s.ada.id, "general", "manual");
    expect(limited).toMatchObject({ status: "partial", phases: { consolidate: { done: false, limit: "turns" } } });
    expect(v.own.watermark()).toBeUndefined();

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    s.script({ consolidate: [() => { release(); return call("recall", { query: "x" }); }] });
    const running = s.sleep.run(s.ada.id, "general", "manual");
    await held;
    await s.sleep.stop(s.ada.id);
    expect((await running).status).toBe("partial");
    v.close();
  });
});

describe("consolidation that keeps to its job", () => {
  it("sizes a phase's token budget by its model's context window, and records the limit it stopped at", async () => {
    // The cloud model's window is 128,000: four windows is far more than a phase uses here.
    const roomy = await setup({ tokens: 1 });
    roomy.talk(roomy.view(), "Something.", "{user} said something");
    roomy.script({ consolidate: [call("recall", { query: "a" })] });
    expect((await roomy.sleep.run(roomy.ada.id, "general", "manual")).status).toBe("complete");

    const tight = await setup({ tokens: 1, windows: 0 });
    tight.talk(tight.view(), "Something.", "{user} said something");
    tight.script({ consolidate: [call("recall", { query: "a" })] });
    expect(await tight.sleep.run(tight.ada.id, "general", "manual")).toMatchObject({ status: "partial", phases: { consolidate: { done: false, limit: "tokens" } } });
    expect(tight.logs).toContain("sleep general consolidate stopped at its tokens limit");
  });

  it("writes {user} only for the person's whole name, never a date or someone sharing their first name", () => {
    expect(asUserToken("May Lin moved the review to May 3rd; May Chen agreed.", "May Lin")).toBe("{user} moved the review to May 3rd; May Chen agreed.");
  });

  it("lets a newer note supersede an older one, flags the pages citing it, and never supersedes the user's own note", async () => {
    const s = await setup();
    const v = s.view();
    const old = s.talk(v, "Claude merges our pull requests.", "Claude merges the pull requests");
    v.own.putPage({ slug: "workflow", title: "Workflow", summary: "how work merges", text: `Claude merges [${old.note}].` }, "sleep");
    const owner = s.memory.openOwnerView(s.ada.id);
    const mine = owner.general.addNotes([{ text: "Reviews happen on Fridays" }], { author: `user:${s.ada.id}` })[0]!;
    owner.close();
    await new Promise((r) => setTimeout(r, 2));
    const newer = s.talk(v, "Since this week I merge my own pull requests.", "{user} now merges pull requests after review");
    const seen = s.script({
      consolidate: [
        (c) => { expect(said(c)).toContain("the newer one holds"); return call("supersede", { notes: [old.note], by: newer.note }); },
        call("supersede", { notes: [mine], by: newer.note }),
        call("write_page", { slug: "workflow", title: "Workflow", summary: "how work merges", text: `Claude merges [${old.note}].` }),
        call("write_page", { slug: "workflow", title: "Workflow", summary: "how work merges", text: `{user} merges after review [${newer.note}].` }),
      ],
    });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // Replaced, still readable and citable; the page citing it came up for a rewrite, and the rewrite cleared it.
    expect(v.own.get(old.note!)).toMatchObject({ supersededBy: newer.note });
    // Folding deletes nothing, so it leaves no tombstone: the entry can still be noted.
    expect(v.own.isTombstoned(old.note!) || v.own.isTombstoned(old.entry)).toBe(false);
    expect(said(seen.consolidate[1]!)).toContain("Rewrite [p:workflow] from current notes");
    expect(said(seen.consolidate[2]!)).toContain("was added by a user: raise a question instead");
    expect(v.own.get(mine)!.supersededBy).toBeUndefined();
    // A page cites the note that replaced one, never the replaced note.
    expect(said(seen.consolidate[3]!)).toContain(`[${old.note}] was superseded by [${newer.note}]: cite the current note instead`);
    expect(v.own.cameFrom("p:workflow")).toEqual([newer.note]);
    expect(v.own.get("p:workflow")).toMatchObject({ flagged: false });
    v.close();
  });

  it("rewrites a page resting on a forgotten thread without ever seeing its old text, so what the thread said is gone", async () => {
    const s = await setup();
    const v = s.view();
    const cat = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso");
    const lab = s.talk(v, "My homelab has three nodes now.", "{user}'s homelab has three nodes");
    s.script({ consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "homelab, and the cat Miso", text: `Three nodes [${lab.note}]. The cat is called Miso [${cat.note}].` })],
      wake: [call("write_wake", { text: `Miso the cat is on my mind. ${words(420)}` })] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");

    v.own.forgetThread(cat.thread, "lyrica");
    expect(v.own.get(cat.note!)).toBeUndefined();
    // Until the rewrite the page stays in use as it was.
    const chat = v.own.createThread({ interface: "web" });
    expect((await memorySections(v, "hello", { threadId: chat.id, user: { id: s.ada.id, profile: s.ada.profile }, folders: [] })).about).toContain("Miso");

    const seen = s.script({
      consolidate: [
        call("read_memory", { id: "p:about-user" }),
        call("read_memory", { id: "general/p:about-user" }),
        call("recall", { query: "what the cat is called" }),
        call("write_page", { slug: "about-user", title: "About {user}", summary: "homelab", text: `Three nodes [${lab.note}].` }),
        call("read_memory", { id: "p:about-user" }),
      ],
    });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // Nothing any phase was sent holds what the thread said: not her context, the page index, read_memory, recall or the old WAKE.
    for (const c of [...seen.consolidate, ...seen.dream, ...seen.wake]) expect(said(c)).not.toContain("Miso");
    expect(seen.wake.length).toBeGreaterThan(0);
    expect(said(seen.wake[0]!)).not.toContain("Last WAKE");
    // She is told what the page still rests on, and writes it again from that.
    expect(said(seen.consolidate[0]!)).toContain(`- [p:about-user]: [${lab.note}]`);
    expect(said(seen.consolidate[0]!)).not.toContain(cat.note!);
    expect(said(seen.consolidate[1]!)).toContain("Nothing found for p:about-user");
    // Once written again it is hers to read.
    expect(said(seen.consolidate.at(-1)!)).toContain(`Three nodes [${lab.note}].`);
    expect(v.own.get("p:about-user")).toMatchObject({ text: `Three nodes [${lab.note}].`, flagged: false });
    expect(v.own.revisions("p:about-user")).toHaveLength(1);
    v.close();
  });

  it("keeps the old WAKE from sleep when a forgotten thread left no tombstone, only a page that cited its entry", async () => {
    const s = await setup();
    const v = s.view();
    const cat = s.talk(v, "My cat is called Miso.");
    const lab = s.talk(v, "My homelab has three nodes now.", "{user}'s homelab has three nodes");
    s.script({
      consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "homelab, and a cat", text: `Three nodes [${lab.note}]. The cat is called Miso [${cat.entry}].` })],
      wake: [call("write_wake", { text: `Miso the cat is on my mind. ${words(420)}` })],
    });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    v.own.forgetThread(cat.thread, "lyrica");
    expect(v.own.isTombstoned(cat.entry)).toBe(false);

    const seen = s.script({ consolidate: [call("write_page", { slug: "about-user", title: "About {user}", summary: "homelab", text: `Three nodes [${lab.note}].` })] });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // The page is written again before the wake phase starts, and the old WAKE still stays out of it.
    for (const c of [...seen.consolidate, ...seen.dream, ...seen.wake]) expect(said(c)).not.toContain("Miso");
    expect(said(seen.wake[0]!)).not.toContain("Last WAKE");
    v.close();
  });

  it("keeps what each dream read, so forgetting a thread takes the dreams that read it, a private pool's at its next sleep", async () => {
    const s = await setup();
    const v = s.view();
    const lab = s.talk(v, "My homelab has three nodes now.", "{user}'s homelab has three nodes");
    s.script({ dream: [call("read_memory", { id: lab.note! }), call("write_journal", { text: "Racks of humming machines." })] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const cat = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso");
    s.script({ dream: [call("read_memory", { id: cat.entry }), call("write_journal", { text: "A cat called Miso walked through." })] });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // A private dream reads the general note.
    const pv = s.view("private");
    s.talk(pv, "I like tea.", "{user} likes tea");
    s.script({ dream: [call("read_memory", { id: `general/${cat.note}` }), call("write_journal", { text: "Miso, asleep on the tea towels." })] });
    expect((await s.sleep.run(s.ada.id, "private", "manual")).status).toBe("complete");
    expect(pv.own.listJournal()).toHaveLength(1);

    v.own.forgetThread(cat.thread, "lyrica");
    expect(v.own.listJournal().map((j) => j.text)).toEqual([expect.stringContaining("humming machines")]);
    // General never opens the private pool: its dream goes when private next sleeps, before any phase runs.
    expect(pv.own.listJournal()).toHaveLength(1);
    s.talk(pv, "And coffee.", "{user} likes coffee too");
    const seen = s.script({});
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "private", "manual")).status).toBe("complete");
    expect(pv.own.listJournal().map((j) => j.text).join()).not.toContain("Miso");
    for (const c of [...seen.consolidate, ...seen.dream, ...seen.wake]) expect(said(c)).not.toContain("Miso");
    pv.close();
    v.close();
  });

  it("removes a page with nothing left behind it, and keeps general's page resting on deleted memory from private sleep", async () => {
    const s = await setup();
    const v = s.view();
    const cat = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso");
    s.script({ consolidate: [
      call("write_page", { slug: "about-user", title: "About {user}", summary: "the cat Miso", text: `The cat is called Miso [${cat.note}].` }),
      call("write_page", { slug: "pets", title: "Pets", summary: "the cat Miso", text: `One cat, Miso [${cat.note}].` }),
    ] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.edit("p:about-user", { text: `I prefer short answers [${cat.note}].` }, `user:${s.ada.id}`);
    owner.close();
    const chat = v.own.createThread({ interface: "web", project: true, title: "Garden app" });
    v.own.setProjectInstructions(chat.id, "Use SQLite.", "lyrica");
    v.own.putPage({ slug: projectSlug(chat.id), title: "Garden app", summary: "the cat Miso", text: `Miso sits on the seedlings [${cat.note}].` }, "sleep");
    v.own.forgetThread(cat.thread, "lyrica");

    // Private sleep reads general memory: its page about the user is kept from it while it rests on what was deleted.
    const pv = s.view("private");
    s.talk(pv, "I like tea.", "{user} likes tea");
    const priv = s.script({});
    expect((await s.sleep.run(s.ada.id, "private", "manual")).status).toBe("complete");
    for (const c of [...priv.consolidate, ...priv.dream, ...priv.wake]) expect(said(c)).not.toContain("Miso");
    pv.close();

    const seen = s.script({});
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // Nothing else stood behind the pets page, so plain code removed it; the other waits, kept from her, to be written again.
    expect(v.own.get("p:pets")).toBeUndefined();
    // A project's page keeps the person's instructions, and loses only what she wrote.
    expect(v.own.get(`p:${projectSlug(chat.id)}`)).toMatchObject({ text: "", summary: "", instructions: "Use SQLite.", flagged: false });
    expect(said(seen.consolidate[0]!)).toContain("- [p:about-user]: nothing else\\n  Ada wrote this on it, and it stays word for word:\\nI prefer short answers");
    expect(said(seen.consolidate[0]!)).not.toContain("p:pets");
    for (const c of seen.consolidate) expect(said(c)).not.toContain("Miso");
    v.close();
  });

  it("writes WAKE from the last one beside the notes written since, never from its own context", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Can you finish the jump-to-latest button?", "The jump-to-latest button is open and hers to finish");
    s.script({ wake: [call("write_wake", { text: `The jump-to-latest button is still open. ${words(420)}` })] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const lastWake = v.own.get("wake")!.text;
    await new Promise((r) => setTimeout(r, 2));
    const done = s.talk(v, "The jump-to-latest button merged.", "The jump-to-latest button merged");
    const seen = s.script({ wake: [call("write_wake", { text: `The button is done. ${words(420)}` })] });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const prompt = said(seen.wake[0]!);
    expect(prompt).toContain("It is a draft, not a source");
    expect(prompt).toContain(`[${done.note}]`);
    // The old WAKE comes once, in the instruction, not again as what she woke up with.
    expect(prompt.split(lastWake.slice(0, 40)).length).toBe(2);
    v.close();
  });

  it("writes pages before reading conversations, reads only so many, keeps no near-copies, and writes {user} for the name", async () => {
    const s = await setup();
    const v = s.view();
    const { note, entry } = s.talk(v, "I take my tea without sugar.", "{user} takes tea without sugar");
    const reads = Array.from({ length: 13 }, (_, i) => call("recall", { query: `q${i}` }));
    const seen = s.script({
      consolidate: [
        call("read_memory", { id: entry }),
        (c) => { expect(said(c)).toContain("Write the pages first"); return call("write_page", { slug: "about-user", title: "About Ada", summary: "who Ada is", text: `Ada takes tea without sugar [${note}].` }); },
        call("remember", { notes: [{ text: `Ada takes her tea without sugar [${entry}]` }, { text: `Ada drinks it at four [${entry}]` }] }),
        ...reads,
      ],
    });
    // Sleep takes notes made before it starts (created_at < until): one made in the same millisecond waits for the next run.
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // The page and the new note say {user}, which shows as her name; the near-copy wasn't saved again.
    expect(v.own.get("p:about-user", { raw: true })!.text).not.toContain("Ada");
    expect(v.own.get("p:about-user")!.text).toBe(`Ada takes tea without sugar [${note}].`);
    const notes = v.own.usedIn(entry).filter((id) => id.startsWith("n:"));
    expect(notes).toHaveLength(2);
    expect(said(seen.consolidate[3]!)).toContain(`Already noted, so not saved again: [${note}]`);
    // Twelve reads of conversation after the page, then a refusal.
    expect(said(seen.consolidate.at(-1)!)).toContain("enough: write what you have");
    v.close();
  });

  it("writes {user} for the name in the journal, WAKE and what she raises, and shows the name", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "I'm thinking about the garden.", "{user} is planning the garden");
    s.script({
      dream: [call("write_journal", { text: "Ada and I walked the garden." })],
      wake: [call("raise", { text: "Ada owes me a decision on the beds" }), call("write_wake", { text: `Ada is planning the garden. ${words(400)}` })],
    });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const journal = v.own.listJournal(1)[0]!;
    expect(v.own.get(journal.id, { raw: true })!.text).not.toContain("Ada");
    expect(journal.text).toContain("Ada and I walked the garden.");
    expect(v.own.get("wake", { raw: true })!.text).not.toContain("Ada");
    expect(v.own.getWake()).toMatch(/^Ada is planning the garden\./);
    expect(v.own.listItems().map((i) => i.text)).toEqual(["Ada owes me a decision on the beds"]);
    v.close();
  });
});

describe("keeping notes tidy", () => {
  it("folds word-for-word copies before consolidating, shows near-copies and tags, and archives notes a page absorbed until the night is undone", async () => {
    const s = await setup();
    const v = s.view();
    const first = s.talk(v, "I like green tea.", "{user} likes green tea");
    await new Promise((r) => setTimeout(r, 2));
    const copy = s.talk(v, "Green tea, as I said.", "{user} likes green tea");
    const near = s.talk(v, "Really, green tea.", "{user} really likes green tea");
    const tagged = s.talk(v, "Reviews matter.", "{user} wants UI reviewed");
    v.own.edit(tagged.note!, { about: ["UI review"] }, "lyrica");
    const seen = s.script({
      consolidate: [
        (c) => {
          const prompt = said(c);
          // The older copy is folded into the newer one by code, so she never sees it; the near copy she judges.
          expect(prompt).not.toContain(first.note!);
          expect(prompt).toContain("Notes that read much the same");
          expect(prompt).toContain(`[${copy.note}], [${near.note}]`);
          expect(prompt).toContain("Tags in use");
          expect(prompt).toContain("UI review");
          return call("write_page", { slug: "tea", title: "Tea", summary: "tea", text: `Green tea [${copy.entry}].` });
        },
        call("write_page", { slug: "tea", title: "Tea", summary: "tea", text: `Green tea, really [${copy.note}].` }),
        call("archive_notes", { notes: [copy.note], page: "p:tea" }),
        call("archive_notes", { notes: [near.note], page: "p:tea" }),
      ],
    });
    await new Promise((r) => setTimeout(r, 2));
    const night = await s.sleep.run(s.ada.id, "general", "manual");
    expect(night.status).toBe("complete");
    // A page resting only on a conversation is refused: notes keep its sources.
    expect(said(seen.consolidate[1]!)).toContain("a page rests on notes");
    expect(said(seen.consolidate[3]!)).toContain("Archived 1 note into p:tea");
    expect(said(seen.consolidate[4]!)).toContain(`p:tea doesn't cite ${near.note}`);
    expect(v.own.get(first.note!)!.supersededBy).toBe(copy.note);
    // Archived, she reads it by ID but recall finds the page.
    expect(v.own.get(copy.note!)!.archived).toBe(true);
    expect(v.own.search("green tea", { kinds: ["note", "page"] }).map((h) => h.id)).not.toContain(copy.note);
    expect(v.own.search("green tea", { kinds: ["note", "page"] }).map((h) => h.id)).toContain("p:tea");
    expect(s.logs.join("\n")).toContain("folded 1 word-for-word copies");

    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.undoSleepRun(night.id, `user:${s.ada.id}`);
    owner.close();
    expect(v.own.get(copy.note!)!.archived).toBe(false);
    expect(v.own.get(first.note!)!.supersededBy).toBeUndefined();

    // A page that stops citing a note it absorbed gives it back.
    const run = v.own.startSleepRun("manual", new Date().toISOString());
    v.own.putPage({ slug: "tea", title: "Tea", summary: "tea", text: `Green tea [${copy.note}].` }, "sleep");
    v.own.archiveAbsorbed([copy.note!], "p:tea", run);
    expect(() => v.own.archiveAbsorbed([tagged.note!], "p:tea", run)).toThrow("doesn't cite");
    v.own.putPage({ slug: "tea", title: "Tea", summary: "tea", text: `Really green tea [${near.note}].` }, "sleep");
    expect(v.own.get(copy.note!)!.archived).toBe(false);
    v.close();
  });
});

describe("project pages", () => {
  /** A project chat with one thread, where Ada says something and Lyrica notes it. */
  const project = (v: PoolView, said: string, note: string, opts: { unlogged?: boolean } = {}) => {
    const chat = v.own.createThread({ interface: "web", project: true, goal: "Ship the garden app", title: "Garden app", unlogged: opts.unlogged });
    const thread = v.own.createThread({ interface: "web", parent: chat.id, child: true });
    const e = v.own.appendEntry(thread.id, { piId: `p${Math.random()}`, role: "user", data: {}, text: said });
    const [n] = opts.unlogged ? [] : v.own.addNotes([{ text: note, source: e }], { author: "lyrica", thread: thread.id });
    return { chat: chat.id, thread: thread.id, note: n, slug: projectSlug(chat.id) };
  };

  it("keeps each project's page from that night's project notes, citing them, and the next thread of the project starts with it", async () => {
    const s = await setup();
    const v = s.view();
    vi.useFakeTimers({ toFake: ["Date"] });
    const p = project(v, "Let's use SQLite, not Postgres.", "{user} decided the garden app uses SQLite, not Postgres");
    // Sleep covers material strictly before its cutoff, including on a fast test host.
    vi.advanceTimersByTime(1);
    let instruction = "";
    s.script({
      consolidate: [
        (c) => { instruction = said(c); return call("write_page", { slug: p.slug, title: "Garden app", summary: "the garden app project", text: `Decided: SQLite, not Postgres [${p.note}].` }); },
      ],
    });
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    expect(instruction).toContain(`Page: ${p.slug} (create it)`);
    expect(instruction).toContain(`Notes: [${p.note}]`);
    expect(instruction).toContain("Ship the garden app");
    const later = v.own.createThread({ interface: "web", parent: p.chat, child: true });
    expect(v.own.pageForProject(later.id)?.text).toBe(`Decided: SQLite, not Postgres [${p.note}].`);
    expect(v.own.cameFrom(`p:${p.slug}`)).toEqual([p.note]);
    // Folded into the page, the note stays a note.
    expect(v.own.get(p.note!)).toBeDefined();
    v.close();
  });

  it("keeps Ada's instructions on a project's page word for word, and still rewrites its own part after she edits them", async () => {
    const s = await setup();
    const v = s.view();
    const p = project(v, "Write the changelog in German.", "{user} wants the garden app's changelog in German");
    const instruct = (text: string) => {
      const owner = s.memory.openOwnerView(s.ada.id);
      owner.general.setProjectInstructions(p.chat, text, `user:${s.ada.id}`);
      owner.close();
    };
    instruct("Always measure in metric.");
    s.script({ consolidate: [call("write_page", { slug: p.slug, title: "Garden app", summary: "the garden app project", text: `Changelog in German [${p.note}].` })] });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(v.own.get(`p:${p.slug}`)).toMatchObject({ instructions: "Always measure in metric.", text: `Changelog in German [${p.note}].` });

    // Ada changes her instructions; the next night sleep rewrites its own part as before.
    instruct("Always measure in metric. Prices in euros.");
    const later = s.talk(v, "Ship on the 1st.", "{user} ships the garden app on the 1st");
    const results: string[] = [];
    s.script({
      consolidate: [
        call("write_page", { slug: p.slug, title: "Garden app", summary: "the garden app project", text: `Changelog in German [${p.note}]. Ships on the 1st [${later.note}].` }),
        (c) => { results.push(said(c)); return { text: "Done." }; },
      ],
    });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(results[0]).toContain(`Wrote p:${p.slug}`);
    expect(v.own.get(`p:${p.slug}`)).toMatchObject({
      instructions: "Always measure in metric. Prices in euros.",
      text: `Changelog in German [${p.note}]. Ships on the 1st [${later.note}].`,
    });
    v.close();
  });

  it("shows a project chat's look at its threads as a pointer, never as the person's words", async () => {
    const s = await setup();
    const v = s.view();
    const p = project(v, "Let's use SQLite, not Postgres.", "{user} decided the garden app uses SQLite, not Postgres");
    const before = v.own.lastUserMessage();
    v.own.appendEntry(p.chat, { piId: "look", role: "user", data: {}, text: `${WATCHING_MARK}In [t:${p.thread}]:\n- The person wrote: "Let's use SQLite, not Postgres."` });
    // Not the person talking, and not something recall finds.
    expect(v.own.lastUserMessage()).toEqual(before);
    expect(v.own.search("SQLite Postgres").map((h) => h.id).some((id) => id.startsWith(`e:${p.chat}#`))).toBe(false);
    const read: string[] = [];
    s.script({
      consolidate: [
        call("read_memory", { id: `t:${p.chat}` }),
        (c) => { read.push(said(c)); return { text: "Done." }; },
      ],
    });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(read[0]).toContain(`watching threads: a look at [t:${p.thread}]`);
    expect(read[0]).not.toContain("The person wrote");
    v.close();
  });

  it("writes a private project's page only in private sleep, and none for an unlogged project", async () => {
    const s = await setup();
    const g = s.view("general");
    const pv = s.view("private");
    const secret = project(pv, "The surprise party is on the 12th.", "{user} planned the surprise party for the 12th");
    const quiet = project(g, "Nothing to keep.", "", { unlogged: true });
    s.talk(g, "Something ordinary.", "{user} said something ordinary");

    const general: string[] = [];
    s.script({
      consolidate: [
        (c) => { general.push(said(c)); return call("write_page", { slug: secret.slug, title: "Party", summary: "x", text: `The 12th [${secret.note}].` }); },
        (c) => { general.push(said(c)); return call("write_page", { slug: quiet.slug, title: "Quiet", summary: "x", text: "Something [n:20261011-00000000]." }); },
        (c) => { general.push(said(c)); return { text: "Done." }; },
      ],
    });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(general[0]).not.toContain(secret.chat);
    expect(general[0]).not.toContain(quiet.chat);
    expect(general[1]).toContain("there's no such project here");
    expect(general[2]).toContain("isn't logged in memory");
    expect(g.own.get(`p:${secret.slug}`)).toBeUndefined();
    expect(g.own.get(`p:${quiet.slug}`)).toBeUndefined();

    s.script({ consolidate: [call("write_page", { slug: secret.slug, title: "Party", summary: "the party", text: `The 12th [${secret.note}].` })] });
    await s.sleep.run(s.ada.id, "private", "scheduled");
    expect(pv.own.get(`p:${secret.slug}`)!.text).toBe(`The 12th [${secret.note}].`);
    expect(s.cloud.requests.filter((r) => JSON.stringify(r).includes("surprise party"))).toHaveLength(0);
    g.close();
    pv.close();
  });

  it("keeps an unlogged project chat's title and goal out of sleep, even when its threads are logged", async () => {
    const s = await setup();
    const v = s.view();
    const p = project(v, "We pick the paint on Friday.", "{user} picks the paint on Friday");
    v.own.setUnlogged(p.chat, true);
    let instruction = "";
    s.script({ consolidate: [(c) => { instruction = said(c); return { text: "Done." }; }] });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    // The thread itself is still slept, as an ordinary thread.
    expect(instruction).toContain(`t:${p.thread}`);
    expect(instruction).not.toContain(p.chat);
    expect(instruction).not.toContain("Ship the garden app");
    expect(instruction).not.toContain(p.slug);
    v.close();
  });
});

describe("undoing a night, and a line for tonight", () => {
  const tick = () => new Promise((r) => setTimeout(r, 2));

  it("takes the newest night back: its notes, pages, dream and WAKE go back to before it, and the next sleep covers its time again", async () => {
    const s = await setup();
    const v = s.view();
    const first = s.talk(v, "My homelab has three nodes.", "{user}'s homelab has three nodes");
    s.script({
      consolidate: [call("write_page", { slug: "homelab", title: "Homelab", summary: "the homelab", text: `Three nodes [${first.note}].` })],
      dream: [call("write_journal", { text: "Humming racks." })],
      wake: [call("write_wake", { text: `First morning. ${words(400)}` })],
    });
    const night1 = await s.sleep.run(s.ada.id, "general", "manual");
    expect(night1.status).toBe("complete");
    await tick();

    const later = s.talk(v, "Now it's four nodes, and I want a NAS next.", "{user}'s homelab has four nodes");
    s.script({
      consolidate: [
        call("remember", { notes: [{ text: `{user} wants a NAS next [${later.entry}]` }] }),
        (c) => {
          const nas = /Saved (n:[\w-]+)/.exec(said(c))![1]!;
          return call("write_page", { slug: "plans", title: "Plans", summary: "what's next", text: `A NAS [${nas}].` });
        },
        call("supersede", { notes: [first.note], by: later.note }),
        call("write_page", { slug: "homelab", title: "Homelab", summary: "the homelab", text: `Four nodes [${later.note}].` }),
        call("raise", { text: "Which NAS are you thinking of?" }),
      ],
      dream: [call("write_journal", { text: "A dream of disks." })],
      wake: [call("write_wake", { text: `Second morning. ${words(400)}` })],
    });
    const night2 = await s.sleep.run(s.ada.id, "general", "manual");
    expect(night2.status).toBe("complete");
    const nas = v.own.notesSince(night2.startedAt).find((n) => n.origin === "sleep")!.id;
    expect(v.own.get(first.note!)!.supersededBy).toBe(later.note);
    expect(v.own.listItems()).toHaveLength(1);

    const owner = s.memory.openOwnerView(s.ada.id);
    // Only the newest night can go.
    expect(owner.general.sleepUndoBlock(night1.id)).toBe("Only the newest night can be undone.");
    expect(owner.general.undoableRun()!.id).toBe(night2.id);
    owner.general.undoSleepRun(night2.id, `user:${s.ada.id}`);
    owner.close();

    // What the night made is gone without a tombstone; what it changed is back, with no revision of its own.
    expect(v.own.get(nas)).toBeUndefined();
    expect(v.own.isFree(nas)).toBe(true);
    expect(v.own.get("p:plans")).toBeUndefined();
    expect(v.own.get("p:homelab")!.text).toBe(`Three nodes [${first.note}].`);
    expect(v.own.revisions("p:homelab")).toHaveLength(1);
    expect(v.own.cameFrom("p:homelab")).toEqual([first.note]);
    expect(v.own.get(first.note!)!.supersededBy).toBeUndefined();
    expect(v.own.get(later.note!)).toBeDefined();
    expect(v.own.listJournal().map((j) => j.text)).toEqual([expect.stringContaining("Humming racks.")]);
    expect(v.own.get("wake")!.text.startsWith("First morning.")).toBe(true);
    expect(v.own.search("NAS", { kinds: ["note", "page"] })).toEqual([]);
    expect(v.own.listItems()).toEqual([]);
    expect(v.own.getSleepRun(night2.id)).toMatchObject({ status: "skipped", skipReason: "undone" });
    // The watermark goes back, so the next sleep covers the undone night's conversation again; the night before can go now.
    expect(v.own.watermark()).toBe(night1.until);
    expect(v.own.sleepMaterial(v.own.watermark(), new Date().toISOString()).threads.map((t) => t.id)).toContain(later.thread);
    expect(v.own.undoableRun()!.id).toBe(night1.id);
    v.close();
  });

  it("refuses when someone changed what the night wrote, naming it, and while she's still asleep", async () => {
    const s = await setup();
    const v = s.view();
    const t = s.talk(v, "The garden has tomatoes.", "{user} grows tomatoes");
    s.script({ consolidate: [call("write_page", { slug: "garden", title: "Garden", summary: "the garden", text: `Tomatoes [${t.note}].` })] });
    const night = await s.sleep.run(s.ada.id, "general", "manual");
    await tick();
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.edit("p:garden", { text: `Tomatoes and beans [${t.note}].` }, `user:${s.ada.id}`);
    expect(owner.general.sleepUndoBlock(night.id)).toBe("p:garden changed after that night: restore it from its History instead.");
    expect(() => owner.general.undoSleepRun(night.id, `user:${s.ada.id}`)).toThrow("p:garden changed after that night");
    expect(owner.general.get("p:garden")!.text).toBe(`Tomatoes and beans [${t.note}].`);
    // A running night can't be undone at all.
    const running = owner.general.startSleepRun("manual", new Date().toISOString());
    expect(owner.general.undoableRun()).toBeUndefined();
    expect(owner.general.sleepUndoBlock(running)).toBe("She's still asleep.");
    owner.close();
    v.close();
  });

  it("puts the person's line into that pool's dream only, sleeps for it alone, and clears it once she has dreamed", async () => {
    const s = await setup();
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.setSleepFocus("  the trip to   Lisbon ", `user:${s.ada.id}`);
    owner.private.setSleepFocus("the letter I haven't sent", `user:${s.ada.id}`);
    expect(() => owner.general.setSleepFocus("x".repeat(301), `user:${s.ada.id}`)).toThrow("at most 300 characters");
    expect(owner.general.sleepFocus()!.text).toBe("the trip to Lisbon");
    owner.close();
    const v = s.view();
    let consolidate = "";
    let dream = "";
    s.script({
      consolidate: [(c) => { consolidate = said(c); return { text: "Done." }; }],
      dream: [(c) => { dream = said(c); return call("write_journal", { text: "Tiled streets." }); }],
    });
    // Nothing else is new: the line alone is reason to sleep.
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    expect(dream).toContain("left you something to think about tonight");
    expect(dream).toContain("the trip to Lisbon");
    expect(dream).not.toContain("letter");
    expect(consolidate).not.toContain("Lisbon");
    expect(v.own.sleepFocus()).toBeUndefined();
    const p = s.view("private");
    expect(p.own.sleepFocus()!.text).toBe("the letter I haven't sent");
    p.close();
    v.close();
  });
});
