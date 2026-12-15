import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { PRONOUN_PRESETS, type Persona, type Profile } from "@lyrica/core";
import { describe, expect, it } from "vitest";
import { CONTINUATION_GUIDELINES, WORK_GUIDELINES, createLyricaExtension, DEFAULT_BUDGETS, toolGuidance, type Budgets, UNLOGGED_NOTICE, type ThreadContext } from "../src/index.ts";
import { readMemory } from "../src/memory.ts";
import { withMemory } from "./helpers.ts";

const persona: Persona = {
  core: [{ path: "SOUL.md", text: "She is Lyrica." }],
  topics: [{ id: "music", summary: "", triggers: ["song"], priority: 2, text: "Music is structured feeling." }],
};
const profile: Profile = { displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] };

/** Loads the extension against a fake Pi API and returns a function that runs one turn. */
function load(thread: ThreadContext, folders: string[] = [], budgets?: Budgets, recentWork?: () => string | undefined) {
  const handlers = new Map<string, Function>();
  const tools: string[] = [];
  let active: string[] = [];
  const pi = {
    on: (event: string, h: Function) => handlers.set(event, h),
    registerTool: (t: { name: string }) => { tools.push(t.name); active.push(t.name); },
    getActiveTools: () => [...active],
    getAllTools: () => tools.map((name) => ({ name })),
    setActiveTools: (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI;
  void createLyricaExtension(thread, { persona: () => persona, profile: () => profile, folders: () => folders, budgets, recentWork })(pi);
  /** A run started by the user's prompt, or by a hidden message (`custom`) when one is given. */
  const turn = async (prompt: string, custom?: { customType: string; content: string }) => {
    // Pi builds fresh options from its base for every turn.
    const options = { cwd: "/", selectedTools: [], sections: {} as Record<string, string> };
    const start = custom ? { messageType: "custom", message: { role: "custom", display: false, timestamp: 1, ...custom } } : { messageType: "user", prompt };
    const result = await handlers.get("before_agent_start")!({ type: "before_agent_start", ...start, systemPrompt: "", systemPromptOptions: options }, { hasUI: false });
    return { options, result, active: [...active] };
  };
  return Object.assign(turn, { tools, request: (messages: unknown[]) => handlers.get("context_with_system")!({ type: "context_with_system", messages }) });
}

describe("extension", () => {
  it("adds selected work only to the current request without retaining it in prompt state", async () => {
    let selected: string | undefined = "SELECTED-WORK";
    const turn = load((await withMemory()).thread().context, [], undefined, () => selected);
    const messages = [{ role: "user", content: "Set up the project", timestamp: 1 }];
    // After the conversation, not in the top a model without later system messages would fold it into.
    expect(turn.request(messages).messages).toEqual([...messages, { role: "user", content: "Selected recent work for this turn:\n\nSELECTED-WORK", timestamp: expect.any(Number) }]);
    expect(messages).toHaveLength(1);
    expect(JSON.stringify((await turn("Set up the project")).options)).not.toContain("SELECTED-WORK");
    selected = undefined;
    expect(turn.request(messages)).toBeUndefined();
    const nudge = { role: "custom", customType: "lyrica-ask-nudge", content: "NUDGE", timestamp: 2 };
    const next = { role: "user", content: "Next request", timestamp: 3 };
    const history = [...messages, nudge, next];
    expect(turn.request(history)).toEqual({ messages: [...messages, next] });
    expect(history).toEqual([...messages, nudge, next]);
    // A nudge in the current run remains available for its one follow-up.
    expect(turn.request([...messages, nudge])).toBeUndefined();
    expect(JSON.stringify((await turn("Next request")).options)).not.toMatch(/SELECTED-WORK|NUDGE/);
  });

  it("edits Pi's prompt options instead of replacing the prompt, routed per turn", async () => {
    const turn = load((await withMemory()).thread().context);
    const first = await turn("sing me a song");
    expect(first.result.systemPrompt).toBeUndefined();
    expect(first.options).toMatchObject({ customPrompt: "She is Lyrica." });
    expect(first.options.sections.topics).toBeUndefined();
    expect(first.options.sections.user).toBe("You are talking with Ada (pronouns: she/her).");
    expect(first.result.message).toMatchObject({ customType: "lyrica-turn", display: false });
    expect(first.result.message.content).toContain("<time>");
    expect(first.result.message.content).toContain('<topic id="music">');
  });

  it("routes a run a hidden message starts by that message's text", async () => {
    const turn = load((await withMemory()).thread().context);
    const woken = await turn("", { customType: "lyrica-child-wake", content: "The child thread finished the song." });
    expect(woken.options).toMatchObject({ customPrompt: "She is Lyrica." });
    expect(woken.result.message.content).toContain("<time>");
    expect(woken.result.message.content).toContain('<topic id="music">');
  });

  it("accepts only a thread view from openThreadView", async () => {
    const m = await withMemory();
    const { context } = m.thread();
    const owner = m.memory.openOwnerView(m.user.id);
    expect(() => load({ ...context, view: owner as never })).toThrow(/openThreadView/);
    expect(() => load({ ...context, view: { ...context.view } })).toThrow(/openThreadView/);
    expect(() => load({ ...context, pool: "private" })).toThrow(/openThreadView/);
    // The list is exact: the memory tools (daemon_version only where lyricad passes its build).
    expect(load(context).tools).toEqual(["remember", "recall", "read_memory"]);
  });

  it("puts WAKE, the page index and folder pages in the prompt, and recall in the turn", async () => {
    const m = await withMemory();
    const { context, view, threadId } = m.thread();
    const past = view.own.createThread({ interface: "web" });
    const entry = view.own.appendEntry(past.id, { piId: "x", role: "user", data: {}, text: "my sourdough starter died" });
    view.own.addNotes([{ text: "{user}'s sourdough starter is called Gerald", source: entry }], { author: "lyrica", thread: past.id });
    view.own.putWake("Ada is baking again.", "sleep");
    view.own.putPage({ slug: "site", title: "Website", summary: "{user}'s site", text: "Built with Astro.", folders: ["/srv/site"] }, "sleep");
    const owner = m.memory.openOwnerView(m.user.id);
    owner.general.addNotes([{ text: "Rye flour works best for my starter" }], { author: `user:${m.user.id}` });

    const { options, result, active } = await load(context, ["/srv/site"])("how is the sourdough starter?");
    expect(options.sections.wake).toBe("Ada is baking again.");
    expect(options.sections.pages).toBe("- [p:site] Website: Ada's site");
    expect(options.sections.folders).toContain("Built with Astro.");
    expect(options.sections.notice).toBeUndefined();
    expect(active).toContain("remember");
    const turn = result.message.content as string;
    expect(turn).toMatch(/<recall>[\s\S]*Ada's sourdough starter is called Gerald/);
    expect(turn).toMatch(/\(note, \d{4}-\d{2}-\d{2}, added by Ada\) Rye flour/);
    expect(turn).toContain("You last talked");
    expect(JSON.stringify(options.sections)).not.toContain("Gerald");
    expect(threadId).not.toBe(past.id);
    owner.close();
  });

  it("read_memory opens a general memory in a private thread whether or not the ID keeps its general/ prefix", async () => {
    const m = await withMemory();
    const general = m.thread("general");
    const past = general.view.own.createThread({ interface: "web" });
    for (const text of ["first photo", "here is another example of this kind of thing", "third photo"]) {
      general.view.own.appendEntry(past.id, { piId: text, role: "user", data: {}, text });
    }
    const { context } = m.thread("private");
    const ctx = { threadId: context.threadId, user: { id: m.user.id, profile } };
    const asked = `e:${past.id}#2`;
    const bare = readMemory(context.view, asked, ctx), prefixed = readMemory(context.view, `general/${asked}`, ctx);
    expect(bare.id).toBe(`general/${asked}`);
    expect(bare.text).toBe(prefixed.text);
    // Every entry it shows carries the pool, so an ID copied from it opens again.
    expect(bare.text).toContain(`[general/e:${past.id}#1] user`);
    expect(bare.text).toContain("another example of this kind of thing");
    // A general thread never reads private memory, prefix or not.
    const secret = context.view.own.createThread({ interface: "web" });
    context.view.own.appendEntry(secret.id, { piId: "s", role: "user", data: {}, text: "a private thing" });
    const generalCtx = { threadId: general.threadId, user: ctx.user };
    expect(readMemory(general.view, `e:${secret.id}#1`, generalCtx)).toEqual({ text: `Nothing found for e:${secret.id}#1.` });
    expect(readMemory(general.view, `private/e:${secret.id}#1`, generalCtx).id).toBeUndefined();
  });

  describe("the page about the user", () => {
    const about = (text: string) => ({ slug: "about-user", title: "About Ada", summary: "who Ada is", text });

    it("is in the prompt when it exists, and absent otherwise", async () => {
      const m = await withMemory();
      expect((await load(m.thread().context)("hi")).options.sections.about).toBeUndefined();
      const owner = m.memory.openOwnerView(m.user.id);
      owner.general.putPage(about("{user} can't stand being called sweetie."), `user:${m.user.id}`);
      expect((await load(m.thread().context)("hi")).options.sections.about).toBe("Ada can't stand being called sweetie.");
      owner.general.archive("p:about-user", true, `user:${m.user.id}`);
      expect((await load(m.thread().context)("hi")).options.sections.about).toBeUndefined();
      owner.close();
    });

    it("puts the private page before the general one, within its budget", async () => {
      const m = await withMemory();
      const owner = m.memory.openOwnerView(m.user.id);
      owner.general.putPage(about("General: {user} likes rye bread."), `user:${m.user.id}`);
      owner.private.putPage(about("Private: {user} is seeing a therapist on Tuesdays."), `user:${m.user.id}`);
      const both = (await load(m.thread("private").context)("hi")).options.sections.about!;
      expect(both).toBe("Private: Ada is seeing a therapist on Tuesdays.\n\nGeneral: Ada likes rye bread.");

      owner.private.putPage(about(`Private: ${"x".repeat(60)}\nmore`), `user:${m.user.id}`);
      const tight = (await load(m.thread("private").context, [], { ...DEFAULT_BUDGETS, about: 70 })("hi")).options.sections.about!;
      expect(tight.length).toBeLessThanOrEqual(70);
      expect(tight.startsWith("Private:")).toBe(true);
      expect(tight).not.toContain("General");
      owner.close();
    });

    it("never gives a general thread the private page", async () => {
      const m = await withMemory();
      const owner = m.memory.openOwnerView(m.user.id);
      owner.private.putPage(about("Private: {user} is seeing a therapist on Tuesdays."), `user:${m.user.id}`);
      const { options } = await load(m.thread("general").context)("therapist on Tuesdays?");
      expect(options.sections.about).toBeUndefined();
      expect(JSON.stringify(options)).not.toContain("therapist");
      owner.general.putPage(about("General: {user} likes rye bread."), `user:${m.user.id}`);
      expect((await load(m.thread("general").context)("hi")).options.sections.about).toBe("General: Ada likes rye bread.");
      owner.close();
    });
  });

  it("doesn't offer remember in an unlogged thread, and says so", async () => {
    const { context } = (await withMemory()).thread("general", { unlogged: true });
    const { options, active } = await load(context)("hello");
    expect(options.sections.notice).toBe(UNLOGGED_NOTICE);
    expect(active).not.toContain("remember");
    expect(active).toContain("recall");
  });

  it("rebuilds tool guidance that a custom prompt would drop", () => {
    expect(toolGuidance({
      cwd: "/",
      selectedTools: ["recall", "hidden", "plain"],
      hiddenTools: ["hidden"],
      toolSnippets: { recall: "search memory", hidden: "secret" },
      toolGuidelines: { recall: ["Recall first"], hidden: ["Not shown"] },
      promptGuidelines: ["Recall first", "Be kind"],
    })).toBe("- recall: search memory\n\nGuidelines:\n- Recall first\n- Be kind");
    expect(toolGuidance({ cwd: "/", selectedTools: [] })).toBe("");
    // The agent's own prompt adds the turn boundary, even with no tools; a subagent's (no rules given) doesn't.
    expect(toolGuidance({ cwd: "/", selectedTools: [] }, CONTINUATION_GUIDELINES)).toBe(`Guidelines:\n${CONTINUATION_GUIDELINES.map((r) => `- ${r}`).join("\n")}`);
    expect(toolGuidance({ cwd: "/", selectedTools: [] }, WORK_GUIDELINES)).toContain("together in one reply");
  });
});

describe("a Claude plan with Plain prompt on", () => {
  it("sends none of the agent's prompt: the turn's message is the time alone, and the agent's tools stay", async () => {
    const handlers = new Map<string, Function>();
    const tools: string[] = [];
    let active: string[] = [];
    const pi = {
      on: (event: string, h: Function) => handlers.set(event, h),
      registerTool: (t: { name: string }) => { tools.push(t.name); active.push(t.name); },
      getActiveTools: () => [...active],
      getAllTools: () => tools.map((name) => ({ name })),
      setActiveTools: (names: string[]) => { active = names; },
    } as unknown as ExtensionAPI;
    const { context } = (await withMemory()).thread();
    void createLyricaExtension(context, { persona: () => persona, profile: () => profile, recentWork: () => "SELECTED-WORK", now: () => new Date("2026-12-04T09:30:00Z"),
      plainPrompt: (provider) => provider === "claude-plan-1" })(pi);
    const turn = async (provider: string) => {
      const options = { cwd: "/", selectedTools: [], sections: {} as Record<string, string> };
      const result = await handlers.get("before_agent_start")!({ type: "before_agent_start", messageType: "user", prompt: "sing me a song", systemPrompt: "", systemPromptOptions: options }, { hasUI: false, model: { provider } });
      return { options, result };
    };
    const plain = await turn("claude-plan-1");
    expect(plain.result.message).toMatchObject({ customType: "lyrica-turn", display: false });
    expect(plain.result.message.content).toMatch(/^It is Friday, 4 December 2026 at \d\d:\d\d \(.+\)\.$/);
    expect(JSON.stringify(plain.options)).not.toMatch(/Lyrica|Ada|music/);
    expect(active).toContain("remember");
    const messages = [{ role: "user", content: "Hello", timestamp: 1 }];
    expect(handlers.get("context_with_system")!({ type: "context_with_system", messages }, { model: { provider: "claude-plan-1" } })).toBeUndefined();
    // Another model of the thread's gets the agent's prompt as before.
    const full = await turn("openrouter");
    expect(full.options).toMatchObject({ customPrompt: "She is Lyrica." });
    expect(full.result.message.content).toContain('<topic id="music">');
  });
});
