import { chmodSync, existsSync, utimesSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { claudePlanModel, gatherSettings, USER_PARTS, type ClaudePlanDirs } from "@lyrica/core";
import type { Api, Model } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { withModels } from "../../core/test/helpers.ts";
import { answeringClaude, bundledClaude, fakeClaude, recorded } from "./fake-claude.ts";
import { ccChildEnv } from "../src/claude-plan/cc-child.ts";
import { convertPiMessages } from "../src/claude-plan/convert.ts";
import { claudePlanModels } from "../src/claude-plan/index.ts";
import { saveSessionState, statePath } from "../src/claude-plan/session-store.ts";
import { createSession, getSessionPath } from "cc-session-io";
import { claudePlanProvider, modelRuntimeFor, planCatalog, startPlanSignIn, sweepClaudePlanThreads, useClaudePlanHome } from "../src/index.ts";
import { threadSessionId } from "../src/session.ts";

// The Claude plan as a chat model (docs/models.md, "Claude on the user's plan"):
// Claude Code runs in the user's own folders, with nothing of lyricad's
// environment that could sign it in elsewhere, and its sign-in stays its own.
// A stand-in `claude` records how it was run; no request leaves this machine.

const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });
const tempDir = () => { const d = realpathSync(mkdtempSync(join(tmpdir(), "lyrica-claude-plan-"))); dirs.push(d); return d; };

/** A user's Claude plan folders, as Workspace.claudePlanDirs makes them, under `home`. */
function planDirs(home: string): ClaudePlanDirs {
  const root = join(home, "claude-plan");
  const d = { config: join(root, "config"), sessions: join(root, "sessions"), work: join(root, "work"), tmp: join(root, "tmp") };
  for (const p of Object.values(d)) mkdirSync(p, { recursive: true, mode: 0o700 });
  return d;
}

/** Every file under `dir`, relative to it. */
function files(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { recursive: true, withFileTypes: true }).filter((e) => e.isFile()).map((e) => relative(dir, join(e.parentPath, e.name))).sort();
}

/** lyricad's environment as a server could have it: keys and addresses that must never reach the user's Claude Code. */
const LEAKY = {
  ANTHROPIC_API_KEY: "sk-ant-api-made-up", ANTHROPIC_AUTH_TOKEN: "made-up-auth", ANTHROPIC_BASE_URL: "http://127.0.0.1:9/relay",
  CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-made-up", OPENAI_API_KEY: "sk-made-up", LYRICA_HOME: "/var/lib/lyrica", CLAUDE_CONFIG_DIR: "/root/.claude",
};
const saved: Record<string, string | undefined> = {};
beforeEach(() => { for (const [k, v] of Object.entries(LEAKY)) { saved[k] = process.env[k]; process.env[k] = v; } });
afterEach(() => { for (const k of Object.keys(LEAKY)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

function expectOwnFolders(env: Record<string, string> | undefined, d: ClaudePlanDirs) {
  expect(env).toBeDefined();
  for (const k of ["ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_BASE_URL", "CLAUDE_CODE_OAUTH_TOKEN", "OPENAI_API_KEY", "LYRICA_HOME"]) expect(env![k], k).toBeUndefined();
  expect(Object.values(env!).join("\n")).not.toMatch(/made-up/);
  expect(env).toMatchObject({ CLAUDE_CONFIG_DIR: d.config, HOME: d.config, TMPDIR: d.tmp });
}

describe("Claude Code's environment on the Claude plan", () => {
  it("carries no Anthropic key, base URL or token of lyricad's, only the user's own folders", () => {
    const d = planDirs(tempDir());
    expectOwnFolders(ccChildEnv(d) as Record<string, string>, d);
  });

  it("runs the provider's Claude Code in the user's folder with that environment, and writes nothing outside it", async () => {
    const home = tempDir(), outside = tempDir();
    const d = planDirs(home);
    const record = join(outside, "record.jsonl");
    useClaudePlanHome(() => d, fakeClaude(record));
    const before = files(outside);
    const plan = claudePlanModels()[0]!;
    const model = { ...plan, api: "claude-plan", provider: "plan-1", baseUrl: "https://api.anthropic.com", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 32_000, contextWindow: 200_000 } as unknown as Model<Api>;
    const stream = claudePlanProvider("ada", () => false)(model, { systemPrompt: "The agent's prompt.", messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] }, { sessionId: "t-test-session" });
    const events = [];
    for await (const e of stream) events.push(e.type);
    // The stand-in can't answer, so the call fails; what matters is how it was run.
    expect(events.at(-1)).toBe("error");
    const runs = recorded(record).filter((r) => r.args);
    expect(runs.length).toBeGreaterThan(0);
    for (const r of runs) {
      expect(r.cwd).toBe(d.work);
      expectOwnFolders(r.env, d);
    }
    // What it wrote went to its own folders; nothing new outside them but the stand-in's own record.
    expect(files(outside)).toEqual([...new Set([...before, "record.jsonl"])].sort());
    for (const f of files(home)) expect(f.startsWith("claude-plan/"), f).toBe(true);
  });
});

describe("a message to Claude Code", () => {
  type Messages = Parameters<ReturnType<typeof claudePlanProvider>>[1]["messages"];
  type Tools = Parameters<ReturnType<typeof claudePlanProvider>>[1]["tools"];
  const model = { ...claudePlanModels()[0]!, api: "claude-plan", provider: "plan-1", baseUrl: "https://api.anthropic.com", reasoning: true, input: ["text", "image"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 32_000, contextWindow: 200_000 } as unknown as Model<Api>;

  it("reaches the model as it was written, never run as one of Claude Code's commands, and a long tool result arrives whole", async () => {
    const claude = await bundledClaude();
    try {
      const d = planDirs(tempDir());
      useClaudePlanHome(() => d, claude.program);
      const call = (messages: Messages, sessionId?: string, tools?: Tools) => claudePlanProvider("ada", () => false)(model, { systemPrompt: "The agent's prompt.", messages, tools }, sessionId ? { sessionId } : {}).result();
      const user = (content: Extract<Messages[number], { role: "user" }>["content"]): Messages[number] => ({ role: "user", content, timestamp: 1 });
      const lastUser = () => claude.sent.at(-1)!.filter((m) => m.role === "user").at(-1)!.content;

      const tool = { name: "read", description: "Reads a file.", parameters: { type: "object", properties: {} } } as unknown as NonNullable<Tools>[number];
      const asked = await call([user("/cost")], "t-as-written", [tool]);
      expect(claude.sent).toHaveLength(1);
      expect(lastUser()).toEqual([{ type: "text", text: " /cost" }]);
      const toolCall = asked.content.find((c) => c.type === "toolCall")!;
      const long = "x".repeat(51_200);
      await call([user("/cost"), asked, { role: "toolResult", toolCallId: toolCall.id, toolName: "read", content: [{ type: "text", text: long }], isError: false, timestamp: 1 }], "t-as-written", [tool]);
      expect(JSON.stringify(claude.sent.at(-1))).toContain(long);

      const picture = { type: "image" as const, data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", mimeType: "image/png" };
      for (const session of ["t-picture", undefined]) {
        const reply = await call([user([picture, { type: "text", text: "/clear" }])], session);
        expect(reply).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Noted." }] });
        // Claude Code notes after them where it keeps its copy of the picture.
        expect(lastUser().slice(0, 2)).toMatchObject([{ type: "image" }, { type: "text", text: expect.stringMatching(/^ \/clear\s*$/) }]);
      }

      // A file named in a message is a name: Claude Code reads none in.
      const file = join(d.work, "planted.txt");
      writeFileSync(file, "planted words");
      for (const session of ["t-file", undefined]) {
        await call([user(`See @${file} and @planted.txt`)], session);
        expect(JSON.stringify(lastUser())).toContain(`@${file}`);
      }
      expect(JSON.stringify(claude.sent)).not.toContain("planted words");
    } finally {
      await claude.close();
    }
  });
});

describe("Claude Code's transcripts", () => {
  const model = { ...claudePlanModels()[0]!, api: "claude-plan", provider: "plan-1", baseUrl: "https://api.anthropic.com", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 32_000, contextWindow: 200_000 } as unknown as Model<Api>;
  type Messages = Parameters<ReturnType<typeof claudePlanProvider>>[1]["messages"];
  const user = (content: string): Messages[number] => ({ role: "user", content, timestamp: Date.now() });

  it("are one per thread, whatever rebuilds its session, and none for a call outside a thread", async () => {
    const d = planDirs(tempDir());
    useClaudePlanHome(() => d, answeringClaude(join(tempDir(), "record.jsonl")));
    const call = (systemPrompt: string, messages: Messages, sessionId?: string) =>
      claudePlanProvider("ada", () => false)(model, { systemPrompt, messages }, sessionId ? { sessionId } : {}).result();
    const transcripts = () => files(join(d.config, "projects"));

    const first = await call("The agent's prompt.", [user("SECRET ONE")], "t-transcripts");
    expect(first).toMatchObject({ stopReason: "stop", content: [{ type: "text", text: "Noted." }] });
    const [before] = transcripts();
    expect(before).toBeDefined();
    // A changed prompt imports the history into a new session.
    const second = await call("The agent's new prompt.", [user("SECRET ONE"), first, user("SECRET TWO")], "t-transcripts");
    expect(second.stopReason).toBe("stop");
    await vi.waitFor(() => expect(transcripts()).toHaveLength(1));
    expect(transcripts()[0]).not.toBe(before);
    expect(readFileSync(join(d.config, "projects", transcripts()[0]!), "utf8")).toMatch(/SECRET ONE[\s\S]*SECRET TWO/);

    // A title, a page read or a look.
    expect((await call("Write a short title.", [user("SECRET THREE")])).stopReason).toBe("stop");
    await vi.waitFor(() => expect(transcripts()).toHaveLength(1));
    expect(readFileSync(join(d.config, "projects", transcripts()[0]!), "utf8")).not.toContain("SECRET THREE");
  });

  it("say why Claude Code refused a one-off call, not that its program ended", async () => {
    useClaudePlanHome(() => planDirs(tempDir()), answeringClaude(join(tempDir(), "record.jsonl"), "Credit balance is too low"));
    const title = await claudePlanProvider("ada", () => false)(model, { systemPrompt: "Write a short title.", messages: [user("Hello")] }, {}).result();
    expect(title).toMatchObject({ stopReason: "error", errorMessage: "Credit balance is too low" });
  });
});

describe("Plain prompt", () => {
  it("sends Claude Code the agent's prompt only while it is off", async () => {
    const d = planDirs(tempDir());
    const record = join(tempDir(), "record.jsonl");
    useClaudePlanHome(() => d, fakeClaude(record));
    const plan = claudePlanModels()[0]!;
    const model = { ...plan, api: "claude-plan", provider: "plan-1", baseUrl: "https://api.anthropic.com", reasoning: true, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, maxTokens: 32_000, contextWindow: 200_000 } as unknown as Model<Api>;
    const sent = async (plain: boolean, session?: string) => {
      const stream = claudePlanProvider("ada", () => plain)(model, { systemPrompt: "AGENT-PROMPT-SENTINEL", messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] }, session ? { sessionId: session } : {});
      for await (const _ of stream) { /* to its end */ }
      return recorded(record).filter((r) => r.stdin).map((r) => r.stdin!).join("\n");
    };
    expect(await sent(false, "t-plain-off")).toContain("AGENT-PROMPT-SENTINEL");
    rmSync(record);
    const plainSent = await sent(true, "t-plain-on");
    expect(plainSent).toContain("initialize");
    expect(plainSent).not.toContain("AGENT-PROMPT-SENTINEL");
    // A title, a page read or a look has its whole instruction there, so it keeps it.
    rmSync(record);
    expect(await sent(true)).toContain("AGENT-PROMPT-SENTINEL");
  });
});

describe("signing in to the Claude plan", () => {
  it("hands the code to Claude Code, keeps no token, and refuses a wrong code with Claude Code's own line", async () => {
    const m = await withModels();
    m.models.setPlanCatalog(planCatalog);
    const home = tempDir(), outside = tempDir();
    const d = planDirs(home);
    const record = join(outside, "record.jsonl");
    useClaudePlanHome(() => d, fakeClaude(record));

    const wrong = await startPlanSignIn("claude", "00000000-0000-4000-8000-000000000001", m.ada.id);
    expect(wrong.url).toBe("https://claude.com/cai/oauth/authorize?code=true&state=made-up");
    await expect(wrong.finish("bad-code")).rejects.toThrow("Claude Code refused the sign-in: OAuth error: Invalid code");

    const signIn = await startPlanSignIn("claude", "00000000-0000-4000-8000-000000000001", m.ada.id);
    await expect(signIn.finish("two words")).rejects.toThrow(/doesn't look like the code/);
    const credential = await signIn.finish("  good-code#state\n");
    expect(credential).toEqual({ claude: true, email: "ada@example.com" });
    expect(recorded(record).filter((r) => r.code !== undefined).map((r) => r.code)).toEqual(["bad-code", "good-code#state"]);
    for (const r of recorded(record).filter((x) => x.args)) expectOwnFolders(r.env, d);

    // The endpoint keeps only that it is signed in, and the account.
    const plan = m.models.addPlan(m.ada, { name: "Claude", plan: "claude", credential });
    const db = m.users.userDb(m.ada.id);
    try {
      const stored = db.prepare("SELECT api_key FROM endpoints WHERE id = ?").get(plan.id) as { api_key: string };
      expect(JSON.parse(stored.api_key)).toEqual({ claude: true, email: "ada@example.com" });
      expect(stored.api_key).not.toContain("good-code");
      // A settings file carries a Claude plan signed out: its sign-in is Claude Code's, on this server.
      const row = gatherSettings(db, USER_PARTS, true).find((r) => r.t === "row" && r.table === "endpoints" && r.row.id === plan.id);
      expect(row).toMatchObject({ row: { api: "claude" } });
      expect(row).not.toHaveProperty("row.api_key");
    } finally {
    }
    expect(m.models.planAccount(m.ada.id, plan.id)).toBe("ada@example.com");
    expect(() => m.models.addPlan(m.ada, { name: "Claude-2", plan: "claude", credential: { access: "a", refresh: "r", expires: 1 } as never })).toThrow(/signs in with Claude Code/);
    // Nothing in the user's folder holds the code: Claude Code exchanged it, and lyricad kept none of it.
    for (const f of files(home)) expect(readFileSync(join(home, f), "utf8"), f).not.toContain("good-code");
  });
});

describe("a Claude plan endpoint's models", () => {
  async function withPlan() {
    const m = await withModels();
    m.models.setPlanCatalog(planCatalog);
    const plan = m.models.addPlan(m.ada, { name: "Claude", plan: "claude", credential: { claude: true } });
    await m.models.discover(m.ada, plan.id);
    return { ...m, plan };
  }

  it("uses its own Claude Code sign-in even when a Console key is configured in the same runtime", async () => {
    const m = await withPlan();
    const d = planDirs(tempDir());
    const record = join(tempDir(), "record.jsonl");
    useClaudePlanHome(() => d, fakeClaude(record));
    const consoleKey = "synthetic-console-key-1234";
    const requests = vi.fn(async () => Response.json({ data: [{ id: "claude-test-console" }] }));
    vi.stubGlobal("fetch", requests);
    try {
      const ep = await m.models.addClaudeConsole(m.ada, { name: "Claude-Console", apiKey: consoleKey });
      const runtime = await modelRuntimeFor(m.models, m.ctx());
      expect(runtime.getModel(ep.id, "claude-test-console")?.api).toBe("anthropic-messages");
      const plan = runtime.getModel(m.plan.id, claudePlanModels()[0]!.id)!;
      expect(plan.api).toBe("claude-plan");
      await runtime.completeSimple(plan, { messages: [{ role: "user", content: "Hello", timestamp: Date.now() }] }, { sessionId: "t-test-console-isolation" });
      expect(requests).toHaveBeenCalledTimes(1); // the Console list, not a Messages call for the plan
      const runs = recorded(record).filter(r => r.args);
      expect(runs.length).toBeGreaterThan(0);
      for (const r of runs) {
        expectOwnFolders(r.env, d);
        expect(JSON.stringify(r)).not.toContain(consoleKey);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it("go to a step that names Claude in words, by the alias it names", async () => {
    const m = await withPlan();
    const list = m.models.textModels(m.ctx());
    const onPlan = list.filter((x) => x.claudePlan);
    expect(onPlan.length).toBeGreaterThan(0);
    expect(claudePlanModel("Claude", list)?.id).toBe(onPlan[0]!.id);
    expect(claudePlanModel("Claude Sonnet", list)?.label.toLowerCase()).toContain("sonnet");
    expect(claudePlanModel("haiku", list)?.label.toLowerCase()).toContain("haiku");
    expect(claudePlanModel("deepseek", list)).toBeUndefined();
    // Without the plan, a name in Claude's words picks nothing here: the paid-Claude check decides.
    expect(claudePlanModel("Claude", list.filter((x) => !x.claudePlan))).toBeUndefined();
  });

  it("are never offered to a private or local-only thread", async () => {
    const m = await withPlan();
    const onPlan = (ctx: ReturnType<typeof m.ctx>) => m.models.allowed(ctx).some((a) => a.endpoint.id === m.plan.id);
    expect(onPlan(m.ctx())).toBe(true);
    expect(onPlan(m.ctx({ localOnly: true }))).toBe(false);
    expect(onPlan(m.ctx({ pool: "private" }))).toBe(false);
    expect(m.models.textModels(m.ctx({ localOnly: true })).some((x) => x.claudePlan)).toBe(false);
  });
});

describe("forgetting a thread's Claude plan session", () => {
  it("the sweep removes the transcript and pointer of a thread forgotten while the home was locked, and keeps a live thread's", async () => {
    const d = planDirs(tempDir());
    useClaudePlanHome(() => d, fakeClaude(join(tempDir(), "record.jsonl")));
    const old = new Date(Date.now() - 10 * 60_000);
    const made = (thread: string, age?: Date) => {
      const pi = threadSessionId("ada", "general", thread);
      const session = createSession({ projectPath: d.work, claudeDir: d.config, model: "claude-sonnet-made-up" });
      session.addUserMessage("Hello");
      session.save();
      saveSessionState(d.sessions, pi, { ccSessionId: session.sessionId, cwd: d.work, model: "claude-sonnet-made-up", promptDigest: "p", digests: [], uuids: [], cuttable: [], dirtyTail: false } as never);
      if (age) utimesSync(statePath(d.sessions, pi), age, age);
      return { pointer: statePath(d.sessions, pi), transcript: getSessionPath(session.sessionId, d.work, d.config) };
    };
    const live = made("t-live", old), forgotten = made("t-forgotten", old), fresh = made("t-fresh");
    // A transcript no pointer names: an older one of a rebuilt session, or of a call a restart cut off.
    const stray = made("t-stray").transcript;
    rmSync(statePath(d.sessions, threadSessionId("ada", "general", "t-stray")));
    for (const f of [stray, live.transcript]) utimesSync(f, old, old);
    for (const f of [live, forgotten, fresh]) expect(existsSync(f.transcript) && existsSync(f.pointer)).toBe(true);

    expect(sweepClaudePlanThreads("ada", { general: ["t-live"], private: [] })).toBe(2);
    expect(existsSync(stray)).toBe(false);
    expect([existsSync(forgotten.pointer), existsSync(forgotten.transcript)]).toEqual([false, false]);
    expect([existsSync(live.pointer), existsSync(live.transcript)]).toEqual([true, true]);
    // One younger than a minute may be a thread made since the list was read.
    expect(existsSync(fresh.pointer)).toBe(true);
  });
});

// The Claude plan's own signed thinking goes back to Claude Code when a session is rebuilt (docs/models.md,
// "Claude on the user's plan"); another provider's is never handed over.
describe("thinking on a rebuilt Claude plan session", () => {
  const turn = (api: string, provider: string) => ({
    role: "assistant", api, provider, model: "claude-opus-5-5", stopReason: "stop", timestamp: 1,
    usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
    content: [{ type: "thinking", thinking: "Weighing it.", thinkingSignature: "sig-made-up" }, { type: "text", text: "Done." }],
  });
  const user = { role: "user", content: "Go on", timestamp: 0 };
  const thinking = (m: unknown) => JSON.stringify(convertPiMessages([user, m] as never).anthropicMessages).includes("sig-made-up");

  it("keeps the plan's own thinking, under the endpoint's ID as Lyrica registers it, and drops another provider's", () => {
    expect(thinking(turn("claude-plan", "3f1c0e7a-0000-4000-8000-000000000001"))).toBe(true);
    expect(thinking(turn("anthropic-messages", "3f1c0e7a-0000-4000-8000-000000000002"))).toBe(false);
  });
});
