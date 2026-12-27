import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ABOUT_USER, MEMORY_CAPS, PRONOUN_PRESETS, scopeOf, type Author, type Persona, type PoolStore, type Profile } from "@lyrica/core";
import { describe, expect, it } from "vitest";
import { CONTINUATION_GUIDELINES, WORK_GUIDELINES, createLyricaExtension, DEFAULT_BUDGETS, toolGuidance, type Budgets, UNLOGGED_NOTICE, type ThreadContext } from "../src/index.ts";
import { readMemory } from "../src/memory.ts";
import { registerMemoryTools, saveLine } from "../src/tools.ts";
import { lineOn } from "../../core/test/helpers.ts";
import { withMemory } from "./helpers.ts";

const persona: Persona = {
  core: [{ path: "SOUL.md", text: "She is Lyrica." }],
  topics: [{ id: "music", summary: "", triggers: ["song"], priority: 2, text: "Music is structured feeling." }],
};
const profile: Profile = { displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] };

/** Loads the extension against a fake Pi API and returns a function that runs one turn. */
function load(thread: ThreadContext, budgets?: Budgets, recentWork?: () => string | undefined) {
  /** What the session holds before the next message: Pi appends the message after the start event. */
  const branch: { type: string; message?: { role: string } }[] = [];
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
  void createLyricaExtension(thread, { persona: () => persona, profile: () => profile, budgets, recentWork })(pi);
  /** A run started by the user's prompt, or by a hidden message (`custom`) when one is given. */
  const turn = async (prompt: string, custom?: { customType: string; content: string }) => {
    // Pi builds fresh options from its base for every turn.
    const options = { cwd: "/", selectedTools: [], sections: {} as Record<string, string> };
    const start = custom ? { messageType: "custom", message: { role: "custom", display: false, timestamp: 1, ...custom } } : { messageType: "user", prompt };
    const result = await handlers.get("before_agent_start")!({ type: "before_agent_start", ...start, systemPrompt: "", systemPromptOptions: options }, { hasUI: false, sessionManager: { getBranch: () => branch } });
    if (!custom) branch.push({ type: "message", message: { role: "user" } }, { type: "message", message: { role: "assistant" } });
    return { options, result, active: [...active] };
  };
  return Object.assign(turn, { tools, compact: () => { branch.push({ type: "compaction" }); }, request: (messages: unknown[]) => handlers.get("context_with_system")!({ type: "context_with_system", messages }) });
}

describe("extension", () => {
  it("adds selected work only to the current request without retaining it in prompt state", async () => {
    let selected: string | undefined = "SELECTED-WORK";
    const turn = load((await withMemory()).thread().context, undefined, () => selected);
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
    // A nudge stays where it was, so the request keeps starting as the one before it did.
    expect(turn.request(history)).toBeUndefined();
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

  it("puts WAKE and the page index in the prompt, and recall in the turn of the first message and the first after a compaction", async () => {
    const m = await withMemory();
    const { context, view, threadId } = m.thread();
    const past = view.own.createThread({ interface: "web" });
    const entry = view.own.appendEntry(past.id, { piId: "x", role: "user", data: {}, text: "my sourdough starter died" });
    const line = lineOn(view.own, "Sourdough", "{user}'s sourdough starter is called Gerald", { thread: past.id, entry });
    view.own.putWake("Ada is baking again.", "sleep");
    const owner = m.memory.openOwnerView(m.user.id);
    owner.general.edit("p:sourdough", { text: `${owner.general.get("p:sourdough", { raw: true })!.text}\n- Rye flour works best for my starter` }, `user:${m.user.id}`);

    const turn = load(context);
    const { options, result, active } = await turn("how is the sourdough starter?");
    expect(options.sections.wake).toBe("Ada is baking again.");
    expect(options.sections.pages).toBe("- [p:sourdough] Sourdough: About Sourdough");
    expect(options.sections.notice).toBeUndefined();
    expect(active).toContain("remember");
    const first = result.message.content as string;
    expect(first).toMatch(new RegExp(`<recall>[\\s\\S]*\\[p:sourdough\\] "Sourdough"\\n- \\[${line}\\] Ada's sourdough starter is called Gerald\\n- \\[l:[0-9a-f]+\\] Rye flour works best`));
    expect(first).toContain("You last talked");
    expect(JSON.stringify(options.sections)).not.toContain("Gerald");
    expect(threadId).not.toBe(past.id);
    // A later message of the thread brings no recall: the agent calls `recall` when the subject changes.
    expect(JSON.stringify((await turn("and the sourdough starter's name?")).result ?? "")).not.toContain("<recall>");
    // A hidden run never recalls, even as a thread's first.
    expect(JSON.stringify((await load(m.thread().context)("", { customType: "lyrica-report", content: "the sourdough starter report" })).result ?? "")).not.toContain("<recall>");
    // After a compaction the next message recalls once more, and only that one.
    turn.compact();
    expect((await turn("what was the sourdough starter called?")).result.message.content).toContain("called Gerald");
    expect(JSON.stringify((await turn("the sourdough starter again")).result ?? "")).not.toContain("<recall>");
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

  it("offers remember no field for a tag: a line has a page and its text, nothing else", async () => {
    const m = await withMemory();
    const t = m.thread();
    let remember: { parameters: { properties: { lines: { items: { properties: object } } } } } | undefined;
    const pi = { registerTool: (tool: { name: string }) => { if (tool.name === "remember") remember = tool as never; } } as unknown as ExtensionAPI;
    registerMemoryTools(pi, t.view, () => ({ threadId: t.threadId, user: { id: m.user.id, profile } }) as never);
    expect(Object.keys(remember!.parameters.properties.lines.items.properties)).toEqual(["page", "summary", "text", "replaces"]);
  });

  it("attributes remembered facts to the user message or external tool result, never a memory tool result", async () => {
    const m = await withMemory();
    const t = m.thread();
    let rememberTool: { execute: (id: string, params: unknown, signal: unknown, update: unknown, ctx: unknown) => Promise<unknown> } | undefined;
    const pi = { registerTool: (tool: { name: string }) => { if (tool.name === "remember") rememberTool = tool as never; } } as unknown as ExtensionAPI;
    registerMemoryTools(pi, t.view, () => ({ threadId: t.threadId, user: { id: m.user.id, profile } }) as never);
    const entries: unknown[] = [
      { type: "message", id: "u1", timestamp: "2026-12-20T10:00:00Z", message: { role: "user", content: "I moved to Lisbon." } },
      { type: "message", id: "tr1", timestamp: "2026-12-20T10:00:01Z", message: { role: "toolResult", toolName: "recall", content: [{ type: "text", text: "nothing" }] } },
    ];
    const toolCtx = { sessionManager: { getEntries: () => entries } };
    await rememberTool!.execute("c1", { lines: [{ page: "Home", summary: "Where Ada lives", text: "{user} moved to Lisbon." }] }, undefined, undefined, toolCtx);
    const userEntry = t.view.own.entryPage(t.threadId, { limit: 10 }).entries.find((e) => (e.data as { id?: string }).id === "u1")!;
    const saved1 = t.view.own.get("p:home")!.lines![0]!;
    expect(saved1.sources).toEqual([`e:${t.threadId}#${userEntry.n}`]);

    // A non-memory tool result (like read) is a valid source when it came after the user message.
    entries.push(
      { type: "message", id: "tr2", timestamp: "2026-12-20T10:00:02Z", message: { role: "toolResult", toolName: "read", content: [{ type: "text", text: "port: 5432" }] } },
      { type: "message", id: "tr3", timestamp: "2026-12-20T10:00:03Z", message: { role: "toolResult", toolName: "read_memory", content: [{ type: "text", text: "old line" }] } },
    );
    await rememberTool!.execute("c2", { lines: [{ page: "p:home", text: "The server runs on port 5432." }] }, undefined, undefined, toolCtx);
    const readEntry = t.view.own.entryPage(t.threadId, { limit: 10 }).entries.find((e) => (e.data as { id?: string }).id === "tr2")!;
    const saved2 = t.view.own.get("p:home")!.lines!.find((l) => l.text.includes("5432"))!;
    expect(saved2.sources).toEqual([`e:${t.threadId}#${readEntry.n}`]);
  });

  describe("the page about the user", () => {
    const about = (store: PoolStore, text: string, by: Author) => store.addLine(store.get(ABOUT_USER)?.id ?? store.createPage({ slug: "about-user", title: "About Ada", summary: "who Ada is" }, by), text, { author: by });

    it("is in the prompt when it has lines, and absent otherwise", async () => {
      const m = await withMemory();
      expect((await load(m.thread().context)("hi")).options.sections.about).toBeUndefined();
      const owner = m.memory.openOwnerView(m.user.id);
      about(owner.general, "{user} can't stand being called sweetie.", `user:${m.user.id}`);
      expect((await load(m.thread().context)("hi")).options.sections.about).toBe("- Ada can't stand being called sweetie.");
      // In a project it is there only with the project's Outside memory on.
      const { view } = m.thread();
      const project = view.own.createThread({ interface: "web", project: true, title: "Boat" });
      const inProject = { ...m.thread().context, view, threadId: view.own.createThread({ interface: "web", parent: project.id, child: true }).id };
      const off = (await load(inProject)("hi")).options.sections;
      expect([off.about, off.wake]).toEqual([undefined, undefined]);
      view.own.setOutsideMemory(project.id, true);
      expect((await load(inProject)("hi")).options.sections.about).toContain("sweetie");
      owner.close();
    });

    it("is there to save on before it has a line, by its ID, outside a project only", async () => {
      const m = await withMemory();
      const t = m.thread();
      const at = scopeOf(t.view, t.threadId);
      expect(saveLine(t.view, at, { page: ABOUT_USER, text: "{user} can't stand being called sweetie." }, { author: "lyrica", thread: t.threadId }).said).toContain(`on [${ABOUT_USER}]`);
      expect((await load(m.thread().context)("hi")).options.sections.about).toBe("- Ada can't stand being called sweetie.");
      // The agent made it, so sleep may tidy it: it isn't the user's own words.
      expect(t.view.own.get(ABOUT_USER)).toMatchObject({ title: "About Ada", user: false });
      const project = t.view.own.createThread({ interface: "web", project: true, title: "Boat" });
      const child = t.view.own.createThread({ interface: "web", parent: project.id, child: true }).id;
      expect(() => saveLine(t.view, scopeOf(t.view, child), { page: ABOUT_USER, text: "{user} sails." }, { author: "lyrica", thread: child })).toThrow(/no page p:about-user here/);
    });

    it("replaces a line only where the thread writes: never an outside line from a project, nor a project's from outside", async () => {
      const m = await withMemory();
      const t = m.thread();
      const own = t.view.own;
      const outside = saveLine(t.view, scopeOf(t.view, t.threadId), { page: ABOUT_USER, text: "{user} drinks tea." }, { author: "lyrica", thread: t.threadId }).id!;
      const project = own.createThread({ interface: "web", project: true, title: "Boat" });
      own.setOutsideMemory(project.id, true);
      const child = own.createThread({ interface: "web", parent: project.id, child: true }).id;
      const inside = saveLine(t.view, scopeOf(t.view, child), { page: "Hull", summary: "the hull", text: "The hull is oak." }, { author: "lyrica", thread: child }).id!;
      // With or without a page named, the line of the other scope is not there to replace.
      for (const page of ["Some new title", "Hull"]) expect(() => saveLine(t.view, scopeOf(t.view, child), { page, summary: "s", text: "{user} drinks coffee.", replaces: outside }, { author: "lyrica", thread: child })).toThrow(/no line .* here to replace/);
      expect(() => saveLine(t.view, scopeOf(t.view, t.threadId), { page: "Boats", summary: "s", text: "The hull is pine.", replaces: inside }, { author: "lyrica", thread: t.threadId })).toThrow(/no line .* here to replace/);
      expect(own.get(outside)!.text).toBe("Ada drinks tea.");
      expect(own.get(inside)!.text).toBe("The hull is oak.");
      // In its own scope a line is replaced as before.
      expect(saveLine(t.view, scopeOf(t.view, child), { page: "Hull", text: "The hull is larch.", replaces: inside }, { author: "lyrica", thread: child }).said).toContain("Saved");
    });

    it("puts the private page before the general one, both whole", async () => {
      const m = await withMemory();
      const owner = m.memory.openOwnerView(m.user.id);
      about(owner.general, "General: {user} likes rye bread.", `user:${m.user.id}`);
      about(owner.private, "Private: {user} is seeing a therapist on Tuesdays.", `user:${m.user.id}`);
      // Each page at its cap: the section holds both, so nothing is cut.
      const fill = (store: PoolStore) => { for (let i = 0; store.get(ABOUT_USER)!.text.length + 203 <= MEMORY_CAPS.about; i++) about(store, `${i} `.padEnd(200, "x"), `user:${m.user.id}`); };
      fill(owner.general); fill(owner.private);
      const both = (await load(m.thread("private").context)("hi")).options.sections.about!;
      expect(both).toBe(`${owner.private.get(ABOUT_USER)!.text}\n\n${owner.general.get(ABOUT_USER)!.text}`);
      expect(both.startsWith("- Private: Ada is seeing a therapist on Tuesdays.")).toBe(true);
      owner.close();
    });

    it("never gives a general thread the private page", async () => {
      const m = await withMemory();
      const owner = m.memory.openOwnerView(m.user.id);
      about(owner.private, "Private: {user} is seeing a therapist on Tuesdays.", `user:${m.user.id}`);
      const { options, result } = await load(m.thread("general").context)("therapist on Tuesdays?");
      expect(options.sections.about).toBeUndefined();
      expect(JSON.stringify([options, result])).not.toContain("therapist");
      about(owner.general, "General: {user} likes rye bread.", `user:${m.user.id}`);
      expect((await load(m.thread("general").context)("hi")).options.sections.about).toBe("- General: Ada likes rye bread.");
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
  it("sets the prompt only for a model the turn falls back to: the turn's message is the time alone, and the agent's tools stay", async () => {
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
      repository: async () => true, plainPrompt: (provider) => provider === "claude-plan-1" })(pi);
    const turn = async (provider: string) => {
      const options = { cwd: "/", selectedTools: [], sections: {} as Record<string, string> };
      const result = await handlers.get("before_agent_start")!({ type: "before_agent_start", messageType: "user", prompt: "sing me a song", systemPrompt: "", systemPromptOptions: options }, { hasUI: false, model: { provider, id: "claude-opus" } });
      return { options, result };
    };
    const plain = await turn("claude-plan-1");
    expect(plain.result.message).toMatchObject({ customType: "lyrica-turn", display: false });
    expect(plain.result.message.content).toMatch(/^It is Friday, 4 December 2026 at \d\d:\d\d \(.+\)\.$/);
    // Claude's provider drops the prompt; a turn that falls back to another model keeps it, so it has the persona and what the agent knows.
    expect(plain.options).toMatchObject({ customPrompt: "She is Lyrica." });
    expect(plain.options.sections.user).toContain("Ada");
    expect(plain.options.sections.tools).toContain("Read file contents, git state");
    expect(active).toContain("remember");
    const messages = [{ role: "user", content: "Hello", timestamp: 1 }];
    expect(handlers.get("context_with_system")!({ type: "context_with_system", messages }, { model: { provider: "claude-plan-1" } })).toBeUndefined();
    // Another model of the thread's gets the agent's prompt as before.
    const full = await turn("openrouter");
    expect(full.options).toMatchObject({ customPrompt: "She is Lyrica." });
    expect(full.result.message.content).toContain('<topic id="music">');
  });
});
