import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { DEFAULT_THREADS_LIMITS, PROJECT_CHAT_GUIDELINES, PROJECT_THREAD_GUIDELINES, type Persona } from "@lyrica/core";
import { describe, expect, it } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createLyricaExtension, createThreadsExtension, createSubagentExtension, BUILTIN_ROLES } from "../extension/src/index.ts";
import { CODE_GUIDELINES, CODING_GUIDELINE } from "../extension/src/code.ts";
import { withMemory } from "../extension/test/helpers.ts";

// Scripted evidence only. No environment variable can enable a real model here.
const persona: Persona = { core: [
  { path: "SOUL.md", text: "SOUL-SENTINEL" },
  { path: "STYLE.md", text: "STYLE-SENTINEL" },
  { path: "REGISTER.md", text: "REGISTER-SENTINEL" },
], topics: [{ id: "coding", text: "TOPIC-SENTINEL", summary: "", triggers: ["fixture"], priority: 1 }] };

/** Tools a thread with a repository once lost; registered ahead, so a turn that turned them off would show it. */
const KEPT_TOOLS = ["models", "download_model", "model_files", "image", "react"];

function fakePi() {
  const handlers = new Map<string, Function[]>();
  const tools = new Map<string, any>();
  let active = [...KEPT_TOOLS];
  const pi = {
    on: (name: string, handler: Function) => handlers.set(name, [...handlers.get(name) ?? [], handler]),
    registerTool: (tool: any) => { tools.set(tool.name, tool); active.push(tool.name); },
    getAllTools: () => [...new Set([...KEPT_TOOLS, ...tools.keys()])].map(name => ({ name })),
    getActiveTools: () => active,
    setActiveTools: (names: string[]) => { active = names; },
  } as unknown as ExtensionAPI;
  const sessionManager = { getBranch: () => [] };
  return { pi, tools, async turn(prompt: string, model?: { id: string; name: string }) {
    const options = { cwd: "/", customPrompt: "", selectedTools: [...active], sections: {} as Record<string, string> };
    const messages = [];
    for (const handler of handlers.get("before_agent_start") ?? []) {
      const result = await handler({ messageType: "user", prompt, systemPrompt: "", systemPromptOptions: options }, { hasUI: false, sessionManager, model });
      if (result?.message) messages.push(result.message.content);
    }
    return { options, text: JSON.stringify(options) + messages.join("\n"), active: [...active] };
  } };
}

describe("a thread with a repository, scripted", () => {
  it("gets the coding context and the whole persona from its first turn, keeps all its tools, and follows its repositories", async () => {
    const s = await withMemory();
    const t = s.thread();
    const own = t.view.own;
    own.setProject(t.threadId);
    own.setProjectInstructions(t.threadId, "INSTRUCTIONS-SENTINEL", "lyrica");
    // A project's thread reads the page about the user with Outside memory on; it gets no WAKE.
    own.setOutsideMemory(t.threadId, true);
    own.putWake("WAKE-SENTINEL", "sleep");
    own.addLine(own.aboutPage("lyrica"), "ABOUT-SENTINEL", { author: "lyrica" });
    let repository = true;
    let repoReads = 0;
    const f = fakePi();
    createLyricaExtension(t.context, { persona: () => persona, profile: () => s.user.profile, repository: async () => repository,
      repoRules: async () => "RULES-SENTINEL",
      codeRepositories: async () => { repoReads++; return "fixture: feature/fix\nFix addition"; } })(f.pi);

    const first = await f.turn("fixture");
    for (const part of ["SOUL-SENTINEL", "STYLE-SENTINEL", "REGISTER-SENTINEL"]) expect(first.options.customPrompt).toContain(part);
    for (const present of ["TOPIC-SENTINEL", "ABOUT-SENTINEL", "INSTRUCTIONS-SENTINEL", "RULES-SENTINEL", "fixture: feature/fix"]) expect(first.text).toContain(present);
    expect(first.text).toContain("check that a library is already used");
    expect(first.text).toContain("never end a reply on a plan or a promise");
    expect(first.text).toContain(CODING_GUIDELINE);
    for (const absent of ["Code task", "Goal, in the person's words", "code mode"]) expect(first.text).not.toContain(absent);
    for (const tool of KEPT_TOOLS) expect(first.active).toContain(tool);
    expect(repoReads).toBe(1);

    // The same repositories give the same stable prompt.
    const second = await f.turn("fixture again");
    expect(second.options.customPrompt).toBe(first.options.customPrompt);
    expect(second.options.sections.repo_rules).toBe(first.options.sections.repo_rules);
    expect(second.options.sections.tools).toBe(first.options.sections.tools);

    // On Claude, no execution guidelines.
    const claude = await f.turn("fixture", { id: "claude-opus-5-5", name: "Claude Opus 5.5" });
    expect(claude.text).not.toContain("never end a reply on a plan or a promise");

    // The repository removed: the next turn has the persona and none of the coding sections.
    repository = false;
    const plain = await f.turn("fixture");
    for (const part of ["SOUL-SENTINEL", "STYLE-SENTINEL", "REGISTER-SENTINEL"]) expect(plain.options.customPrompt).toContain(part);
    for (const absent of ["RULES-SENTINEL", "fixture: feature/fix", CODE_GUIDELINES.slice(0, 60), "never end a reply on a plan or a promise"]) expect(plain.text).not.toContain(absent);
    expect(plain.text).toContain(CODING_GUIDELINE);
    for (const tool of KEPT_TOOLS) expect(plain.active).toContain(tool);
    // Added back: the next turn follows.
    repository = true;
    expect((await f.turn("fixture")).text).toContain("RULES-SENTINEL");
    t.view.close();
  });

  it("offers no action that turns a coding mode on", async () => {
    const s = await withMemory();
    const t = s.thread();
    const host = { limits: DEFAULT_THREADS_LIMITS, start: async () => { throw new Error("unused"); }, message: async () => "saved" as const, list: () => [] };
    const f = fakePi();
    createThreadsExtension(t.context, host)(f.pi);
    const actions = JSON.stringify(f.tools.get("threads").parameters.properties.action);
    expect(actions).not.toContain('"code"');
    t.view.close();
  });

  it("gives the coder its role prompt, the project's instructions and no persona", async () => {
    const s = await withMemory();
    const t = s.thread();
    t.view.own.setProject(t.threadId);
    t.view.own.setProjectInstructions(t.threadId, "PROJECT-SENTINEL", "lyrica");
    const child = t.view.own.createThread({ interface: "cli", parent: t.threadId, subagent: true });
    const context = { ...t.context, threadId: child.id };
    const coder = BUILTIN_ROLES.find(r => r.name === "coder")!;
    const sub = fakePi();
    createSubagentExtension(context, coder, { question: () => {}, note: () => true }, new Set(coder.tools))(sub.pi);
    const prompt = await sub.turn("fixture", { id: "qwen3.8-27b", name: "Qwen3.8 27B" });
    expect(prompt.text).toContain("PROJECT-SENTINEL");
    expect(prompt.text).toContain("never report success you didn't achieve");
    expect(prompt.text).toContain("never end a reply on a plan or a promise");
    expect(prompt.text).not.toContain("Code task");
    expect(prompt.text).not.toContain("SOUL-SENTINEL");
    const onClaude = await sub.turn("fixture", { id: "claude-opus-5-5", name: "Claude Opus 5.5" });
    expect(onClaude.text).not.toContain("never end a reply on a plan or a promise");
    t.view.close();
  });

  it("splits a larger build into threads in a project chat, and codes in place elsewhere", async () => {
    const s = await withMemory();
    const host = { limits: DEFAULT_THREADS_LIMITS, start: async () => { throw new Error("unused"); }, message: async () => "saved" as const, list: () => [] };
    const guidance = (context: typeof s.thread extends () => infer T ? T : never) => {
      const f = fakePi();
      createThreadsExtension((context as { context: Parameters<typeof createThreadsExtension>[0] }).context, host)(f.pi);
      return (f.tools.get("threads").promptGuidelines as string[]).join("\n");
    };
    const chat = s.thread();
    chat.view.own.setProject(chat.threadId);
    const split = PROJECT_CHAT_GUIDELINES.find(g => g.includes("then one thread per part starts"))!;
    expect(split).toContain("A small job (one feature or fix) keeps one thread");
    expect(split).toContain("splits even when the parts fit together");
    expect(split).not.toContain("code: true");
    expect(guidance(chat)).toContain(split);
    const plain = s.thread();
    expect(guidance(plain)).not.toContain(split);
    expect(PROJECT_THREAD_GUIDELINES.join("\n")).toContain("only the files your brief gives you");
    // Outside a project chat the agent codes in the thread itself.
    expect(CODING_GUIDELINE).toContain("code in this thread");
    expect(CODING_GUIDELINE).toContain("child thread for it only if the user asks for one");
    chat.view.close();
    plain.view.close();
  });

  it("has a repository fixture with a reproducible failing test", () => {
    const dir = mkdtempSync(join(tmpdir(), "lyrica-repository-fixture-"));
    try {
      cpSync(new URL("./fixtures/repository-thread/", import.meta.url), dir, { recursive: true });
      execFileSync("git", ["init", "--quiet", dir]);
      const failure = spawnSync(process.execPath, ["--test", "sum.test.mjs"], { cwd: dir, encoding: "utf8" });
      expect(failure.status).toBe(1);
      expect(failure.stdout).toContain("2 !== 5");
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });

  it.skip("real-model evidence: tests, edit, tests; a plain thread delegates to the coder", () => {});
});
