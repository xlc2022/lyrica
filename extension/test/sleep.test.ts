import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Memory, PersonaProposals, PersonaStore, projectSlug, readView, scopeOf, WATCHING_MARK, type Pool, type PoolView } from "@lyrica/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deadUrl, type ChatRequest, type Reply } from "../../core/test/fake-openai.ts";
import { lineOn, profile, withModels } from "../../core/test/helpers.ts";
import { memorySections, Sleep, type SleepLimits } from "../src/index.ts";
import { WORDS_ONLY } from "../src/memory.ts";
import { fakeEmbed } from "../../core/test/fake-embed.ts";
import { asUserToken } from "../src/sleep.ts";

// Sleep against scripted fake model servers. Each phase is told apart by the
// tools it is offered; each step of a phase answers the next model call.

const SEED = fileURLToPath(new URL("../../persona", import.meta.url));
const dirs: string[] = [];
afterEach(() => { vi.useRealTimers(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Phase = "tidy" | "dream" | "wake";
type Step = Reply | ((chat: ChatRequest) => Reply);
type Script = Partial<Record<Phase, Step[]>>;

const phaseOf = (c: ChatRequest): Phase | undefined => {
  const tools = (c.tools ?? []).map((t) => t.function.name);
  return tools.includes("merge_lines") ? "tidy" : tools.includes("write_journal") ? "dream" : tools.includes("write_wake") ? "wake" : undefined;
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
    const at: Record<Phase, number> = { tidy: 0, dream: 0, wake: 0 };
    const seen: Record<Phase, ChatRequest[]> = { tidy: [], dream: [], wake: [] };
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
  /** A conversation in which Ada says something and the agent saves a line of it (`note`) on the page `page`. */
  const talk = (v: PoolView, said: string, note?: string, page = "Notes") => {
    const t = v.own.createThread({ interface: "web" });
    const e = v.own.appendEntry(t.id, { piId: `p${Math.random()}`, role: "user", data: {}, text: said });
    v.own.appendEntry(t.id, { piId: `p${Math.random()}`, role: "assistant", data: {}, text: "I see." });
    const n = note ? lineOn(v.own, page, note, { thread: t.id, entry: e }) : undefined;
    return { thread: t.id, entry: e, note: n };
  };
  return { ...m, memory, persona, proposals, sleep, logs, script, view, talk };
}

describe("a night's sleep", () => {
  it("searches memory by meaning with the pool's Embeddings model, as a conversation does", async () => {
    const s = await setup();
    const server = await fakeEmbed();
    const ep = s.models.addEndpoint(s.ada, { name: "embed", kind: "local", baseUrl: server.baseUrl });
    const found = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "general", "embedding", [{ offeringId: s.models.setCapabilities(s.ada, found[0]!.id, { embedding: true }).id }]);
    const v = s.view();
    s.talk(v, "We went to the old railway station.", "{user} likes the old railway station", "Trips");
    let result = "";
    s.script({
      tidy: [call("recall", { query: "locomotive" }), (c) => { result = said(c); return { text: "Done." }; }],
    });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(server.heard.flatMap((h) => h.input)).toContainEqual(expect.stringContaining("locomotive"));
    expect(result).toContain("likes the old railway station");
    expect(result).not.toContain(WORDS_ONLY.slice(0, 40));
    v.close();
  });

  it("tidies lines on their pages, dreams for the person alone, and writes WAKE last, which the next thread outside a project wakes up with", async () => {
    const s = await setup();
    const v = s.view();
    const { note, thread, entry } = s.talk(v, "My homelab has three nodes now, and a NAS is next.", "{user}'s homelab has three nodes", "Homelab");
    const wake = `I'm waking up thinking about the homelab. ${words(450)}`;
    const results: string[] = [];
    const seen = s.script({
      tidy: [
        (c) => {
          // The changed page comes with its lines, and the conversation by its ID.
          expect(said(c)).toContain(`[p:homelab] \\"Homelab\\": About Homelab`);
          expect(said(c)).toContain(`- [${note}] Ada's homelab has three nodes`);
          expect(said(c)).toContain(`[t:${thread}]`);
          return call("read_memory", { id: `t:${thread}` });
        },
        call("remember", { lines: [{ page: "p:homelab", text: "Ada wants a NAS next", source: entry }] }),
        (c) => { results.push(said(c)); return call("write_page", { page: "p:homelab", summary: "{user}'s homelab and what is planned for it" }); },
      ],
      dream: [call("write_journal", { text: "I dreamt of racks of humming machines." })],
      wake: [call("write_wake", { text: wake })],
    });

    const run = await s.sleep.run(s.ada.id, "general", "manual");
    expect(run).toMatchObject({ status: "complete", reason: "manual" });
    expect(Object.keys(run.phases)).toEqual(["tidy", "dream", "wake"]);
    expect(seen.tidy.length).toBeGreaterThan(0);

    const page = v.own.get("p:homelab")!;
    expect(page).toMatchObject({ summary: "Ada's homelab and what is planned for it", text: "- Ada's homelab has three nodes\n- Ada wants a NAS next" });
    // Sleep's line cites the message it came from, and says {user} for the name.
    const added = page.lines![1]!;
    expect(added).toMatchObject({ origin: "sleep", sources: [entry], user: false });
    expect(v.own.get(added.id, { raw: true })!.text).not.toContain("Ada");
    expect(results[0]).toContain(`Saved [${added.id}] on [p:homelab].`);
    const [journal] = v.own.listJournal();
    expect(journal!.text).toBe("I dreamt of racks of humming machines.");
    // WAKE last: after the lines and the dream.
    const at = (id: string) => v.own.revisions(id).at(-1)!.createdAt;
    expect(at("wake") >= at(journal!.id) && at(journal!.id) >= at(added.id)).toBe(true);
    expect(Object.values(run.phases).map((p) => v.own.getThread(p!.thread)!.interface)).toEqual(["sleep", "sleep", "sleep"]);
    expect(v.own.sleepChanges(run.startedAt, run.finishedAt!)).toMatchObject({ lines: [added.id], edited: [], pages: ["p:homelab"], wake });

    // The next new thread wakes up with WAKE and the time since they last talked.
    const next = v.own.createThread({ interface: "web" });
    const sections = await memorySections(v, "hello", { threadId: next.id, user: { id: s.ada.id, profile: s.ada.profile }, recall: true });
    expect(sections.wake).toBe(wake);
    expect(sections.lastTalk).toBeInstanceOf(Date);
    expect(v.own.watermark()).toBe(run.until);
    v.close();
  });

  it("forgets its phase threads after 36 hours, keeping what they wrote, and recall never finds a deleted line in them", async () => {
    const s = await setup();
    const v = s.view();
    const { note } = s.talk(v, "My bike is a garnet tourer.", "{user} rides a garnet tourer");
    s.script({
      tidy: [call("read_memory", { id: note! }), call("raise", { text: "Ask about the tourer" })],
    });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    const threads = Object.values(run.phases).map((p) => p!.thread);
    // The line's text is in Tidy's transcript, but deleted, nothing finds it there.
    expect(JSON.stringify(v.own.loadEntries(threads[0]!))).toContain("garnet");
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(note!, `user:${s.ada.id}`);
    owner.close();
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

  it("keeps the dream apart: nothing recalls or reads it, it raises nothing, and a question reaches only a thread started from it", async () => {
    const s = await setup();
    const v = s.view();
    const t = s.talk(v, "I'm thinking about the garden.", "{user} is planning the garden", "Garden");
    const seen = s.script({
      tidy: [
        call("raise", { text: "Ask which beds come first", source: "p:garden" }),
        // The same subject again keeps the one item.
        call("raise", { text: "Ask which beds come first", source: "p:garden" }),
      ],
      dream: [
        (c) => { expect((c.tools ?? []).map((x) => x.function.name).sort()).toEqual(["propose_persona", "read_memory", "recall", "write_journal"]); return call("read_memory", { id: t.note! }); },
        call("write_journal", { text: "Moonlit tomatoes climbing a ladder." }),
      ],
      wake: [
        call("recall", { query: "moonlit tomatoes ladder" }),
        (c) => call("read_memory", { id: v.own.listJournal(1)[0]!.id, _: said(c).length }),
        call("write_wake", { text: `The garden is in motion. ${words(420)}` }),
      ],
    });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    const [journal] = v.own.listJournal(1);
    expect(journal!.text).toContain("Moonlit tomatoes");

    // The wake phase never saw the dream: not in recall, not by reading it, not from the dream's thread.
    expect(seen.wake.length).toBeGreaterThan(2);
    for (const c of seen.wake) expect(said(c)).not.toMatch(/Moonlit tomatoes|ladder\./);
    expect(v.own.search("moonlit tomatoes ladder")).toEqual([]);
    expect(readView(scopeOf(v, t.thread), journal!.id)).toBeUndefined();
    expect(readView(scopeOf(v, t.thread), `t:${run.phases.dream!.thread}`)).toBeUndefined();
    const [item] = v.own.listItems();
    expect(v.own.listItems()).toHaveLength(1);
    expect(item).toMatchObject({ kind: "question", text: "Ask which beds come first", run: run.id, source: "p:garden" });
    // No other thread has the item in its context.
    const user = { id: s.ada.id, profile: s.ada.profile };
    const other = v.own.createThread({ interface: "web" });
    const plain = await memorySections(v, "which beds come first?", { threadId: other.id, user, recall: true });
    expect(plain.opening).toBeUndefined();
    // A thread started from it has it, and the agent opens with it.
    const chat = v.own.createThread({ interface: "web" });
    v.own.startItem(item!.id, chat.id);
    const opening = async () => (await memorySections(v, "", { threadId: chat.id, user, recall: true })).opening;
    expect(await opening()).toContain("Ask which beds come first");
    // An aborted reply raised nothing yet; once the agent has answered, it isn't told to open the conversation again.
    v.own.appendEntry(chat.id, { piId: "aborted", role: "assistant", data: {}, text: "" });
    expect(await opening()).toContain("Ask which beds come first");
    v.own.appendEntry(chat.id, { piId: "opened", role: "assistant", data: {}, text: "Which beds come first?" });
    expect(await opening()).toBeUndefined();
    // The dream is kept with what it read, so it goes when that does, and so does the question about the page left empty.
    expect(v.own.dreamReads("").map((d) => d.id)).toContain(t.note);
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(t.note!, `user:${s.ada.id}`);
    expect(owner.general.listJournal()).toEqual([]);
    expect(owner.general.listItems({ includeDismissed: true })).toEqual([]);
    owner.close();
    v.close();
  });

  it("keeps the page about the user current, and the user's own lines as they are, asking instead", async () => {
    const s = await setup();
    const v = s.view();
    const first = s.talk(v, "Please don't call me sweetie.");
    const made: string[] = [];
    s.script({ tidy: [
      (c) => { expect(said(c)).toContain("Keep p:about-user, the page about Ada"); return call("remember", { lines: [{ page: "About the user", text: "Ada can't stand being called sweetie", source: first.entry }] }); },
      (c) => { made.push(said(c)); return call("write_page", { title: "About Ada", summary: "who Ada is" }); },
      (c) => { made.push(said(c)); return call("remember", { lines: [{ page: "p:about-user", text: "Ada can't stand being called sweetie", source: `[${first.entry}]` }] }); },
    ] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    // A new page needs its summary; the page titled for the user is the page about the user.
    expect(made[0]).toContain("to make it, give its summary too");
    expect(made[1]).toContain("Made [p:about-user].");
    expect(v.own.get("p:about-user")).toMatchObject({ title: "About Ada", text: "- Ada can't stand being called sweetie" });
    expect(v.own.get("p:about-user", { raw: true })!.title).not.toContain("Ada");

    // The user writes a line on the page; then says something that contradicts it.
    const owner = s.memory.openOwnerView(s.ada.id);
    const mine = "I'm a night owl, and I like it that way.";
    owner.general.edit("p:about-user", { text: `- ${mine}\n${owner.general.get("p:about-user", { raw: true })!.text}` }, `user:${s.ada.id}`);
    const own = owner.general.get("p:about-user")!.lines![0]!;
    owner.close();
    const second = s.talk(v, "I've started getting up at 6.");
    const results: string[] = [];
    s.script({
      tidy: [
        (c) => { expect(said(c)).toContain(`- [${own.id}] (Ada's) ${mine}`); return call("remember", { lines: [{ page: "p:about-user", text: "{user} is an early riser", source: second.entry, replaces: own.id }] }); },
        (c) => { results.push(said(c)); return call("merge_lines", { lines: [own.id, v.own.get("p:about-user")!.lines![1]!.id], text: "{user} gets up at 6" }); },
        (c) => { results.push(said(c)); return call("raise", { text: "You wrote you're a night owl, but now you get up at 6. Which is it?", source: "p:about-user" }); },
        call("remember", { lines: [{ page: "p:about-user", text: "{user} gets up at 6 now", source: second.entry }] }),
      ],
    });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(results[0]).toContain("is a user's line");
    expect(results[1]).toContain("a user's line");
    expect(v.own.get("p:about-user")!.lines!.map((l) => l.text)).toEqual([mine, "Ada can't stand being called sweetie", "Ada gets up at 6 now"]);
    expect(v.own.listItems().find((i) => i.kind === "question")).toMatchObject({ source: "p:about-user" });
    v.close();
  });

  it("writes only to private in private sleep, reading general; general sleep never opens private", async () => {
    const s = await setup();
    const g = s.view("general");
    const p = s.view("private");
    g.own.createPage({ slug: "about-user", title: "About {user}", summary: "who {user} is" }, "lyrica");
    const general = s.talk(g, "I run a homelab.", "{user} runs a homelab", "About Ada");
    const secret = s.talk(p, "I'm seeing Dr. Okafor.");
    const openSpy = vi.spyOn(s.memory, "openThreadView");

    const prompts: string[] = [];
    s.script({ tidy: [
      (c) => { prompts.push(said(c)); return call("read_memory", { id: `general/${general.note}` }); },
      (c) => { prompts.push(said(c)); return call("remember", { lines: [{ page: "Health", summary: "{user}'s health", text: `Ada sees Dr. Okafor; the homelab helps [general/${general.note}]`, source: secret.entry }] }); },
      // General memory isn't this sleep's to write: its lines and messages are no source or target here.
      call("remember", { lines: [{ page: "Health", text: "Ada runs a homelab", source: `general/${general.entry}` }, { page: "general/p:about-user", text: "Ada sees a doctor", source: secret.entry }] }),
      (c) => { prompts.push(said(c)); return { text: "Done." }; },
    ] });
    await s.sleep.run(s.ada.id, "private", "manual");
    // Every private conversation reads general's page about the user, so the private one holds only the rest.
    expect(prompts[0]).toContain("your p:about-user holds only what that one doesn't say");
    expect(prompts[1]).toContain("Ada runs a homelab");
    expect(prompts[2]).toMatch(/isn't a message here[\s\S]*there is no page general\/p:about-user here/);
    const line = p.own.get("p:health")!.lines![0]!;
    expect(p.own.get("p:health")!.lines).toHaveLength(1);
    expect(p.own.cameFrom(line.id).sort()).toEqual([secret.entry, `general/${general.note}`].sort());
    expect(g.own.get("p:health")).toBeUndefined();
    expect(g.own.get("p:about-user")!.lines).toHaveLength(1);
    expect(g.own.sleepChanges("", new Date().toISOString())).toEqual({ lines: [], edited: [], pages: [], journal: [] });
    // Private sleep ran on the local model only.
    expect(s.cloud.requests).toHaveLength(0);

    openSpy.mockClear();
    s.script({ tidy: [(c) => { expect(said(c)).not.toContain("Okafor"); return call("recall", { query: "Okafor" }); }, (c) => { expect(said(c).split("Okafor").length).toBe(2); return call("read_memory", { id: `private/${line.id}` }); }, (c) => { expect(said(c)).toContain("Nothing found for private/"); return { text: "Done." }; }] });
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(openSpy.mock.calls.map((c) => c[1])).toEqual(["general"]);
    // General sleep ran on the general column's model.
    expect(s.cloud.requests.length).toBeGreaterThan(0);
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

    // The endpoint is back, but drops during the dream: Tidy stays done.
    s.models.setColumnTask(s.ada.id, "general", "sleep.dream");
    s.script({ dream: [{ status: 500 }] });
    const partial = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(partial.status).toBe("partial");
    expect(partial.phases.tidy?.done).toBe(true);
    expect(partial.phases.dream?.done).toBe(false);
    expect(partial.phases.dream?.error).toContain("500");
    expect(v.own.watermark()).toBe(partial.until);

    // Next time it carries on from the dream, as the same run.
    const seen = s.script({ dream: [call("write_journal", { text: "A quiet night." })], wake: [call("write_wake", { text: words(400) })] });
    const resumed = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(resumed).toMatchObject({ id: partial.id, status: "complete" });
    expect(resumed.phases.tidy).toEqual(partial.phases.tidy);
    expect(seen.tidy).toHaveLength(0);
    await expect(s.sleep.check(s.ada.id, "general")).resolves.toMatchObject({ skip: "no-activity" });
    v.close();
  });

  it("says why a run stopped or was skipped: no dream written, or no model it may use", async () => {
    const s = await setup();
    const v = s.view();
    const { thread } = s.talk(v, "Hello there.", "{user} said hello");
    s.script({ dream: [{ text: "I had a lovely night." }] });
    const partial = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(partial).toMatchObject({ status: "partial", phases: { dream: { done: false, error: "The model ended without writing a dream." } } });
    // A server's error can quote what it was sent, so it goes once memory is deleted.
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.forgetThread(thread, `user:${s.ada.id}`);
    owner.close();
    expect(v.own.listSleepRuns(1)[0]!.phases.dream).toEqual({ thread: partial.phases.dream!.thread, done: false });
    s.talk(v, "Hello again.", "{user} said hello twice");
    for (const task of ["sleep.tidy", "sleep.dream", "sleep.wake"] as const) s.models.setColumnTask(s.ada.id, "general", task, []);
    s.models.setColumnTask(s.ada.id, "general", "chat", []);
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "skipped", skipReason: "no-model" });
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
    s.script({ tidy: [(c) => { instruction = said(c); return { text: "Done." }; }] });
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
    const seen = s.script({ tidy: [call("recall", { query: "zebra" }), call("read_memory", { id: quiet.entry }), call("read_memory", { id: quiet.note }), call("remember", { lines: [{ page: "p:notes", text: "From the quiet thread", source: quiet.entry }] })] });
    await s.sleep.run(s.ada.id, "general", "manual");
    const all = [...seen.tidy, ...seen.dream, ...seen.wake].map(said).join("\n");
    expect(all).toContain("likes zebras");
    expect(all).not.toMatch(/diagnosis/);
    v.close();
  });

  it("ends a session of general sleep before its next request once a thread goes local-only, and never shows that thread again", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Ordinary zebra talk.", "{user} likes zebras");
    const quiet = s.talk(v, "The zebra diagnosis came back.", "{user} got a zebra diagnosis");
    const first = s.script({ tidy: [() => {
      s.models.setLocalOnly(s.ada.id, "general", quiet.thread, true);
      return call("read_memory", { id: quiet.entry });
    }] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("partial");
    expect([first.tidy.length, first.dream.length, first.wake.length]).toEqual([1, 0, 0]);
    // The next sleep does the night again, without that thread.
    const next = s.script({});
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const all = [...next.tidy, ...next.dream, ...next.wake].map(said).join("\n");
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
    // Its page counts as changed too, as any other edit of a line makes it.
    expect(v.own.get("p:notes")!.updatedAt).toBe(v.own.get(said.note!)!.updatedAt);
    // The skipped run began before its renamed-files step, so its changes name the line.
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
    s.script({ tidy: [call("remember", { lines: [{ page: marker, summary: marker, text: `${marker} again`, source: again.own.lastEntry(again.own.listThreads()[0]!.id, ["user"])!.id }] })] });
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
    // A run stopped on an earlier night and finished on this one: this night wasn't missed, though the run began before it.
    const later = new Date(Date.now() + 1).toISOString();
    await new Promise((r) => setTimeout(r, 5));
    again.own.updateSleepRun(again.own.listSleepRuns()[0]!.id, { status: "complete", finished: true });
    await s.sleep.catchUp(s.ada.id, () => later);
    expect(again.own.listSleepRuns()).toHaveLength(3);
    again.close();
  });

  it("stops at Lock, or past a phase's limit, and marks the run partial", async () => {
    const s = await setup({ turns: 2 });
    const v = s.view();
    s.talk(v, "Something.", "{user} said something");
    s.script({ tidy: [call("recall", { query: "a" }), call("recall", { query: "b" }), call("recall", { query: "c" })] });
    const limited = await s.sleep.run(s.ada.id, "general", "manual");
    expect(limited).toMatchObject({ status: "partial", phases: { tidy: { done: false, limit: "turns" } } });
    expect(v.own.watermark()).toBeUndefined();

    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    s.script({ tidy: [() => { release(); return call("recall", { query: "x" }); }] });
    const running = s.sleep.run(s.ada.id, "general", "manual");
    await held;
    await s.sleep.stop(s.ada.id);
    expect((await running).status).toBe("partial");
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
    // A private dream reads the general line.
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
    for (const c of [...seen.tidy, ...seen.dream, ...seen.wake]) expect(said(c)).not.toContain("Miso");
    pv.close();
    v.close();
  });

  it("takes a dream with any line of a page it opened, and keeps it when sleep only moves or folds what it read", async () => {
    const s = await setup();
    const v = s.view(), pv = s.view("private");
    const tick = () => new Promise((r) => setTimeout(r, 2));
    const user = `user:${s.ada.id}` as const;
    const owner = s.memory.openOwnerView(s.ada.id);
    const dream = async (pool: Pool, id: string, tidy: Step[] = []) => {
      s.talk(pool === "general" ? v : pv, "Something new.");
      s.script({ tidy, dream: [call("read_memory", { id }), call("write_journal", { text: `A dream of ${id}.` })] });
      await tick();
      const run = await s.sleep.run(s.ada.id, pool, "manual");
      expect(run.status).toBe("complete");
      return run;
    };
    const dreams = (at: PoolView) => at.own.listJournal().map((j) => j.text);

    // The page is asked for, and a line on it deleted.
    const cat = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso", "Pets");
    s.talk(v, "And a dog.", "{user} has a dog", "Pets");
    await dream("general", "p:pets");
    owner.general.deleteLine(cat.note!, user);
    expect(dreams(v)).toEqual([]);

    // Tidy moves the only line off a page both pools' dreams read: nothing was deleted, so the dreams stay and the night can be undone.
    const plan = s.talk(v, "I want a NAS.", "{user} wants a NAS", "Plans");
    await dream("general", "p:plans");
    await dream("private", "general/p:plans");
    const moved = await dream("general", "p:pets", [call("move_lines", { lines: [plan.note], page: "p:pets" })]);
    expect(v.own.get("p:plans")).toBeUndefined();
    expect(dreams(v)).toHaveLength(2);
    expect(owner.general.sleepUndoBlock(moved.id)).toBeUndefined();

    // Then folds another line into it: the dreams that read that line, and a question about it, go when the kept line does.
    const disks = s.talk(v, "It needs disks.", "{user} needs disks", "Pets").note!;
    await dream("private", `general/${disks}`);
    const fold = [call("raise", { text: "Which disks?", source: disks }), call("merge_lines", { lines: [plan.note, disks], text: "{user} wants a NAS with disks" })];
    const folded = await dream("general", disks, fold);
    expect(v.own.get(disks)).toBeUndefined();
    owner.general.undoSleepRun(folded.id, user);
    expect(v.own.get(disks)).toBeDefined();
    await dream("general", "p:nothing", fold);
    await dream("private", "p:nothing");
    expect(dreams(pv)).toHaveLength(3);
    expect(v.own.listItems()).toHaveLength(1);
    owner.general.deleteLine(plan.note!, user);
    expect(v.own.listItems()).toEqual([]);
    expect(dreams(v)).toEqual(["A dream of p:nothing."]);
    await dream("private", "general/p:pets");
    expect(dreams(pv)).toEqual(["A dream of general/p:pets.", "A dream of p:nothing."]);
    owner.close();
    v.close();
    pv.close();
  });

  it("rewrites WAKE after a thread or turns it came from were deleted, with nothing said since", async () => {
    const s = await setup();
    const v = s.view();
    const job = s.talk(v, "I'm quitting my job.", "{user} is quitting their job", "Work");
    const tea = s.talk(v, "I like tea.");
    const night = async () => { await new Promise((r) => setTimeout(r, 2)); return s.sleep.run(s.ada.id, "general", "scheduled"); };
    s.script({
      tidy: [call("raise", { text: "Will you still quit your job?", source: job.entry })],
      wake: [call("write_wake", { text: `Ada is quitting. ${words(420)}` })],
    });
    expect((await night()).status).toBe("complete");
    expect((await night()).skipReason).toBe("no-activity");
    v.own.forgetThread(job.thread, "lyrica");
    expect(v.own.listItems()).toEqual([]);
    const seen = s.script({ wake: [call("write_wake", { text: `A quiet morning. ${words(420)}` })] });
    expect((await night()).status).toBe("complete");
    expect([seen.dream.length, v.own.getWake()!.startsWith("A quiet morning.")]).toEqual([0, true]);
    v.own.truncateThread(tea.thread, 1, "lyrica");
    s.script({ wake: [call("write_wake", { text: `A quieter morning. ${words(420)}` })] });
    expect((await night()).status).toBe("complete");
    expect((await night()).skipReason).toBe("no-activity");
    v.close();
  });

  it("writes WAKE from the last one beside the lines written since, outside projects only, never from its own context", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Can you finish the jump-to-latest button?", "The jump-to-latest button is open", "Buttons");
    s.script({ wake: [call("write_wake", { text: `The jump-to-latest button is still open. ${words(420)}` })] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const lastWake = v.own.get("wake")!.text;
    await new Promise((r) => setTimeout(r, 2));
    const done = s.talk(v, "The jump-to-latest button merged.", "The jump-to-latest button merged", "Buttons");
    const project = v.own.createThread({ interface: "web", project: true, title: "Garden app" });
    const work = v.own.createThread({ interface: "web", parent: project.id, child: true });
    const e = v.own.appendEntry(work.id, { piId: "w1", role: "user", data: {}, text: "The seed table is SECRETSEEDS." });
    lineOn(v.own, "Seeds", "The seed table is SECRETSEEDS", { thread: work.id, entry: e });
    const seen = s.script({ wake: [call("recall", { query: "the seed table" }), call("write_wake", { text: `The button is done. ${words(420)}` })] });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    const prompt = said(seen.wake[0]!);
    expect(prompt).toContain("It is a draft, not a source");
    expect(prompt).toContain(`- [${done.note}] (p:buttons) The jump-to-latest button merged`);
    // The old WAKE comes once, in the instruction, not again as what the agent woke up with.
    expect(prompt.split(lastWake.slice(0, 40)).length).toBe(2);
    // A project's work stays in the project: Wake neither is shown it nor finds it.
    for (const c of seen.wake) expect(said(c)).not.toContain("SECRETSEEDS");
    // More new lines than fit: the newest are the ones shown.
    await new Promise((r) => setTimeout(r, 2));
    const t = s.talk(v, "A lot happened.");
    for (let i = 0; i < 160; i++) lineOn(v.own, `Log ${i % 4}`, `Event number ${i}.`, t);
    const more = s.script({});
    await s.sleep.run(s.ada.id, "general", "manual");
    expect(said(more.wake[0]!)).toContain("Event number 159.");
    expect(said(more.wake[0]!)).not.toContain("Event number 9.");
    v.close();
  });

  it("writes {user} for the name in the journal, WAKE and what is raised, and shows the name", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "I'm thinking about the garden.", "{user} is planning the garden");
    s.script({
      tidy: [call("raise", { text: "Ada owes me a decision on the beds" })],
      dream: [call("write_journal", { text: "Ada and I walked the garden." })],
      wake: [call("write_wake", { text: `Ada is planning the garden. ${words(400)}` })],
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

describe("sleep that costs less", () => {
  const system = (c: ChatRequest) => String(c.messages.find((m) => m.role === "system")?.content ?? "");
  const count = (text: string, part: string) => text.split(part).length - 1;

  it("shows Tidy the page about the user and the page index once, in its instruction, and no WAKE", async () => {
    const s = await setup();
    const v = s.view();
    const talked = s.talk(v, "I prefer tea to coffee.", "{user} prefers tea to coffee", "Drinks");
    v.own.aboutPage("lyrica");
    const about = v.own.addLine("p:about-user", "{user} is an early riser", { author: "lyrica", thread: talked.thread, sources: [talked.entry] });
    lineOn(v.own, "Garden", "{user} grows tomatoes");
    s.script({ wake: [call("write_wake", { text: `I remember the tomatoes. ${words(400)}` })] });
    expect(await s.sleep.run(s.ada.id, "general", "manual")).toMatchObject({ status: "complete" });
    // The next night: the garden page is untouched, so Tidy finds it in the page index.
    s.talk(v, "I'd like a herbal tea now and then.", "{user} likes herbal tea now and then", "Drinks");
    const seen = s.script({});
    expect(await s.sleep.run(s.ada.id, "general", "manual")).toMatchObject({ status: "complete" });
    const [first] = seen.tidy;
    expect(system(first!)).not.toMatch(/<wake>|<about>|<pages>/);
    expect(system(first!)).not.toContain("I remember the tomatoes");
    // Each once, with its line's ID, where Tidy can act on it.
    expect(count(said(first!), "Ada is an early riser")).toBe(1);
    expect(said(first!)).toContain(`- [${about}] Ada is an early riser`);
    expect(count(said(first!), "[p:garden] Garden")).toBe(1);
    // The dream and Wake still wake up as a conversation does.
    expect(system(seen.dream[0]!)).toContain("<about>");
    v.close();
  });

  it("dreams, writes WAKE and tidies the other scopes on a night one scope is too much for Tidy, which starts again there", async () => {
    const s = await setup({ turns: 3 });
    const v = s.view();
    const big = s.talk(v, "Something long.", "{user} said something");
    const chat = v.own.createThread({ interface: "web", project: true, title: "Garden app" });
    const inProject = v.own.createThread({ interface: "web", parent: chat.id, child: true });
    v.own.appendEntry(inProject.id, { piId: "p1", role: "user", data: {}, text: "Use SQLite." });
    const again = call("recall", { query: "a" });
    s.script({ tidy: [again, again, again] });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run).toMatchObject({ status: "partial", phases: { tidy: { done: false, limit: "turns", scopes: { [chat.id]: run.until } }, dream: { done: true }, wake: { done: true } } });
    expect(v.own.getWake()).toContain("word1");
    expect(v.own.watermark()).toBeUndefined();

    const seen = s.script({});
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    expect(seen.tidy.map(said)).toHaveLength(1);
    expect(said(seen.tidy[0]!)).toContain(`[t:${big.thread}]`);
    v.close();
  });

  it("after a Tidy stopped part way, tidies a finished scope again only for what is newer", async () => {
    const s = await setup();
    const v = s.view();
    const before = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso", "Pets");
    const chat = v.own.createThread({ interface: "web", project: true, title: "Garden app" });
    const inProject = v.own.createThread({ interface: "web", parent: chat.id, child: true });
    v.own.appendEntry(inProject.id, { piId: "p1", role: "user", data: {}, text: "Use SQLite." });
    // Outside projects finishes; the project's session fails.
    s.script({ tidy: [{ text: "Done." }, { status: 500 }] });
    const stopped = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(stopped).toMatchObject({ status: "partial", phases: { tidy: { done: false, scopes: { "": stopped.until } } } });
    expect(v.own.watermark()).toBeUndefined();

    const after = s.talk(v, "Miso likes boxes.", "{user}'s cat Miso likes boxes", "Pets");
    const seen = s.script({});
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    expect(seen.tidy.map(said).filter((t) => t.includes("for memory outside projects"))).toHaveLength(1);
    const outside = seen.tidy.map(said).find((t) => t.includes("for memory outside projects"))!;
    expect(outside).toContain(`[t:${after.thread}]`);
    expect(outside).not.toContain(`[t:${before.thread}]`);
    expect(seen.tidy.map(said).some((t) => t.includes(`[t:${inProject.id}]`))).toBe(true);
    expect(v.own.watermark()).toBe(run.until);
    v.close();
  });

  it("sleeps a new night whole after a run stopped past its Tidy, rather than finishing that run first and waiting a night", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "Hello there.", "{user} said hello");
    s.script({ dream: [{ status: 500 }] });
    const partial = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(partial).toMatchObject({ status: "partial", phases: { tidy: { done: true }, dream: { done: false } } });

    const next = s.talk(v, "We moved house.", "{user} moved house");
    const seen = s.script({});
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run).toMatchObject({ status: "complete" });
    expect(run.id).not.toBe(partial.id);
    expect(said(seen.tidy[0]!)).toContain(`[t:${next.thread}]`);
    expect(seen.dream.length).toBeGreaterThan(0);
    expect(v.own.watermark()).toBe(run.until);
    await expect(s.sleep.check(s.ada.id, "general")).resolves.toMatchObject({ skip: "no-activity" });
    v.close();
  });

  it("sleeps after the person deletes memory, so WAKE stops saying it, without a dream", async () => {
    const s = await setup();
    const v = s.view();
    const { note } = s.talk(v, "I'm planning a surprise for Sam.", "{user} is planning a surprise for Sam");
    s.script({ wake: [call("write_wake", { text: `The surprise for Sam is coming up. ${words(400)}` })] });
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "complete" });
    await expect(s.sleep.check(s.ada.id, "general")).resolves.toMatchObject({ skip: "no-activity" });

    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(note!, `user:${s.ada.id}`);
    owner.close();
    const seen = s.script({ wake: [call("write_wake", { text: `A quiet week. ${words(400)}` })] });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run).toMatchObject({ status: "complete" });
    expect(Object.keys(run.phases)).toEqual(["tidy", "wake"]);
    expect(seen.dream).toHaveLength(0);
    expect(v.own.getWake()).not.toContain("surprise");
    expect(v.own.watermark()).toBe(run.until);
    await expect(s.sleep.check(s.ada.id, "general")).resolves.toMatchObject({ skip: "no-activity" });
    v.close();
  });

  it("finishes a night after a deletion with its WAKE alone, and takes no empty WAKE or dream", async () => {
    const s = await setup();
    const v = s.view();
    const { note } = s.talk(v, "I'm planning a surprise for Sam.", "{user} is planning a surprise for Sam");
    s.script({ dream: [call("write_journal", { text: " " }), call("write_journal", { text: "A quiet night." })] });
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "complete" });
    expect(v.own.listJournal().map((j) => j.text)).toEqual(["A quiet night."]);
    const before = v.own.getWake();
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(note!, `user:${s.ada.id}`);
    owner.close();
    s.script({ wake: [call("write_wake", { text: " " })] });
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "partial" });
    expect(v.own.getWake()).toBe(before);
    const seen = s.script({});
    expect(await s.sleep.run(s.ada.id, "general", "scheduled")).toMatchObject({ status: "complete" });
    expect([seen.tidy.length, seen.dream.length]).toEqual([0, 0]);
    expect(seen.wake.length).toBeGreaterThan(0);
    v.close();
  });

  it("drops a pool's run that waits behind the one a Lock stops, so the unlock catches its night up", async () => {
    const s = await setup();
    const general = s.view(), priv = s.view("private");
    s.talk(priv, "A secret.", "{user} told a secret");
    s.script({});
    await s.sleep.run(s.ada.id, "private", "scheduled");
    s.talk(general, "Hello.", "{user} said hello");
    s.talk(priv, "Another secret.", "{user} told another secret");
    const night = new Date().toISOString();
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    s.script({ tidy: [() => { release(); return call("recall", { query: "x" }); }] });
    const running = s.sleep.run(s.ada.id, "general", "scheduled"), waiting = s.sleep.run(s.ada.id, "private", "scheduled");
    await held;
    await s.sleep.stop(s.ada.id);
    expect((await running).status).toBe("partial");
    expect((await waiting).status).toBe("skipped");
    expect(priv.own.listSleepRuns()).toHaveLength(1);
    s.script({});
    await s.sleep.catchUp(s.ada.id, () => night);
    expect(priv.own.listSleepRuns().map((r) => r.status)).toEqual(["complete", "skipped", "complete"]);
    general.close();
    priv.close();
  });

  it("sleeps different users side by side, and one user's pools one at a time", async () => {
    const s = await setup();
    const va = s.view();
    s.talk(va, "Hello.", "{user} said hello");
    const vp = s.view("private");
    s.talk(vp, "A secret.", "{user} told a secret");
    const journal = call("write_journal", { text: "A quiet night." });
    const wake = call("write_wake", { text: words(400) });
    s.script({ dream: [journal, { text: "Done." }, journal], wake: [wake, { text: "Done." }, wake] });
    const order: string[] = [];
    const general = s.sleep.run(s.ada.id, "general", "manual").then((r) => { order.push("ada/general"); return r; });
    const priv = s.sleep.run(s.ada.id, "private", "manual").then((r) => { order.push("ada/private"); return r; });
    // Ada's private waits for her general.
    expect(s.sleep.queued(s.ada.id)).toEqual(["general", "private"]);
    const other = await s.users.createUser("sam", "pw2", profile("Sam"), { admin: false });
    const sam = s.sleep.run(other.id, "general", "manual").then((r) => { order.push("sam/general"); return r; });
    expect((await general).status).toBe("complete");
    expect((await priv).status).toBe("complete");
    expect((await sam).status).toBe("skipped");
    // Sam's run wasn't held behind Ada's two.
    expect(order[0]).toBe("sam/general");
    expect(order.slice(1)).toEqual(["ada/general", "ada/private"]);
    va.close();
    vp.close();
  });
});

describe("Tidy that keeps to its job", () => {
  it("sizes a phase's token budget by its model's context window, and records the limit it stopped at", async () => {
    // The cloud model's window is 128,000: four windows is far more than a phase uses here.
    const roomy = await setup({ tokens: 1 });
    roomy.talk(roomy.view(), "Something.", "{user} said something");
    roomy.script({ tidy: [call("recall", { query: "a" })] });
    expect((await roomy.sleep.run(roomy.ada.id, "general", "manual")).status).toBe("complete");

    const tight = await setup({ tokens: 1, windows: 0 });
    tight.talk(tight.view(), "Something.", "{user} said something");
    tight.script({ tidy: [call("recall", { query: "a" })] });
    expect(await tight.sleep.run(tight.ada.id, "general", "manual")).toMatchObject({ status: "partial", phases: { tidy: { done: false, limit: "tokens" } } });
    expect(tight.logs).toContain("sleep general tidy stopped at its tokens limit");
  });

  it("writes {user} only for the person's whole name, never a date or someone sharing their first name", () => {
    expect(asUserToken("May Lin moved the review to May 3rd; May Chen agreed.", "May Lin")).toBe("{user} moved the review to May 3rd; May Chen agreed.");
    expect(asUserToken("Ren met René.", "Ren")).toBe("{user} met René.");
    expect(asUserToken("小明喜欢茶", "小明")).toBe("{user}喜欢茶");
  });

  it("hides an excluded source from sleep searches, thread windows and private reads of general memory", async () => {
    const s = await setup();
    const v = s.view();
    const a = s.talk(v, "The cedar cabin has a vermilion door.", "The door is vermilion", "Cabin");
    v.own.appendEntry(a.thread, { piId: "next", role: "user", data: {}, text: "The cedar cabin has a blue roof." });
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(a.note!, `user:${s.ada.id}`);
    owner.close();
    const priv = s.view("private");
    s.talk(priv, "A private conversation.");
    for (const pool of ["general", "private"] as const) {
      const prefix = pool === "private" ? "general/" : "";
      const seen = s.script({
        tidy: [call("read_memory", { id: prefix + a.entry }), call("read_memory", { id: prefix + "t:" + a.thread }), call("recall", { query: "cedar" })],
        dream: [call("read_memory", { id: prefix + "t:" + a.thread }), call("write_journal", { text: "A quiet night." })],
        wake: [call("recall", { query: "cedar" }), call("write_wake", { text: words(400) })],
      });
      expect((await s.sleep.run(s.ada.id, pool, "manual")).status).toBe("complete");
      for (const requests of [seen.tidy, seen.dream, seen.wake]) {
        const prompts = requests.map(said).join("\n");
        expect(prompts).toContain("blue roof");
        expect(prompts).not.toContain("vermilion");
      }
    }
    expect(v.own.search("vermilion").map((h) => h.id)).toContain(a.entry);
    priv.close();
    v.close();
  });

  it("honours a deletion made while Tidy is running", async () => {
    const s = await setup();
    const v = s.view();
    const a = s.talk(v, "Sam lives in Berlin. SOURCEONLY", "Sam lives in Berlin", "Home");
    const seen = s.script({ tidy: [
      () => {
        const owner = s.memory.openOwnerView(s.ada.id);
        owner.general.delete(a.note!, `user:${s.ada.id}`);
        owner.close();
        return call("read_memory", { id: "t:" + a.thread });
      },
      call("remember", { lines: [{ page: "Location", summary: "Residence", text: "Sam resides in the German capital", source: a.entry }] }),
    ] });
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    expect(seen.tidy.length).toBeGreaterThanOrEqual(3);
    expect(said(seen.tidy[1]!)).not.toContain("SOURCEONLY");
    expect(v.own.get("p:location")).toBeUndefined();
    expect(v.own.get(a.note!)).toBeUndefined();
    v.close();
  });

  it("never writes again what was deleted on purpose, takes a source only from a conversation it was shown, and folds and divides pages", async () => {
    const s = await setup();
    const v = s.view();
    const cat = s.talk(v, "My cat is called Miso, and my dog is called Rex.", "{user}'s cat is called Miso", "Pets");
    const later = s.talk(v, "My dog is called Rex.");
    const lab = s.talk(v, "My homelab has three nodes now.", "{user}'s homelab has three nodes", "Homelab");
    const more = lineOn(v.own, "Homelab", "The homelab got its third node in May", { thread: lab.thread, entry: lab.entry });
    const hidden = v.own.createThread({ interface: "web", unlogged: true });
    const unlogged = v.own.appendEntry(hidden.id, { piId: "u1", role: "user", data: {}, text: "UNLOGGED-MARKER" });
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.delete(cat.note!, `user:${s.ada.id}`);
    owner.close();
    expect(v.own.get("p:pets")).toBeUndefined();

    const results: string[] = [];
    const seen = s.script({
      tidy: [
        call("remember", { lines: [
          { page: "Pets", summary: "{user}'s pets", text: "Ada has a cat called Miso", source: cat.entry },
          // A different fact needs a fresh source too.
          { page: "Pets", summary: "{user}'s pets", text: "Ada has a dog called Rex", source: cat.entry },
          { page: "Pets", summary: "{user}'s pets", text: "Ada has a dog called Rex", source: later.entry },
          { page: "p:homelab", text: "Something from nowhere", source: "e:web/00000000#1" },
          { page: "p:homelab", text: "Something unlogged", source: unlogged },
        ] }),
        (c) => { results.push(said(c)); return call("merge_lines", { lines: [lab.note, more], text: "Ada's homelab has three nodes, the third since May" }); },
        (c) => { results.push(said(c)); return call("write_page", { title: "Homelab history", summary: "How the homelab grew" }); },
        (c) => { results.push(said(c)); return call("move_lines", { lines: [lab.note], page: "p:homelab-history" }); },
        (c) => { results.push(said(c)); return { text: "Done." }; },
      ],
    });
    await new Promise((r) => setTimeout(r, 2));
    expect((await s.sleep.run(s.ada.id, "general", "manual")).status).toBe("complete");
    expect(results[0]).toContain("e:web/00000000#1 isn't a message here");
    expect(results[0]).toContain(`${unlogged} isn't a message here`);
    expect(v.own.search("Miso", { kinds: ["line"] })).toEqual([]);
    expect(v.own.get("p:pets")!.lines![0]!.sources).toEqual([later.entry]);
    expect(v.own.search("Rex", { kinds: ["line"] }).map((h) => h.snippet)).toEqual([expect.stringContaining("dog called Rex")]);
    // No phase was shown the deleted line's words beyond the conversation itself, or the unlogged thread.
    for (const c of [...seen.tidy, ...seen.dream, ...seen.wake]) expect(said(c)).not.toMatch(/cat is called Miso"|UNLOGGED-MARKER/);
    expect(results[1]).toContain(`Merged into [${lab.note}].`);
    expect(results[2]).toContain("Made [p:homelab-history].");
    expect(results[3]).toContain("Moved to [p:homelab-history].");
    // The folded line keeps both lines' sources; the page left empty went.
    expect(v.own.get(lab.note!)).toMatchObject({ page: "p:homelab-history", text: "Ada's homelab has three nodes, the third since May", sources: [lab.entry] });
    expect(v.own.get(more)).toBeUndefined();
    expect(v.own.get("p:homelab")).toBeUndefined();
    v.close();
  });
});


describe("a project's memory", () => {
  /** A project chat with one thread, where Ada says something and the agent saves a line on the project's page `title`. */
  const project = (v: PoolView, said: string, note: string, opts: { unlogged?: boolean; title?: string } = {}) => {
    const chat = v.own.createThread({ interface: "web", project: true, title: "Garden app", unlogged: opts.unlogged });
    const thread = v.own.createThread({ interface: "web", parent: chat.id, child: true });
    const e = v.own.appendEntry(thread.id, { piId: `p${Math.random()}`, role: "user", data: {}, text: said });
    const n = note ? lineOn(v.own, opts.title ?? "Decisions", note, { thread: thread.id, entry: e }) : undefined;
    return { chat: chat.id, thread: thread.id, entry: e, note: n, main: `p:${projectSlug(chat.id)}` };
  };

  it("is tidied by itself: a session for the project reads and writes the project alone, and the next thread of it starts with its main page", async () => {
    const s = await setup();
    const v = s.view();
    const outside = s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso", "Pets");
    const p = project(v, "Let's use SQLite, not Postgres.", "{user} decided the garden app uses SQLite, not Postgres");
    v.own.setOutsideMemory(p.chat, true);
    await new Promise((r) => setTimeout(r, 2));
    const sessions: string[][] = [];
    const results: string[] = [];
    s.script({
      tidy: [
        // Memory outside projects first: it is never shown the project's lines.
        (c) => { sessions.push([said(c)]); return { text: "Done." }; },
        (c) => { sessions.push([said(c)]); return call("recall", { query: "Miso cat" }); },
        (c) => { sessions.at(-1)!.push(said(c)); return call("read_memory", { id: outside.note! }); },
        (c) => { sessions.at(-1)!.push(said(c)); return call("remember", { lines: [
          { page: p.main, text: "The garden app stores its data in SQLite", source: p.entry },
          { page: "p:pets", text: "The garden app is named after Miso", source: p.entry },
          { page: p.main, text: "Ada has a cat", source: outside.entry },
        ] }); },
        (c) => { results.push(said(c)); return call("move_lines", { lines: [p.note], page: "p:pets" }); },
        (c) => { results.push(said(c)); return { text: "Done." }; },
      ],
    });
    const run = await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(run.status).toBe("complete");
    expect(sessions).toHaveLength(2);
    expect(sessions[0]![0]).toContain("for memory outside projects in your general memory");
    expect(sessions[0]![0]).toContain(`[t:${outside.thread}]`);
    expect(sessions[0]![0]).not.toMatch(/SQLite|p:decisions/);
    expect(sessions[0]![0]).not.toContain(p.thread);
    // The project's session, with Outside memory on, still reads the project alone.
    expect(sessions[1]![0]).toContain(`for the project \\"Garden app\\" [t:${p.chat}]`);
    expect(sessions[1]![0]).toContain(`- [${p.note}] Ada decided the garden app uses SQLite, not Postgres`);
    expect(sessions[1]!.join("\n")).not.toMatch(/Miso"|cat is called Miso|p:pets\]/);
    expect(sessions[1]![2]).toContain(`Nothing found for ${outside.note}`);
    expect(results[0]).toMatch(/Saved \[l:[0-9a-f]+\] on \[p:project-/);
    expect(results[0]).toContain("there is no page p:pets here");
    expect(results[0]).toContain(`${outside.entry} isn't a message here`);
    expect(results[1]).toContain("there is no page p:pets here");
    // One night, one run: the phase is done once every scope is.
    expect(Object.keys(run.phases)).toEqual(["tidy", "dream", "wake"]);
    expect(v.own.get("p:pets")!.lines).toHaveLength(1);

    const later = v.own.createThread({ interface: "web", parent: p.chat, child: true });
    const sections = await memorySections(v, "hi", { threadId: later.id, user: { id: s.ada.id, profile: s.ada.profile }, recall: true });
    expect(sections.project).toContain("The garden app stores its data in SQLite");
    expect(v.own.mainPageOf(p.chat)).toMatchObject({ title: "Garden app", project: p.chat });
    v.close();
  });

  it("keeps a question from a project's Tidy in the project: WAKE is not given it", async () => {
    const s = await setup();
    const v = s.view();
    s.talk(v, "My cat is called Miso.", "{user}'s cat is called Miso", "Pets");
    const p = project(v, "Let's use SQLite, not Postgres.", "{user} decided the garden app uses SQLite, not Postgres");
    await new Promise((r) => setTimeout(r, 2));
    let wake = "";
    s.script({
      tidy: [
        call("raise", { text: "Is Miso one cat or two?" }), { text: "Done." },
        call("raise", { text: "Should the garden migration drop the old table?" }), { text: "Done." },
      ],
      wake: [(c) => { wake = said(c); return call("write_wake", { text: "Morning." }); }, { text: "Done." }],
    });
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    expect(wake).toContain("Is Miso one cat or two?");
    expect(wake).not.toContain("garden migration");
    const items = v.own.listItems();
    expect(items.find((i) => i.text.includes("garden migration"))).toMatchObject({ kind: "question", project: p.chat });
    expect(items.find((i) => i.text.includes("Miso"))!.project).toBeUndefined();
    v.close();
  });

  it("keeps the user's instructions on a project's main page word for word, whatever sleep writes on it", async () => {
    const s = await setup();
    const v = s.view();
    const p = project(v, "Write the changelog in German.", "{user} wants the garden app's changelog in German");
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.setProjectInstructions(p.chat, "Always measure in metric.", `user:${s.ada.id}`);
    owner.close();
    await new Promise((r) => setTimeout(r, 2));
    s.script({ tidy: [
      call("remember", { lines: [{ page: p.main, text: "The changelog is written in German", source: p.entry }] }),
      call("write_page", { page: p.main, summary: "The garden app: decisions and conventions" }),
    ] });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(v.own.mainPageOf(p.chat)).toMatchObject({ instructions: "Always measure in metric.", summary: "The garden app: decisions and conventions", text: "- The changelog is written in German" });
    // Outside the project, only the main page's title and summary show.
    expect(v.own.indexText([null])).toBe('- Project "Garden app": The garden app: decisions and conventions');
    v.close();
  });

  it("shows a project chat's look at its threads as a pointer, never as the person's words", async () => {
    const s = await setup();
    const v = s.view();
    const p = project(v, "Let's use SQLite, not Postgres.", "{user} decided the garden app uses SQLite, not Postgres");
    const before = v.own.lastUserMessage();
    v.own.appendEntry(p.chat, { piId: "look", role: "user", data: {}, text: `${WATCHING_MARK}In [t:${p.thread}]:\n- The person wrote: "Let's use SQLite, not Postgres."` });
    // Not the person talking, and not something recall finds. Nor is a message from its parent, sleep's instruction or a subagent's task.
    v.own.appendEntry(p.thread, { piId: "from", role: "user", data: {}, text: `[From t:${p.chat}]\n\nHow far is it?` });
    v.own.appendEntry(v.own.createThread({ interface: "sleep" }).id, { piId: "tidy", role: "user", data: {}, text: "Night: tidy your memory." });
    v.own.appendEntry(v.own.createThread({ interface: "web", parent: p.chat, subagent: true }).id, { piId: "task", role: "user", data: {}, text: "Read the schema." });
    expect(v.own.lastUserMessage()).toEqual(before);
    expect(v.own.search("SQLite Postgres").map((h) => h.id).some((id) => id.startsWith(`e:${p.chat}#`))).toBe(false);
    const read: string[] = [];
    s.script({
      tidy: [
        call("read_memory", { id: `t:${p.chat}` }),
        (c) => { read.push(said(c)); return { text: "Done." }; },
      ],
    });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(read[0]).toContain(`watching threads: a look at [t:${p.thread}]`);
    expect(read[0]).not.toContain("The person wrote");
    v.close();
  });

  it("tidies a private project only in private sleep, and keeps an unlogged project chat's title and goal out of sleep", async () => {
    const s = await setup();
    const g = s.view("general");
    const pv = s.view("private");
    const secret = project(pv, "The surprise party is on the 12th.", "{user} planned the surprise party for the 12th");
    const quiet = project(g, "We pick the paint on Friday.", "{user} picks the paint on Friday");
    g.own.setUnlogged(quiet.chat, true);
    await new Promise((r) => setTimeout(r, 2));

    const general: string[] = [];
    s.script({ tidy: [
      (c) => { general.push(said(c)); return call("read_memory", { id: secret.note! }); },
      (c) => { general.push(said(c)); return call("remember", { lines: [{ page: quiet.main, text: "Paint is picked on Fridays", source: quiet.entry }] }); },
      (c) => { general.push(said(c)); return { text: "Done." }; },
    ] });
    await s.sleep.run(s.ada.id, "general", "scheduled");
    expect(general.join("\n")).not.toContain(secret.chat);
    expect(general.join("\n")).not.toMatch(/surprise party|Garden app|Ship the garden app/);
    // The project's logged thread is still tidied, into the project, whose main page doesn't take the title.
    expect(general[0]).toContain(`for the project [t:${quiet.chat}]`);
    expect(general[0]).toContain(`[t:${quiet.thread}]`);
    expect(general[2]).toMatch(/Saved \[l:/);
    expect(g.own.mainPageOf(quiet.chat)).toMatchObject({ title: "Project" });
    expect(g.own.projectsIndex()).toEqual([]);

    s.script({ tidy: [call("remember", { lines: [{ page: secret.main, text: "The party is on the 12th", source: secret.entry }] })] });
    await s.sleep.run(s.ada.id, "private", "scheduled");
    expect(pv.own.mainPageOf(secret.chat)!.text).toBe("- The party is on the 12th");
    expect(s.cloud.requests.filter((r) => JSON.stringify(r).includes("surprise party"))).toHaveLength(0);
    g.close();
    pv.close();
  });
});

describe("undoing a night, and a line for tonight", () => {
  const tick = () => new Promise((r) => setTimeout(r, 2));

  it("takes the newest night back: its lines, pages, dream and WAKE go back to before it, and the next sleep covers its time again", async () => {
    const s = await setup();
    const v = s.view();
    const first = s.talk(v, "My homelab has three nodes.", "{user}'s homelab has three nodes", "Homelab");
    s.script({
      dream: [call("write_journal", { text: "Humming racks." })],
      wake: [call("write_wake", { text: `First morning. ${words(400)}` })],
    });
    const night1 = await s.sleep.run(s.ada.id, "general", "manual");
    expect(night1.status).toBe("complete");
    await tick();

    const later = s.talk(v, "Now it's four nodes, and I want a NAS next.", "{user}'s homelab has four nodes", "Homelab");
    await tick();
    s.script({
      tidy: [
        call("remember", { lines: [{ page: "Plans", summary: "What is next", text: "{user} wants a NAS next", source: later.entry }] }),
        call("merge_lines", { lines: [first.note, later.note], text: "{user}'s homelab has four nodes" }),
        call("write_page", { page: "p:homelab", summary: "The homelab, four nodes" }),
        call("raise", { text: "Which NAS are you thinking of?" }),
      ],
      dream: [call("write_journal", { text: "A dream of disks." })],
      wake: [call("write_wake", { text: `Second morning. ${words(400)}` })],
    });
    const night2 = await s.sleep.run(s.ada.id, "general", "manual");
    expect(night2.status).toBe("complete");
    const nas = v.own.get("p:plans")!.lines![0]!.id;
    expect(v.own.get(later.note!)).toBeUndefined();
    expect(v.own.get(first.note!)!.text).toBe("Ada's homelab has four nodes");
    expect(v.own.listItems()).toHaveLength(1);

    const owner = s.memory.openOwnerView(s.ada.id);
    // Only the newest night can go.
    expect(owner.general.sleepUndoBlock(night1.id)).toBe("Only the newest night can be undone.");
    expect(owner.general.undoableRun()!.id).toBe(night2.id);
    owner.general.undoSleepRun(night2.id, `user:${s.ada.id}`);
    owner.close();

    // What the night made is gone without a tombstone; what it changed is back, with no revision of its own.
    expect(v.own.get(nas)).toBeUndefined();
    expect(v.own.isExcludedSource(later.entry)).toBe(false);
    expect(v.own.get("p:plans")).toBeUndefined();
    expect(v.own.get("p:homelab")).toMatchObject({ summary: "About Homelab", text: "- Ada's homelab has three nodes\n- Ada's homelab has four nodes" });
    expect(v.own.get(first.note!)!.sources).toEqual([first.entry]);
    expect(v.own.revisions(first.note!)).toHaveLength(1);
    expect(v.own.get(later.note!)).toBeDefined();
    expect(v.own.listJournal().map((j) => j.text)).toEqual(["Humming racks."]);
    expect(v.own.get("wake")!.text.startsWith("First morning.")).toBe(true);
    expect(v.own.search("NAS", { kinds: ["line"] })).toEqual([]);
    expect(v.own.listItems()).toEqual([]);
    expect(v.own.getSleepRun(night2.id)).toMatchObject({ status: "skipped", skipReason: "undone" });
    // The watermark goes back, so the next sleep covers the undone night's conversation again; the night before can go now.
    expect(v.own.watermark()).toBe(night1.until);
    expect(v.own.sleepMaterial(v.own.watermark(), new Date().toISOString()).threads.map((t) => t.id)).toContain(later.thread);
    expect(v.own.undoableRun()!.id).toBe(night1.id);
    v.close();
  });

  it("refuses when someone changed what the night wrote, naming it, and while the night is still running", async () => {
    const s = await setup();
    const v = s.view();
    const t = s.talk(v, "The garden has tomatoes.", "{user} grows tomatoes", "Garden");
    await tick();
    s.script({ tidy: [call("remember", { lines: [{ page: "p:garden", text: "{user} grows tomatoes in the garden", source: t.entry, replaces: t.note }] })] });
    const night = await s.sleep.run(s.ada.id, "general", "manual");
    await tick();
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.edit(t.note!, { text: "{user} grows tomatoes and beans" }, `user:${s.ada.id}`);
    expect(owner.general.sleepUndoBlock(night.id)).toBe(`${t.note} changed after that night: restore it from its History instead.`);
    expect(() => owner.general.undoSleepRun(night.id, `user:${s.ada.id}`)).toThrow(`${t.note} changed after that night`);
    expect(owner.general.get(t.note!)).toMatchObject({ text: "Ada grows tomatoes and beans", user: true });
    // The user puts back what the line said before the night, from its history.
    owner.general.restore(t.note!, owner.general.revisions(t.note!)[0]!.id, `user:${s.ada.id}`);
    expect(owner.general.get(t.note!)!.text).toBe("Ada grows tomatoes");
    // A running night can't be undone at all.
    const running = owner.general.startSleepRun("manual", new Date().toISOString());
    expect(owner.general.undoableRun()).toBeUndefined();
    expect(owner.general.sleepUndoBlock(running)).toBe("Sleep is still running.");
    owner.close();
    v.close();
  });

  it("refuses when a line was corrected while the night still ran, or its page was made and emptied in it", async () => {
    const s = await setup();
    const v = s.view();
    const owner = s.memory.openOwnerView(s.ada.id);
    const t = s.talk(v, "The garden has tomatoes.", "{user} grows tomatoes", "Garden");
    await tick();
    s.script({
      tidy: [call("remember", { lines: [{ page: "p:garden", text: "{user} grows tomatoes in the garden", source: t.entry, replaces: t.note }] })],
      dream: [() => { owner.general.edit(t.note!, { text: "{user} grows beans" }, `user:${s.ada.id}`); return call("write_journal", { text: "Green rows." }); }],
    });
    const night = await s.sleep.run(s.ada.id, "general", "manual");
    expect(() => owner.general.undoSleepRun(night.id, `user:${s.ada.id}`)).toThrow(`${t.note} changed while sleep was running`);
    expect(owner.general.get(t.note!)!.text).toBe("Ada grows beans");
    await tick();

    const later = s.talk(v, "Sow in March.", "{user} sows in March", "Garden");
    await tick();
    let saved = "";
    s.script({ tidy: [
      call("write_page", { title: "Seeds", summary: "What to sow" }),
      // A conversation saves a line on the page the night just made.
      () => { saved = lineOn(v.own, "Seeds", "{user} has bean seeds", { thread: later.thread, entry: later.entry }); return call("move_lines", { lines: [saved], page: "p:garden" }); },
    ] });
    const second = await s.sleep.run(s.ada.id, "general", "manual");
    expect(v.own.get("p:seeds")).toBeUndefined();
    expect(() => owner.general.undoSleepRun(second.id, `user:${s.ada.id}`)).toThrow(`${saved} was on a page that is gone`);
    owner.close();
    v.close();
  });

  it("puts the person's line into that pool's dream only, sleeps for it alone, and clears it once the dream has run", async () => {
    const s = await setup();
    const owner = s.memory.openOwnerView(s.ada.id);
    owner.general.setSleepFocus("  the trip to   Lisbon ", `user:${s.ada.id}`);
    owner.private.setSleepFocus("the letter I haven't sent", `user:${s.ada.id}`);
    expect(() => owner.general.setSleepFocus("x".repeat(301), `user:${s.ada.id}`)).toThrow("at most 300 characters");
    expect(owner.general.sleepFocus()!.text).toBe("the trip to Lisbon");
    owner.close();
    const v = s.view();
    let tidy = "";
    let dream = "";
    s.script({
      tidy: [(c) => { tidy = said(c); return { text: "Done." }; }],
      dream: [(c) => { dream = said(c); return call("write_journal", { text: "Tiled streets." }); }],
    });
    // Nothing else is new: the line alone is reason to sleep.
    expect((await s.sleep.run(s.ada.id, "general", "scheduled")).status).toBe("complete");
    expect(dream).toContain("left you something to think about tonight");
    expect(dream).toContain("the trip to Lisbon");
    expect(dream).not.toContain("letter");
    expect(tidy).not.toContain("Lisbon");
    expect(v.own.sleepFocus()).toBeUndefined();
    const p = s.view("private");
    expect(p.own.sleepFocus()!.text).toBe("the letter I haven't sent");
    p.close();
    v.close();
  });
});
