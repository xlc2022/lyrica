import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { DEFAULT_THREADS_LIMITS, MEMORY_CAPS, PRONOUN_PRESETS, scopeOf, type Persona, type Profile } from "@lyrica/core";
import { Type } from "typebox";
import { afterEach, describe, expect, it } from "vitest";
import { CODING_GUIDELINE, OUTPUT_TO_FILE, createLyricaExtension, createThreadsExtension, createTopExtension, createTurnToolsExtension, ASK_NUDGE, recordEntries, type LyricaOptions, type ThreadContext } from "../src/index.ts";
import { CARRY_ON } from "../src/turn-tools.ts";
import { ContextMeter } from "../src/context.ts";
import { setToolsOff } from "../src/gate.ts";
import { withMemory } from "./helpers.ts";
import { saveLine } from "../src/tools.ts";

// Runs the extension inside a real Pi session against pi-ai's fake model, and
// records what the model receives on each turn.

const persona: Persona = {
  core: [{ path: "SOUL.md", text: "She is Lyrica." }],
  topics: [{ id: "music", summary: "", triggers: ["song"], priority: 2, text: "Music is structured feeling." }],
};
const profile: Profile = { displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] };

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

type Step = (ctx: { messages: unknown[] }) => ReturnType<typeof fauxAssistantMessage> | Promise<ReturnType<typeof fauxAssistantMessage>>;

/** A Pi session for the thread, run by pi-ai's fake model, with its entries recorded in the pool. */
async function session(thread: ThreadContext, steps?: Step[], extra: ExtensionFactory[] = [], dir = mkdtempSync(join(tmpdir(), "lyrica-pi-")), opts: Partial<LyricaOptions> = {}) {
  dirs.push(dir);
  const seen: { system: string; turn: string; last: string; all: string[] }[] = [];
  const faux = fauxProvider({ provider: "faux", models: [{ id: "echo" }] });
  const record = (ctx: { messages: unknown[] }) => {
    const text = (m: unknown) => JSON.stringify(m);
    seen.push({
      system: ctx.messages.filter((m) => (m as { role: string }).role === "system").map(text).join("\n"),
      // This turn's messages only: from the last that carries the time.
      turn: ctx.messages.slice(Math.max(0, ctx.messages.findLastIndex((m) => text(m).includes("<time>")))).map(text).join("\n"),
      last: text(ctx.messages.findLast((m) => (m as { role: string }).role === "user")),
      // Every message as sent, for whether a request starts with the one before it (what a prompt cache reuses).
      all: ctx.messages.map(text),
    });
  };
  const reply: Step = (ctx) => { record(ctx); return fauxAssistantMessage("ok"); };
  faux.setResponses((steps ?? [reply, reply]).map((step) => (ctx: { messages: unknown[] }) => { if (steps) record(ctx); return step(ctx); }));

  let minute = 0;
  const lyrica = createLyricaExtension(thread, {
    persona: () => persona, profile: () => profile, now: () => new Date(Date.UTC(2026, 9, 9, 12, minute++)), ...opts,
  });
  const loader = new DefaultResourceLoader({
    cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [(pi) => pi.registerProvider(faux.provider), lyrica, ...extra, lyrica.finish, createTopExtension()],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: dir, agentDir: dir, resourceLoader: loader,
    sessionManager: SessionManager.inMemory(dir, undefined, thread.view.own.loadEntries(thread.threadId) as never),
    noTools: "builtin",
    // Keeps only the latest message when compacting, so a short test session can compact.
    settingsManager: SettingsManager.inMemory({ compaction: { keepRecentTokens: 1 } }),
  });
  await session.bindExtensions({});
  await session.setModel(faux.getModel());
  recordEntries(session, thread.view.own, thread.threadId);
  return { session, seen };
}

describe("in a Pi session", () => {
  it("records the user entry before a hanging model answers, without duplicating it at turn end", async () => {
    const thread = (await withMemory()).thread().context;
    let finish!: (reply: ReturnType<typeof fauxAssistantMessage>) => void;
    let started!: () => void;
    const called = new Promise<void>((resolve) => { started = resolve; });
    const { session: s } = await session(thread, [() => new Promise((resolve) => {
      finish = resolve;
      started();
    })]);
    let ended = false;
    s.subscribe((e) => { if (e.type === "turn_end") ended = true; });
    const turn = s.prompt("keep this message");
    try {
      await called;
      expect(ended).toBe(false);
      const users = () => thread.view.own.loadEntries(thread.threadId).filter((e) =>
        (e as { message?: { role: string } }).message?.role === "user");
      const before = users();
      expect(before).toHaveLength(1);
      expect(thread.view.own.lastEntry(thread.threadId, ["user"])?.text).toBe("keep this message");
      finish(fauxAssistantMessage("Done."));
      await turn;
      expect(ended).toBe(true);
      expect(users()).toEqual(before);
    } finally {
      finish?.(fauxAssistantMessage("Done."));
      await turn;
      s.dispose();
    }
  });

  it("survives a failed early record and records the user entry at turn end", async () => {
    const thread = (await withMemory()).thread().context;
    const store = thread.view.own;
    const append = store.appendEntry.bind(store);
    let failed = 0;
    // The first write, the early one right after send, fails as a locked store would.
    store.appendEntry = ((...args: Parameters<typeof append>) => {
      if (failed++ === 0) throw new Error("store locked");
      return append(...args);
    }) as typeof store.appendEntry;
    const errors: string[] = [];
    const log = console.error;
    console.error = (line: string) => { errors.push(String(line)); };
    const { session: s } = await session(thread, [() => fauxAssistantMessage("Done.")]);
    try {
      await s.prompt("keep this anyway");
    } finally {
      console.error = log;
      s.dispose();
    }
    expect(errors.some((e) => e.includes("recording a sent message failed (Error)"))).toBe(true);
    expect(errors.join("\n")).not.toContain("keep this anyway");
    expect(store.loadEntries(thread.threadId).filter((e) => (e as { message?: { role: string } }).message?.role === "user")).toHaveLength(1);
  });

  it("keeps the system prompt identical across turns and sends the time as a message", async () => {
    const { session: s, seen } = await session((await withMemory()).thread().context);
    try {
      await s.prompt("sing me a song");
      await s.prompt("another song, please");
    } finally {
      s.dispose();
    }
    expect(seen).toHaveLength(2);
    const [first, second] = seen;
    expect(first!.system).toContain("She is Lyrica.");
    expect(first!.system).toContain("You are talking with Ada (pronouns: she/her).");
    expect(first!.system).not.toContain("<time>");
    expect(first!.system).not.toContain("expert coding assistant");
    expect(second!.system).toBe(first!.system);
    expect(first!.turn).toContain("12:00");
    expect(second!.turn).toContain("12:01");
    // A topic comes with the message that first routes it, and isn't sent again while the agent has it.
    expect(first!.system).not.toContain("<topic");
    expect(first!.turn).toContain('<topic id=\\"music\\">');
    expect(second!.turn).not.toContain("<topic");
  });

  it("keeps the top as the model has it while memory changes, until a compaction rebuilds it with the changes", async () => {
    const m = await withMemory();
    const thread = m.thread();
    const answers = (n: number) => Array.from({ length: n }, () => () => fauxAssistantMessage("ok"));
    const dir = mkdtempSync(join(tmpdir(), "lyrica-pi-"));
    const { session: s1, seen: before } = await session(thread.context, answers(2), [], dir);
    try {
      await s1.prompt("hello");
      thread.view.own.putWake("Ada is baking again.", "sleep");
      await s1.prompt("what's new?");
    } finally {
      s1.dispose();
    }
    // A reopened session reads the top and what the agent was told from the stored turn messages. Compacting asks the model for summaries too.
    const { session: s2, seen: after } = await session(thread.context, answers(8), [], dir);
    try {
      await s2.prompt("and now?");
      await s2.compact("Earlier: greetings.");
      await s2.prompt("after the summary");
    } finally {
      s2.dispose();
    }
    // The agent's turns, not the requests that write the summary.
    const [first, changed, again, rebuilt] = [...before, ...after].filter((x) => x.system.includes("She is Lyrica."));
    expect(changed!.system).toBe(first!.system);
    expect(changed!.turn).toContain("These sections of your system prompt changed");
    expect(changed!.turn).toContain("Ada is baking again.");
    expect(again!.system).toBe(first!.system);
    expect(again!.turn).not.toContain("baking");
    expect(rebuilt!.system).toContain("Ada is baking again.");
    expect(rebuilt!.turn).not.toContain("These sections");
  });

  it("says that older notes no longer apply when the top is renewed while they are still in the conversation", async () => {
    const m = await withMemory();
    const thread = m.thread();
    let n = 0;
    // Recall goes off on the second turn; on the third it is back and the persona core changes, which renews the top.
    const change: ExtensionFactory = (pi) => { pi.on("before_agent_start", (event, ctx) => {
      n++;
      setToolsOff(pi, ctx, "test", n === 2 ? ["recall"] : []);
      if (n >= 3) event.systemPromptOptions.customPrompt += " She is cheerful.";
    }); };
    const { session: s, seen } = await session(thread.context, Array.from({ length: 5 }, () => () => fauxAssistantMessage("ok")), [change]);
    try {
      await s.prompt("hello");
      await s.prompt("no searching");
      thread.view.own.putWake("Ada is baking again.", "sleep");
      await s.prompt("search again");
      await s.prompt("and now?");
      thread.view.own.putWake("Ada is cycling.", "sleep");
      await s.prompt("anything else?");
    } finally {
      s.dispose();
    }
    const [, off, renewed, after, later] = seen;
    expect(off!.turn).toContain("These tools are off for now");
    expect(renewed!.system).toContain("baking");
    expect(renewed!.turn).toContain("Earlier prompt updates, and earlier notes that a tool is off or on, no longer apply");
    expect(renewed!.turn).not.toContain("baking");
    expect(after!.turn).not.toContain("prompt-update");
    expect(later!.turn).toContain("cycling");
    expect(later!.turn).not.toContain("back on");
  });

  it("sends no page index again when a saved line only changes which page is newest", async () => {
    const m = await withMemory();
    const thread = m.thread();
    const store = thread.view.own;
    const source = store.appendEntry(store.createThread({ interface: "web" }).id, { piId: "s", role: "user", data: {}, text: "Notes." });
    for (const title of ["Bike", "Garden"]) saveLine(thread.view, scopeOf(thread.view, thread.threadId), { page: title, summary: `About the ${title}`, text: `The ${title} is green` }, { author: "lyrica", source });
    const { session: s, seen } = await session(thread.context);
    try {
      await s.prompt("hello");
      saveLine(thread.view, scopeOf(thread.view, thread.threadId), { page: "p:bike", text: "The bike has a new chain" }, { author: "lyrica", source });
      await s.prompt("what's new?");
    } finally {
      s.dispose();
    }
    expect(seen[0]!.system).toContain("About the Garden");
    expect(seen[1]!.turn).not.toContain("prompt-update");
  });

  it("after a persona change rebuilds the top, doesn't send its sections again as updates", async () => {
    const m = await withMemory();
    const thread = m.thread();
    let n = 0;
    // From the third turn the persona core and another section change together.
    const change: ExtensionFactory = (pi) => { pi.on("before_agent_start", (event) => {
      const options = event.systemPromptOptions;
      const later = ++n >= 3;
      options.sections = { ...options.sections, mood: later ? "calm" : "busy" };
      if (later) options.customPrompt = `${options.customPrompt} She is cheerful.`;
    }); };
    const { session: s, seen } = await session(thread.context, Array.from({ length: 4 }, () => () => fauxAssistantMessage("ok")), [change]);
    try {
      await s.prompt("hello");
      thread.view.own.putWake("Ada is baking again.", "sleep");
      await s.prompt("what's new?");
      await s.prompt("and now?");
      await s.prompt("anything else?");
    } finally {
      s.dispose();
    }
    const [, changed, rebuilt, after] = seen;
    expect(changed!.turn).toContain("These sections of your system prompt changed");
    expect(rebuilt!.system).toContain("She is cheerful.");
    expect(rebuilt!.system).toContain("calm");
    expect(after!.system).toBe(rebuilt!.system);
    expect(after!.turn).not.toContain("These sections");
  });

  it("keeps the tools the model has when one is switched off, refuses it, and says so in the turn", async () => {
    const thread = (await withMemory()).thread().context;
    let off = false;
    let ran = 0;
    // A tool switched off by a reason of its own, as a setting or a reopened session's gate does.
    const probe: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "probe", label: "Probe", description: "Probe the thing.", parameters: Type.Object({}),
        execute: async () => { ran++; return { content: [{ type: "text" as const, text: "probed" }], details: undefined }; },
      });
      pi.on("before_agent_start", (_e, ctx) => setToolsOff(pi, ctx, "test", off ? ["probe"] : []));
    };
    const { session: s, seen } = await session(thread, [
      () => fauxAssistantMessage("ok"),
      () => fauxAssistantMessage([fauxToolCall("probe", {})]),
      (ctx) => fauxAssistantMessage(JSON.stringify(ctx.messages.at(-1))),
      () => fauxAssistantMessage("ok"),
    ], [probe]);
    try {
      await s.prompt("hello");
      off = true;
      await s.prompt("probe it");
      off = false;
      await s.prompt("and now?");
    } finally {
      s.dispose();
    }
    const [first, offTurn, refused, back] = seen;
    expect(offTurn!.system).toBe(first!.system);
    expect(refused!.system).toBe(first!.system);
    expect(back!.system).toBe(first!.system);
    expect(offTurn!.turn).toContain("These tools are off for now");
    expect(offTurn!.turn).toContain("probe");
    expect(ran).toBe(0);
    expect(refused!.turn).toContain("probe is off in this conversation for now");
    expect(back!.turn).toContain("These tools are back on: probe.");
  });

  it("lets a held tool work again once what had it off lets go in the middle of the turn", async () => {
    const thread = (await withMemory()).thread().context;
    let turn = 0, ran = 0, letGo = () => {};
    const probe: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "probe", label: "Probe", description: "Probe the thing.", parameters: Type.Object({}),
        execute: async () => { ran++; return { content: [{ type: "text" as const, text: "probed" }], details: undefined }; },
      });
      pi.on("before_agent_start", (_e, ctx) => {
        setToolsOff(pi, ctx, "test", ++turn === 2 ? ["probe"] : []);
        letGo = () => setToolsOff(pi, ctx, "test", []);
      });
    };
    const { session: s } = await session(thread, [
      () => fauxAssistantMessage("ok"),
      // As Look's gate does once the turn falls back to a model without vision.
      () => { letGo(); return fauxAssistantMessage([fauxToolCall("probe", {})]); },
      () => fauxAssistantMessage("ok"),
    ], [probe]);
    try {
      await s.prompt("hello");
      await s.prompt("probe it");
    } finally {
      s.dispose();
    }
    expect(ran).toBe(1);
  });

  it("keeps the top when the user's time zone changes; the time line in the turn follows it", async () => {
    const { session: s, seen } = await session((await withMemory()).thread().context);
    try {
      profile.timeZone = "Europe/Vienna";
      await s.prompt("hello");
      profile.timeZone = "Asia/Tokyo";
      await s.prompt("and now?");
    } finally {
      delete profile.timeZone;
      s.dispose();
    }
    expect(seen[1]!.system).toBe(seen[0]!.system);
    expect(seen[0]!.turn).toContain("Europe/Vienna");
    expect(seen[1]!.turn).toContain("Asia/Tokyo");
    expect(seen[1]!.turn).not.toContain("These sections");
  });

  it("tells the agent a message from another thread arrived mid-turn, without changing what is stored", async () => {
    const thread = (await withMemory()).thread().context;
    let steer!: () => void;
    const { session: s, seen } = await session(thread, [
      () => { steer(); return fauxAssistantMessage([fauxToolCall("recall", { query: "login" })]); },
      () => fauxAssistantMessage("ok"),
    ]);
    steer = () => s.agent.steer({ role: "user", content: [{ type: "text", text: "[From t:abc]\n\nFYI: the tests pass." }], timestamp: Date.now() });
    try {
      await s.prompt("Fix the login bug.");
    } finally {
      s.dispose();
    }
    expect(seen[1]!.last).toContain("[From t:abc]\\n\\nThis arrived while you were working.");
    const stored = JSON.stringify(s.messages.filter((m) => m.role === "user"));
    expect(stored).toContain("[From t:abc]\\n\\nFYI");
    expect(stored).not.toContain("arrived while");
  });

  it("keeps the top when the folder commands start in changes, and tells the agent the new one in the turn", async () => {
    let cwd = "/workspace";
    // The workspace extension sets Pi's cwd option each turn to where the agent's commands start.
    const place: ExtensionFactory = (pi) => { pi.on("before_agent_start", (event) => { event.systemPromptOptions.cwd = cwd; }); };
    const { session: s, seen } = await session((await withMemory()).thread().context, undefined, [place]);
    try {
      await s.prompt("hello");
      cwd = "/workspace/repos/app";
      await s.prompt("and now?");
    } finally {
      s.dispose();
    }
    expect(seen[0]!.system).toContain("<cwd>\\n/workspace\\n</cwd>");
    expect(seen[1]!.system).toBe(seen[0]!.system);
    expect(seen[1]!.all.slice(0, seen[0]!.all.length)).toEqual(seen[0]!.all);
    expect(seen[1]!.turn).toContain("<cwd>\\n/workspace/repos/app\\n</cwd>");
  });

  it("tells a project chat its threads in the turn, again only when they change, never resending the project's instructions", async () => {
    const m = await withMemory();
    const chat = m.thread();
    chat.view.own.setProject(chat.threadId);
    chat.view.own.setProjectInstructions(chat.threadId, "Always measure in metric.", "lyrica");
    let lines = '- [t:a1] "Move DNS": working, last active 2026-10-09T12:00:00.000Z';
    const { session: s, seen } = await session(chat.context, Array.from({ length: 3 }, () => () => fauxAssistantMessage("ok")), [], undefined, { projectThreads: () => lines });
    try {
      await s.prompt("hello");
      lines = '- [t:a1] "Move DNS": idle, last active 2026-10-09T12:05:00.000Z';
      await s.prompt("how are they doing?");
      await s.prompt("and now?");
    } finally {
      s.dispose();
    }
    const [first, changed, same] = seen;
    expect(first!.system).toContain("Always measure in metric.");
    expect(first!.system).not.toContain("Move DNS");
    expect(first!.turn).toContain("working, last active");
    expect(changed!.system).toBe(first!.system);
    expect(changed!.turn).toContain("idle, last active");
    expect(changed!.turn).not.toContain("Always measure in metric.");
    expect(changed!.turn).not.toContain("These sections");
    expect(same!.turn).not.toContain("Move DNS");
  });

  it("tells a code thread its repositories in the turn again only when they change", async () => {
    let status = "garden/controller: feature/fix (base origin/main)\nAdd check";
    const { session: s, seen } = await session((await withMemory()).thread().context, Array.from({ length: 3 }, () => () => fauxAssistantMessage("ok")), [], undefined,
      { repository: async () => true, codeRepositories: async () => status });
    try {
      await s.prompt("fix the test");
      await s.prompt("and the docs");
      status = "garden/controller: feature/fix (base origin/main)\nFix docs\nAdd check";
      await s.prompt("push it");
    } finally {
      s.dispose();
    }
    const [first, same, changed] = seen;
    // As sent, in JSON.
    const json = (t: string) => JSON.stringify(t).slice(1, -1);
    expect(first!.turn).toContain(json("<repositories>\ngarden/controller: feature/fix (base origin/main)\nAdd check\n</repositories>"));
    expect(same!.turn).not.toContain("<repositories>");
    expect(changed!.turn).toContain(json("Fix docs\nAdd check\n</repositories>"));
  });

  it("gives the agent the coding guideline outside a project chat, and long output to a file only without the jobs tool", async () => {
    const m = await withMemory();
    const guidance = async (opts: Partial<LyricaOptions>, extensions: ExtensionFactory[] = []) => {
      const { session: s, seen } = await session(m.thread().context, [() => fauxAssistantMessage("ok")], extensions, undefined, opts);
      try { await s.prompt("hello"); } finally { s.dispose(); }
      return seen[0]!.system;
    };
    const jobs: ExtensionFactory = (pi) => { pi.registerTool({ name: "jobs", label: "jobs", description: "jobs", parameters: Type.Object({}), execute: async () => ({ content: [], details: undefined }) }); };
    const plain = await guidance({});
    expect(plain).toContain(CODING_GUIDELINE);
    expect(plain).toContain(OUTPUT_TO_FILE);
    const chat = await guidance({ projectThreads: () => undefined }, [jobs]);
    expect(chat).not.toContain(CODING_GUIDELINE);
    expect(chat).not.toContain(OUTPUT_TO_FILE);
  });

  it("keeps a nudge where it was, so the next turn's request starts with the one before it", async () => {
    const { session: s, seen } = await session((await withMemory()).thread().context, [
      () => fauxAssistantMessage(fauxThinking("Hmm.")),
      () => fauxAssistantMessage("Done."),
      () => fauxAssistantMessage("ok"),
    ], [createTurnToolsExtension()]);
    try {
      await s.prompt("hello");
      await s.prompt("and now?");
    } finally {
      s.dispose();
    }
    const [, retried, next] = seen;
    expect(retried!.all.join("\n")).toContain(CARRY_ON.slice(0, 30));
    expect(next!.all.slice(0, retried!.all.length)).toEqual(retried!.all);
  });

  it("lists in the top the guidance of a tool another extension turns on as the turn starts", async () => {
    let on = true;
    const probe: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "probe", label: "Probe", description: "Probe the thing.", parameters: Type.Object({}),
        promptSnippet: "probe the thing", promptGuidelines: ["Probe only when the person asks."],
        execute: async () => ({ content: [{ type: "text" as const, text: "probed" }], details: undefined }),
      });
      pi.on("session_start", (_e, ctx) => setToolsOff(pi, ctx, "test", ["probe"]));
      pi.on("before_agent_start", (_e, ctx) => setToolsOff(pi, ctx, "test", on ? [] : ["probe"]));
    };
    const { session: s, seen } = await session((await withMemory()).thread().context, undefined, [probe]);
    try {
      await s.prompt("hello");
      await s.prompt("and now?");
    } finally {
      s.dispose();
    }
    expect(seen[0]!.system).toContain("Probe only when the person asks.");
    expect(seen[1]!.system).toBe(seen[0]!.system);
    expect(seen[1]!.turn).not.toContain("These sections");
  });

  it("keeps a tool another extension turns off as the turn starts off, after the agent's own gate changed the tools", async () => {
    const m = await withMemory();
    const t = m.thread(undefined, { unlogged: true });
    let ran = 0;
    const probe: ExtensionFactory = (pi) => {
      pi.registerTool({
        name: "probe", label: "Probe", description: "Probe the thing.", parameters: Type.Object({}),
        execute: async () => { ran++; return { content: [{ type: "text" as const, text: "probed" }], details: undefined }; },
      });
      pi.on("before_agent_start", (_e, ctx) => setToolsOff(pi, ctx, "test", ["probe"]));
    };
    const { session: s } = await session(t.context, [() => fauxAssistantMessage([fauxToolCall("probe", {})]), () => fauxAssistantMessage("ok")], [probe]);
    try {
      await s.prompt("probe it");
    } finally {
      s.dispose();
    }
    expect(ran).toBe(0);
  });

  it("counts the sections other extensions set, and the tools they turn on, in the meter's tools", async () => {
    const meter = new ContextMeter();
    const workspace: ExtensionFactory = (pi) => { pi.on("before_agent_start", (event) => {
      event.systemPromptOptions.sections = { ...event.systemPromptOptions.sections, workspace: "w".repeat(20_000) };
    }); };
    const { session: s } = await session((await withMemory()).thread().context, undefined, [workspace], undefined, { meter });
    try {
      await s.prompt("hello");
    } finally {
      s.dispose();
    }
    meter.measure(null, 100_000, 0);
    expect(meter.report()!.parts.find((p) => p.name === "tools")!.tokens).toBeGreaterThan(5000);
  });

  it("keeps the tools' own prompt guidance", async () => {
    const { session: s, seen } = await session((await withMemory()).thread().context);
    try {
      await s.prompt("hello");
    } finally {
      s.dispose();
    }
    expect(seen[0]!.system).toContain("- recall: search memory");
    expect(seen[0]!.system).toContain("Save with remember, without asking, what the person would otherwise have to tell you again");
    expect(seen[0]!.system).toContain("write {user} where");
  });

  it("after a compaction, finds and pages through the agent's own thread's earlier messages, and is told where they are", async () => {
    const m = await withMemory();
    const thread = m.thread();
    let after = "", hit = "";
    const { session: s, seen } = await session(thread.context, [
      () => fauxAssistantMessage("ok"), () => fauxAssistantMessage("ok"), () => fauxAssistantMessage("ok"),
      // The compaction's summary requests.
      () => fauxAssistantMessage("summary"), () => fauxAssistantMessage("summary"),
      () => fauxAssistantMessage([fauxToolCall("recall", { query: "pistachio" })]),
      (ctx) => {
        after = JSON.stringify(ctx.messages.at(-1));
        hit = /\[(e:[^\]]+#\d+)\]/.exec(after)?.[1] ?? "";
        return fauxAssistantMessage([fauxToolCall("read_memory", { id: hit, page: "back" })]);
      },
      (ctx) => { after += JSON.stringify(ctx.messages.at(-1)); return fauxAssistantMessage("found it"); },
    ]);
    try {
      await s.prompt("The cake flavour is pistachio.");
      await s.prompt("And the frosting is lemon.");
      await s.prompt("Candles: seven.");
      await s.compact();
      await s.prompt("What flavour was the cake?");
    } finally {
      s.dispose();
    }
    const asked = seen.at(-3)!;
    expect(asked.system).toContain(`This thread's messages before the summary are stored as e:${thread.threadId}#1 to e:${thread.threadId}#`);
    expect(seen[0]!.system).not.toContain("before the summary");
    // recall finds the compacted message in the agent's own thread; paging back from it reads what came before, without it.
    expect(after).toMatch(new RegExp(`\\[e:${thread.threadId}#\\d+\\] \\(entry by Ada[^"]*pistachio`));
    const n = Number(hit.split("#")[1]);
    const paged = after.split("read_memory")[1]!;
    expect(paged).toContain(`[e:${thread.threadId}#${n - 1}]`);
    expect(paged).not.toContain(`[${hit}]`);
  });

  it("brings back in a new session what was remembered in an earlier one", async () => {
    const m = await withMemory();
    const first = m.thread();
    const { session: s1 } = await session(first.context, [
      () => fauxAssistantMessage(fauxToolCall("remember", { lines: [{ page: "Miso the cat", summary: "{user}'s cat", text: "{user}'s cat Miso hates the vacuum cleaner" }] }), { stopReason: "toolUse" }),
      () => fauxAssistantMessage("Noted."),
    ]);
    try {
      await s1.prompt("My cat Miso hates the vacuum cleaner.");
    } finally {
      s1.dispose();
    }
    const [hit] = first.view.own.search("Miso", { kinds: ["line"] });
    const line = first.view.own.get(hit!.id)!;
    // The line cites the message it came from, and is on the page the call named.
    const said = first.view.own.lastEntry(first.threadId, ["user"])!;
    expect(said.text).toBe("My cat Miso hates the vacuum cleaner.");
    expect(line).toMatchObject({ text: "Ada's cat Miso hates the vacuum cleaner", page: "p:miso-the-cat", sources: [said.id], origin: "lyrica" });
    expect(first.view.own.get("p:miso-the-cat")).toMatchObject({ title: "Miso the cat", summary: "Ada's cat" });
    expect(first.view.own.loadEntries(first.threadId).length).toBeGreaterThanOrEqual(4);

    const second = m.thread();
    const { session: s2, seen } = await session(second.context, [(ctx) => { void ctx; return fauxAssistantMessage("Miso!"); }, () => fauxAssistantMessage("Still Miso.")]);
    try {
      await s2.prompt("Should I vacuum today? Miso is around.");
      expect(seen[0]!.turn).toContain(JSON.stringify(`<recall>\n[p:miso-the-cat] "Miso the cat"\n- [${hit!.id}] Ada's cat Miso hates the vacuum cleaner`).slice(1, -1));
      // Only the thread's first message brings recall.
      await s2.prompt("And does Miso mind the vacuum tomorrow?");
      expect(seen[1]!.turn).not.toContain("<recall>");
    } finally {
      s2.dispose();
    }
    expect(second.view.own.loadEntries(second.threadId).length).toBeGreaterThanOrEqual(2);
  });

  it("doesn't save a line again word for word, makes a page only with its summary, points at a near match, and corrects in place", async () => {
    const m = await withMemory();
    const t = m.thread();
    const remember = (lines: { page: string; summary?: string; text: string; replaces?: string }[]) => () => fauxAssistantMessage(fauxToolCall("remember", { lines }), { stopReason: "toolUse" });
    const first = () => t.view.own.get("p:editor")!.lines![0]!.id;
    const { session: s, seen } = await session(t.context, [
      remember([{ page: "Editor", text: "{user} prefers tabs over spaces" }]),
      remember([{ page: "Editor", summary: "How {user} sets up an editor", text: "{user} prefers tabs over spaces" }]),
      remember([{ page: "editor", text: "{user} prefers tabs over spaces." }, { page: "p:editor", text: "x".repeat(MEMORY_CAPS.line + 1) }, { page: "Baking", summary: "What {user} bakes", text: "{user} bakes rye bread on Sundays" }]),
      remember([{ page: "p:editor", text: "{user} prefers spaces over tabs" }]),
      () => remember([{ page: "p:editor", text: "{user} prefers spaces over tabs, since the new job", replaces: first() }])(),
      () => remember([{ page: "p:editor", text: "{user} prefers spaces over tabs, since the new job", replaces: first() }])(),
      () => remember([{ page: "p:editor", text: "{user} keeps `/srv/app_data` open" }])(),
      () => remember([{ page: "p:editor", text: "{user} keeps `/srv/app-data` open", replaces: t.view.own.get("p:editor")!.lines!.at(-1)!.id }])(),
      () => fauxAssistantMessage("Noted."),
    ]);
    try {
      await s.prompt("Tabs, then rye, then actually spaces.");
    } finally {
      s.dispose();
    }
    const said = (i: number) => JSON.stringify(seen[i]);
    expect(said(1)).toContain("yet: to make it, give its summary too");
    expect(said(3)).toContain(`Already on [p:editor] as [${first()}], so not saved again.`);
    // One line over its size is refused by itself; the others of the call are saved.
    expect(said(3)).toMatch(/Not saved \(x{40}…\): a line holds at most 500 characters/);
    expect(t.view.own.search("rye Sundays", { kinds: ["line"] })).toHaveLength(1);
    expect(said(4)).toContain(`It reads much like [${first()}]: if it changes that line, save it again with replaces set to it.`);
    // The correction took the old line's place: its words stay in its history, and the repeated call saves nothing.
    const lines = t.view.own.get("p:editor")!.lines!;
    expect(lines.map((l) => l.text)).toEqual(["Ada prefers spaces over tabs, since the new job", "Ada prefers spaces over tabs",
      // A correction of one symbol is one too.
      "Ada keeps `/srv/app-data` open"]);
    expect(t.view.own.revisions(first()).map((r) => r.body.text)).toHaveLength(2);
    expect(said(6)).toContain(`Already on [p:editor] as [${first()}], so not saved again.`);
  });
});


describe("question and checklist recovery", () => {
  const host = { limits: DEFAULT_THREADS_LIMITS, start: async () => ({ id: "unused", link: "unused" }), message: async () => "started" as const, list: () => [], stepsChanged: () => {} };
  it("rebuilds a card from stringified options and corrects a bad state in the same turn", async () => {
    const t = (await withMemory()).thread().context;
    const options = [{ label: "Keep", consequence: "Keeps it." }, { label: "Remove", consequence: "Removes it." }];
    const { session: s } = await session(t, [
      () => fauxAssistantMessage([fauxToolCall("threads", { action: "ask", question: "Which?", options: JSON.stringify(options), recommended: "keep" })]),
      () => fauxAssistantMessage([fauxToolCall("threads", { action: "steps", steps: [{ text: "Check", state: "invalid-secret" }] })]),
      ctx => { const text = JSON.stringify(ctx.messages); expect(text).toContain("steps[0].state"); expect(text).toContain("todo, doing, done"); return fauxAssistantMessage([fauxToolCall("threads", { action: "steps", steps: [{ text: "Check", state: "doing" }] })]); },
      () => fauxAssistantMessage("Which route?\n- Keep\n- Remove"),
    ], [createThreadsExtension(t, host)]);
    try {
      await s.prompt("Prepare the work.");
      const q = t.view.own.openQuestion(t.threadId)!;
      expect(t.view.own.readAsk(t.threadId, q.n)).toMatchObject({ options, recommended: 0 });
      expect(t.view.own.steps(t.threadId)).toEqual([{ text: "Check", state: "doing" }]);
      expect(t.view.own.loadEntries(t.threadId).some((e: any) => e.customType === "lyrica-ask-nudge")).toBe(false);
    } finally { s.dispose(); }
  });

  for (const reply of ["Which route?\n\n- Keep\n- Remove", "- Keep\n- Remove\n\nWhich route?"]) {
    it(`sends one hidden follow-up for ${JSON.stringify(reply)} and drops it next turn`, async () => {
      const t = (await withMemory()).thread().context;
      const { session: s } = await session(t, [
        () => fauxAssistantMessage(reply),
        ctx => { expect(JSON.stringify(ctx.messages)).toContain(ASK_NUDGE); return fauxAssistantMessage(reply); },
        ctx => { expect(JSON.stringify(ctx.messages)).not.toContain(ASK_NUDGE); return fauxAssistantMessage("Done."); },
      ], [createThreadsExtension(t, host)]);
      try {
        await s.prompt("Choose a route.");
        const nudges = () => t.view.own.loadEntries(t.threadId).filter((e: any) => e.customType === "lyrica-ask-nudge");
        expect(nudges()).toHaveLength(1);
        expect(nudges()[0]).toMatchObject({ display: false });
        await s.prompt("Keep it.");
        expect(nudges()).toHaveLength(1);
      } finally { s.dispose(); }
    });
  }
  for (const reply of ["Any thoughts?", "- One\n- Two\n\nThe report is ready.\n\nHow was your day?"]) {
    it("does not nudge an ordinary reply", async () => {
      const t = (await withMemory()).thread().context;
      const { session: s } = await session(t, [() => fauxAssistantMessage(reply)], [createThreadsExtension(t, host)]);
      try {
        await s.prompt("Tell me about it.");
        expect(t.view.own.loadEntries(t.threadId).some((e: any) => e.customType === "lyrica-ask-nudge")).toBe(false);
      } finally { s.dispose(); }
    });
  }

});
