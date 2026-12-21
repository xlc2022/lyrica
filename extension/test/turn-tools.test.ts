import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage, fauxProvider, fauxThinking, fauxToolCall, type JsonObject } from "@earendil-works/pi-ai";
import { createAgentSession, DefaultResourceLoader, SessionManager, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { expect, it } from "vitest";
import { CALL_THE_TOOL, CARRY_ON, createTurnToolsExtension, createWaitForReportsExtension, CUT_OFF, CUT_WRAP_UP, WAIT_FOR_REPORTS, EMPTY_REPLY, NO_ROOM, TEXT_TOOL_CALL, TURN_TOOL_NOTICE, WRAP_UP, PLAIN_WRAP_UP, SAVED_TWICE } from "../src/turn-tools.ts";
import { createImageExtension, type ImageTools } from "../src/images.ts";
import { toMessages } from "../../daemon/src/messages.ts";

/** A small cap, so a test reaches it in a few requests; lyricad uses `MAX_TURN_TOOL_CALLS`. */
const CAP = 20;

async function scenario(calls: { name: string; args: JsonObject }[], prompts = 1, batch = false, stopReason: "toolUse" | "length" = "toolUse", extra: ExtensionFactory[] = [], wrapUps = ["Stopped at the limit: half done."]) {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-tool-limit-"));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "loop" }] });
  let executed = 0, requested = 0;
  const results: string[] = [];
  const asked: string[] = [];
  /** The tools the agent is offered now: the transcript declares them on system messages. */
  const offered = (ctx: { messages: unknown[] }) => {
    const on = new Set<string>();
    for (const m of ctx.messages as { role: string; toolsAdded?: { name: string }[]; toolsRemoved?: string[] }[]) {
      if (m.role !== "system") continue;
      for (const t of m.toolsAdded ?? []) on.add(t.name);
      for (const t of m.toolsRemoved ?? []) on.delete(typeof t === "string" ? t : (t as { name: string }).name);
    }
    return on.size;
  };
  /** Past the cap the agent's tools are off, and it writes where things stand. */
  const wrapUp = (ctx: { messages: unknown[] }) => (offered(ctx) ? undefined : (asked.push(JSON.stringify(ctx.messages.slice(-3))), fauxAssistantMessage(wrapUps.length > 1 ? wrapUps.shift()! : wrapUps[0]!)));
  const responses = calls.map(c => (ctx: { messages: unknown[] }) => { requested++; return wrapUp(ctx) ?? fauxAssistantMessage(fauxToolCall(c.name, c.args), { stopReason }); }).concat([() => { requested++; return fauxAssistantMessage("Done"); }]);
  faux.setResponses(batch ? [() => { requested++; return fauxAssistantMessage(calls.map(c => fauxToolCall(c.name, c.args)), { stopReason: "toolUse" }); }, (ctx: { messages: unknown[] }) => { requested++; return wrapUp(ctx) ?? fauxAssistantMessage("tools still on"); }] : responses);
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [createTurnToolsExtension(CAP), ...extra, pi => {
      pi.registerProvider(faux.provider);
      // `log` is a running job's output: each call returns more of it.
      // `remember` saves a new note each time, under a new ID.
      for (const name of ["search", "other", "threads", "bash", "log", "remember"]) pi.registerTool({ name, label: name, description: name,
        parameters: Type.Object({ query: Type.Optional(Type.String()), command: Type.Optional(Type.String()), background: Type.Optional(Type.Boolean()), nested: Type.Optional(Type.Object({ a: Type.Number(), b: Type.Number() })) }),
        execute: async (_id: string, args: { background?: boolean; query?: string }) => {
          executed++;
          // A background bash starts a new job each time, unless the running-jobs cap refuses it, the same way every time.
          if (name === "bash" && args.background) return args.query === "full" ? { content: [{ type: "text", text: "this thread already has 4 background commands running (j1, j2, j3, j4)" }], isError: true, details: {} }
            : { content: [{ type: "text", text: `started j${executed}` }], details: {} };
          return { content: [{ type: "text", text: name === "log" ? `line ${executed}` : name === "remember" ? `Saved [l:${executed.toString(16).padStart(8, "0")}] on [p:fixture].` : "result" }], details: {} };
        } });
    }, createImageExtension({ enabled: () => { executed++; throw new Error("must not execute"); }, call: () => ({}),
      models: { firstVideoModel: () => undefined, hasVideoModel: () => false, loraModels: () => ({ ids: [], names: [] }), imageModels: () => [], unlistedImageModels: () => [] } } as unknown as ImageTools)] });
  try {
    await loader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: "builtin" });
    try {
      await session.bindExtensions({});
      await session.setModel(faux.getModel());
      session.subscribe(e => { if (e.type === "tool_execution_end") results.push(JSON.stringify(e.result)); });
      for (let n = 0; n < prompts; n++) await session.prompt("Use tools");
      const entries = session.sessionManager.getEntries();
      const notices = entries.filter(e => e.type === "custom_message" && e.customType === TURN_TOOL_NOTICE);
      const shown = toMessages("test", "general", entries.map((data, n) => ({ data, n, createdAt: "2026-10-12" })));
      return { executed, requested, results, notices, shown, asked };
    } finally { session.dispose(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it("ends a looping model at the per-turn cap, shows the notice, and lets the agent say where things stand", async () => {
  const r = await scenario(Array.from({ length: CAP + 10 }, (_, i) => ({ name: i % 2 ? "search" : "other", args: { query: String(i) } })));
  expect(r.executed).toBe(CAP);
  // One more request, with no tools, for the agent's reply.
  expect(r.requested).toBe(CAP + 1);
  expect(r.asked).toHaveLength(1);
  expect(r.asked[0]).toContain(WRAP_UP);
  expect(r.notices).toHaveLength(1);
  const shown = JSON.stringify(r.shown);
  expect(shown).toContain("Turn stopped after `20` tool calls.");
  expect(shown).toContain("Stopped at the limit: half done.");
  expect(shown).not.toContain(WRAP_UP);
});

it("stops the turn when a tool call is cut off at the reply limit twice in a row, rather than re-issuing it again", async () => {
  // The shape seen on a nearly full window: each re-issued call cut off differently, so no repeat guard caught it.
  const r = await scenario(Array.from({ length: 12 }, (_, i) => ({ name: "threads", args: { query: `compact ${"x".repeat(i)}` } })), 1, false, "length");
  expect(r.executed).toBe(0);
  expect(r.requested).toBe(3);
  expect(r.asked).toHaveLength(1);
  expect(r.asked[0]).toContain(CUT_WRAP_UP);
  expect(JSON.stringify(r.shown)).toContain(CUT_OFF);
});

it("refuses a bare sleep in a project chat that waits for its threads' reports, and lets a command that does more than sleep through", async () => {
  const sleep = { name: "bash", args: { command: "sleep 120" } };
  const waits = await scenario([sleep, { name: "bash", args: { command: "sleep 5 && tail -n 3 build.log" } }], 1, false, "toolUse", [createWaitForReportsExtension(() => true)]);
  expect(waits.executed).toBe(1);
  expect(waits.results[0]).toContain(WAIT_FOR_REPORTS);
  const checks = await scenario([sleep], 1, false, "toolUse", [createWaitForReportsExtension(() => false)]);
  expect(checks.executed).toBe(1);
});

it("refuses the third identical call despite different object key order", async () => {
  const r = await scenario([
    { name: "search", args: { query: "same", nested: { a: 1, b: 2 } } },
    { name: "search", args: { nested: { b: 2, a: 1 }, query: "same" } },
    { name: "search", args: { query: "same", nested: { a: 1, b: 2 } } },
  ]);
  expect(r.executed).toBe(2);
  expect(r.results[2]).toContain("already have this result");
  expect(r.requested).toBe(4);
  expect(r.notices).toHaveLength(0);
});

it("refuses a third save of the same notes, though each save names a new note", async () => {
  const save = { name: "remember", args: { query: "the same note" } };
  const r = await scenario([save, save, save, save]);
  expect(r.executed).toBe(2);
  expect(r.results[2]).toContain(SAVED_TWICE);
  // A different note is saved as usual.
  expect((await scenario([save, { name: "remember", args: { query: "another note" } }, save])).executed).toBe(3);
});

it("refuses a third identical threads read by saying the thread's end wakes the parent", async () => {
  const read = { name: "threads", args: { query: "t:seeds", action: "read" } };
  const r = await scenario([read, read, read]);
  expect(r.executed).toBe(2);
  expect(r.results[2]).toContain("You already read this thread twice");
  expect(r.results[2]).toContain("wakes this thread, so you can end your turn now");
});

it("lets a plain sleep repeat, and a call made again after one, since time has passed, but not a repeat with no sleep between", async () => {
  const sleep = { name: "bash", args: { command: "sleep 60" } };
  const cat = { name: "bash", args: { command: "cat package.json" } };
  expect((await scenario([sleep, sleep, sleep, sleep])).executed).toBe(4);
  expect((await scenario([sleep, cat, sleep, cat, sleep, cat, sleep, cat])).executed).toBe(8);
  expect((await scenario([cat, cat, cat])).executed).toBe(2);
  expect((await scenario([cat, cat, cat], 1, true)).executed).toBe(2);
  const status = { name: "bash", args: { command: "sleep 60 && git status" } };
  expect((await scenario([status, status, status])).executed).toBe(2);
});

it("lets the same command start in the background again and again, in one batch or in turn: each is its own job", async () => {
  const job = { name: "bash", args: { command: "sleep 600", background: true } };
  expect((await scenario([job, job, job, job, job], 1, true)).executed).toBe(5);
  expect((await scenario([job, job, job, job])).executed).toBe(4);
  // Refused by the running-jobs cap the same way each time, it is a repeat like any other: the third is refused.
  const full = { name: "bash", args: { command: "tail -f build.log", background: true, query: "full" } };
  const r = await scenario([full, full, full]);
  expect(r.executed).toBe(2);
  expect(r.results[2]).toContain("already have this result");
});

it("lets a call be made again while its result keeps changing, as a running job's output does", async () => {
  const log = { name: "log", args: { query: "j3" } };
  expect((await scenario([log, log, log, log])).executed).toBe(4);
});

it("lets one tool run with changing arguments up to the turn's cap", async () => {
  const r = await scenario(Array.from({ length: CAP - 1 }, (_, i) => ({ name: "bash", args: { command: `echo ${i}` } })));
  expect(r.executed).toBe(CAP - 1);
  expect(JSON.stringify(r.shown)).not.toContain("Turn stopped");
});

it("validates missing required fields before executing", async () => {
  const r = await scenario([{ name: "image", args: {} }]);
  expect(r.executed).toBe(0);
  expect(r.results[0]).toContain('Validation failed for tool');
  expect(r.results[0]).toContain("action");
});


it("blocks calls past the cap within a single batch", async () => {
  const r = await scenario(Array.from({ length: CAP + 10 }, (_, i) => ({ name: i % 2 ? "search" : "other", args: { query: String(i) } })), 1, true);
  expect(r.executed).toBe(CAP);
  expect(r.requested).toBe(2);
  expect(r.asked).toHaveLength(1);
  expect(r.notices).toHaveLength(1);
});

it("resets the budget on the next prompt", async () => {
  // The response after the cap is the agent's wrap-up; the call after that runs on the next prompt.
  const r = await scenario(Array.from({ length: CAP + 2 }, (_, i) => ({ name: "search", args: { query: String(i) } })), 2);
  expect(r.executed).toBe(CAP + 1);
  expect(r.notices).toHaveLength(1);
  expect(r.requested).toBe(CAP + 3);
});

it("a wrap-up written as a tool call is asked for again in plain words", async () => {
  const leaked = '<tool_call> <function=threads> <parameter=action> steps </tool_call>';
  const r = await scenario(Array.from({ length: CAP + 10 }, (_, i) => ({ name: "search", args: { query: String(i) } })), 1, false, "toolUse", [], [leaked, "Stopped at the limit: half done."]);
  expect(r.asked).toHaveLength(2);
  expect(r.asked[1]).toContain(PLAIN_WRAP_UP);
  const shown = JSON.stringify(r.shown);
  expect(shown).toContain("Stopped at the limit: half done.");
  expect(shown).not.toContain(PLAIN_WRAP_UP);
  expect(shown).not.toContain(TEXT_TOOL_CALL);
});

it("a wrap-up written as a tool call twice ends with a notice", async () => {
  const leaked = '<tool_call> <function=threads> <parameter=action> steps </tool_call>';
  const r = await scenario(Array.from({ length: CAP + 10 }, (_, i) => ({ name: "search", args: { query: String(i) } })), 1, false, "toolUse", [], [leaked]);
  expect(r.asked).toHaveLength(2);
  expect(JSON.stringify(r.shown)).toContain(TEXT_TOOL_CALL);
});

/** The agent's replies, in order, to one prompt: what each request asked and what the thread shows. */
async function replies(responses: ReturnType<typeof fauxAssistantMessage>[]) {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-empty-reply-"));
  const faux = fauxProvider({ provider: "faux", models: [{ id: "think", reasoning: true }] });
  const asked: string[] = [];
  /** The thinking level each request went with. */
  const levels: string[] = [];
  let level = () => "";
  faux.setResponses(responses.map((r) => (ctx: { messages: unknown[] }) => { asked.push(JSON.stringify(ctx.messages)); levels.push(level()); return r; }));
  const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true,
    extensionFactories: [createTurnToolsExtension(), pi => {
      pi.registerProvider(faux.provider);
      level = () => pi.getThinkingLevel();
    }] });
  try {
    await loader.reload();
    const { session } = await createAgentSession({ cwd: dir, agentDir: dir, resourceLoader: loader, sessionManager: SessionManager.inMemory(dir), noTools: "builtin" });
    try {
      await session.bindExtensions({});
      await session.setModel(faux.getModel());
      session.setThinkingLevel("medium");
      await session.prompt("Build the terrain");
      const entries = session.sessionManager.getEntries();
      return { asked, levels, after: session.thinkingLevel, shown: toMessages("test", "general", entries.map((data, n) => ({ data, n, createdAt: "2026-10-20" }))) };
    } finally { session.dispose(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

it("asks the agent once to carry on after a reply with only thinking", async () => {
  const r = await replies([fauxAssistantMessage(fauxThinking("I'll write the terrain module next.")), fauxAssistantMessage("Terrain done.")]);
  expect(r.asked).toHaveLength(2);
  expect(r.asked[1]).toContain(CARRY_ON);
  const shown = JSON.stringify(r.shown);
  expect(shown).toContain("Terrain done.");
  expect(shown).not.toContain(CARRY_ON);
  expect(r.shown.some((m) => m.error)).toBe(false);
});

it("retries without thinking after thinking that ran to the reply limit, then thinks as before", async () => {
  const r = await replies([fauxAssistantMessage(fauxThinking("Planning the scaffold at length."), { stopReason: "length" }), fauxAssistantMessage("Scaffold written.")]);
  expect(r.asked).toHaveLength(2);
  expect(r.levels).toEqual(["medium", "off"]);
  expect(r.after).toBe("medium");
  expect(JSON.stringify(r.shown)).toContain("Scaffold written.");
});

it("keeps thinking on for the retry when the reply stopped on its own", async () => {
  const r = await replies([fauxAssistantMessage(fauxThinking("I'll write the terrain module next.")), fauxAssistantMessage("Terrain done.")]);
  expect(r.levels).toEqual(["medium", "medium"]);
});

it("fails the turn visibly when the retry has only thinking too", async () => {
  const r = await replies([fauxAssistantMessage(fauxThinking("Planning.")), fauxAssistantMessage(fauxThinking("Still planning.")), fauxAssistantMessage("never asked")]);
  expect(r.asked).toHaveLength(2);
  expect(r.shown.at(-1)).toMatchObject({ role: "assistant", error: EMPTY_REPLY });
});

it("counts only empty replies in a row: one after a reply that made a call gets its own carry-on", async () => {
  // GLM-5.3 on the nautica thread: an empty reply, a retry that made a call, then an empty reply again failed the turn.
  const r = await replies([
    fauxAssistantMessage(fauxThinking("She")),
    fauxAssistantMessage([fauxThinking("Reading the skill."), fauxToolCall("read", { path: "a.txt" })]),
    fauxAssistantMessage(fauxThinking("I")),
    fauxAssistantMessage("Done."),
  ]);
  expect(r.shown.some((m) => m.error)).toBe(false);
  expect(JSON.stringify(r.shown)).toContain("Done.");
});

it("says the context is too full when both replies ran into the reply limit while thinking", async () => {
  // A model that always thinks (GLM-5.3) thinks on the retry too, and a full window leaves it no room.
  const r = await replies([fauxAssistantMessage(fauxThinking("She"), { stopReason: "length" }), fauxAssistantMessage(fauxThinking("I"), { stopReason: "length" }), fauxAssistantMessage("never asked")]);
  expect(r.shown.at(-1)).toMatchObject({ role: "assistant", error: NO_ROOM });
});

const AS_TEXT = "Merging now.\n<tool_call>\n<function=bash>\n<parameter=command>\ngit merge main\n</parameter>\n</function>\n</tool_call>";

it("asks the agent once to make a tool call it wrote as text, instead of ending the turn", async () => {
  const r = await replies([fauxAssistantMessage(AS_TEXT), fauxAssistantMessage("Merged.")]);
  expect(r.asked).toHaveLength(2);
  expect(r.asked[1]).toContain(CALL_THE_TOOL);
  const shown = JSON.stringify(r.shown);
  expect(shown).toContain("Merged.");
  expect(shown).not.toContain(CALL_THE_TOOL);
  expect(r.shown.some((m) => m.error)).toBe(false);
});

it.each([
  ["GLM's arg_key and arg_value, closed", "Checking.\n<tool_call>bash\n<arg_key>command</arg_key>\n<arg_value>git status</arg_value>\n</tool_call>"],
  ["GLM's arg_key and arg_value, cut off", "Checking.\n<tool_call>bash<arg_key>command</arg_key><arg_value>npm test"],
  ["GLM's arg_key and arg_value, unwrapped", "Checking.\nbash<arg_key>command</arg_key><arg_value>ls</arg_value>"],
  ["Hermes' JSON, cut off", 'Checking.\n<tool_call>\n{"name": "bash", "arguments": {"command": "ls"'],
  ["Qwen's function, cut off in its tool_call", "Checking.\n<tool_call>\n<function=bash>\n<parameter=command>\nls"],
  ["a bare function, cut off", "Checking.\n<function=bash>\n<parameter=command>\nls"],
])("counts %s as a call written as text", async (_name, text) => {
  const r = await replies([fauxAssistantMessage(text), fauxAssistantMessage("Done.")]);
  expect(r.asked).toHaveLength(2);
  expect(r.asked[1]).toContain(CALL_THE_TOOL);
});

it("asks once about a call written as text after the agent's thinking, in the shape one server sent", async () => {
  const text = "<tool_call> <function=bash> <parameter=command> cd /workspace/repos/lyrica && git status </tool_call>";
  const r = await replies([fauxAssistantMessage([fauxThinking("Check the status first."), { type: "text", text }]), fauxAssistantMessage("Clean.")]);
  expect(r.asked).toHaveLength(2);
  expect(r.asked[1]).toContain(CALL_THE_TOOL);
});

it("fails the turn visibly when the retry writes its call as text too, and leaves ordinary replies alone", async () => {
  const twice = await replies([fauxAssistantMessage(AS_TEXT), fauxAssistantMessage(AS_TEXT)]);
  expect(twice.asked).toHaveLength(2);
  expect(JSON.stringify(twice.shown)).toContain(TEXT_TOOL_CALL);
  const plain = await replies([fauxAssistantMessage("Use `<tool_call>` tags only when the model needs them.")]);
  expect(plain.asked).toHaveLength(1);
  // A tag named in prose, with no call after it, is text too.
  const prose = await replies([fauxAssistantMessage("Some servers leave a <tool_call> tag in the reply.")]);
  expect(prose.asked).toHaveLength(1);
  // A call the agent quotes in code is its answer, not a call.
  const quoted = await replies([fauxAssistantMessage(`The leak looks like this:\n\n\`\`\`\n${AS_TEXT}\n\`\`\`\n\nand \`<function=x><parameter=a>1</parameter></function>\` inline.`)]);
  expect(quoted.asked).toHaveLength(1);
  expect(quoted.shown.some((m) => m.error)).toBe(false);
});
