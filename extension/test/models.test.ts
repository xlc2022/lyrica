import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CloudModelForbidden, Memory, PRONOUN_PRESETS, type Persona, type Pool } from "@lyrica/core";
import { createAssistantMessageEventStream, fauxAssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it, vi } from "vitest";
import { deadUrl, fakeOpenAI } from "../../core/test/fake-openai.ts";
import { fakeHost } from "../../core/test/fake-host.ts";
import { withModels } from "../../core/test/helpers.ts";
import { createLyricaExtension, modelRuntimeFor, openThreadSession, piModelFor, toStoredEntry, type LiveCall, type ThreadContext } from "../src/index.ts";
import { HOST_ANSWER_MS, markUnservable, waitingFetch, type GpuWait } from "../src/models.ts";
import { keepRecentFor, reserveFor } from "../src/context.ts";

const persona: Persona = { core: [{ path: "SOUL.md", text: "She is Lyrica." }], topics: [] };
const dirs: string[] = [];
afterEach(() => { for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

/** Ada's models (a cloud and a local fake server) plus a Memory, with both columns' chat set. */
async function setup() {
  const m = await withModels();
  m.models.setColumnTask(m.ada.id, "general", "chat", m.cloudRef);
  m.models.setColumnTask(m.ada.id, "private", "chat", m.localRef);
  const memory = new Memory(m.keyring, m.users);
  const thread = (pool: Pool, opts: { localOnly?: boolean; unlogged?: boolean } = {}): ThreadContext => {
    const view = memory.openThreadView(m.ada.id, pool);
    const { id } = view.own.createThread({ interface: "cli", unlogged: opts.unlogged });
    if (opts.localOnly) m.models.setLocalOnly(m.ada.id, pool, id, true);
    return { user: m.ada, pool, interface: "cli", threadId: id, view, call: m.models.callContext(m.ada.id, pool, id) };
  };
  const open = (t: ThreadContext, settings?: object, onLiveCall?: (c: LiveCall | null) => void) => {
    const cwd = mkdtempSync(join(tmpdir(), "lyrica-models-"));
    dirs.push(cwd);
    return openThreadSession({
      thread: t, models: m.models, cwd, settings, ...(onLiveCall ? { onLiveCall } : {}),
      extensions: [createLyricaExtension(t, { persona: () => persona, profile: () => ({ displayName: "Ada", pronouns: PRONOUN_PRESETS.she, previousNames: [] }) })],
    });
  };
  return { ...m, thread, open };
}

describe("the model runtime", () => {
  it("holds no cloud model, and none of Pi's built-in providers, in a private or local-only thread", async () => {
    process.env.OPENROUTER_API_KEY = "sk-from-the-environment";
    try {
      const s = await setup();
      for (const t of [s.thread("private"), s.thread("general", { localOnly: true })]) {
        const runtime = await modelRuntimeFor(s.models, t.call);
        expect(runtime.getProviders().map((p) => p.id)).toEqual([s.gpu.id]);
        expect(runtime.getAllModels().map((m) => `${m.provider}/${m.id}`)).toEqual([`${s.gpu.id}/qwen3.8-27b`]);
        expect(runtime.getModel(s.openrouter.id, "deepseek/deepseek-4.1-flash")).toBeUndefined();
        expect(() => runtime.registerProvider(s.openrouter.id, { baseUrl: s.cloud.baseUrl })).toThrow();
      }
      const general = await modelRuntimeFor(s.models, s.thread("general").call);
      expect(general.getProviders().map((p) => p.id).sort()).toEqual([s.gpu.id, s.openrouter.id].sort());
    } finally {
      delete process.env.OPENROUTER_API_KEY;
    }
  });

  it("plans by a thread's context limit where it is below the model's window", async () => {
    const s = await setup();
    const call = s.thread("general").call;
    const window = async (limit?: number) => (await modelRuntimeFor(s.models, { ...call, ...(limit ? { contextLimit: limit } : {}) })).getModel(s.gpu.id, "qwen3.8-27b")!.contextWindow;
    expect(await window()).toBe(32768);
    expect(await window(16384)).toBe(16384);
    expect(await window(65536)).toBe(32768);
  });

  it("sizes Pi's compaction by the model's window as it is when compaction runs", async () => {
    const s = await setup();
    const { session, dispose } = await s.open(s.thread("general"));
    try {
      const model = session.model!;
      expect(session.settingsManager.getCompactionSettings(model)).toMatchObject({ reserveTokens: reserveFor(model.contextWindow), keepRecentTokens: keepRecentFor(model.contextWindow) });
      // prepareRequest moves the window when the copy changes; the reserve and kept tail move with it.
      model.contextWindow = 131_072;
      expect(session.settingsManager.getCompactionSettings(model)).toMatchObject({ reserveTokens: reserveFor(131_072), keepRecentTokens: keepRecentFor(131_072) });
    } finally {
      dispose();
    }
  });

  it("refuses a cloud model there, and nothing falls back", async () => {
    const s = await setup();
    const t = s.thread("private");
    const runtime = await modelRuntimeFor(s.models, t.call);
    expect(() => piModelFor(runtime, s.models, "chat", { ...t.call, overrides: { chat: [s.cloudRef] } })).toThrow(CloudModelForbidden);
    // Even a cloud Model object from a general runtime can't be used through it.
    const cloudModel = (await modelRuntimeFor(s.models, s.thread("general").call)).getModel(s.openrouter.id, "deepseek/deepseek-4.1-flash")!;
    const { session, dispose } = await s.open(t);
    try {
      await expect(session.setModel(cloudModel)).rejects.toThrow();
      await session.prompt("hello");
    } finally {
      dispose();
    }
    expect(s.cloud.requests).toHaveLength(0);
    expect(s.local.requests.length).toBeGreaterThan(0);
  });

  it("names the model with the endpoint's name rather than its UUID in Pi's model section", async () => {
    const s = await setup();
    const { session, dispose } = await s.open(s.thread("private"));
    try {
      await session.prompt("hello");
      await session.prompt("still there?");
    } finally {
      dispose();
    }
    const system = (i: number) => JSON.stringify(s.local.requests[i]!.messages.filter((m) => m.role === "system"));
    expect(system(0)).toContain(`<model>\\nYou are powered by the model qwen3.8-27b (provider: ${s.gpu.name}).\\n</model>`);
    expect(system(0)).not.toContain(s.gpu.id);
    expect(system(1)).toBe(system(0));
    expect(JSON.stringify(s.local.requests[1]!.messages)).not.toContain("<model> no longer applies");
  });

  it("keeps compaction and retries on the local endpoint", async () => {
    const s = await setup();
    const t = s.thread("private");
    const { session, dispose } = await s.open(t, { retry: { enabled: true, maxRetries: 2, baseDelayMs: 1 }, compaction: { keepRecentTokens: 1 } });
    try {
      s.local.reply({ status: 503 });
      await session.prompt("first");
      await session.prompt("second");
      await session.compact();
    } finally {
      dispose();
    }
    expect(s.cloud.requests).toHaveLength(0);
    // The failed request, its retry, the second prompt, and the compaction summary.
    expect(s.local.requests.length).toBeGreaterThanOrEqual(4);
    expect(s.local.requests.every((r) => r.model === "qwen3.8-27b")).toBe(true);
    expect(session.sessionManager.getEntries().some((e) => e.type === "compaction")).toBe(true);
  });

  it("runs a tool-call round trip through the router", async () => {
    const s = await setup();
    const t = s.thread("general");
    s.cloud.reply({ tools: [{ name: "recall", args: { query: "Miso" } }] }, { text: "Nothing about Miso yet." });
    const { session, chat, dispose } = await s.open(t);
    try {
      expect(chat).toEqual(s.cloudRef);
      await session.prompt("What do you know about Miso?");
    } finally {
      dispose();
    }
    const [first, second] = s.cloud.requests;
    expect(first!.tools?.map((x) => x.function.name)).toContain("recall");
    expect(second!.messages.some((msg) => msg.role === "tool")).toBe(true);
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "Nothing about Miso yet." }] });
    expect(s.local.requests).toHaveLength(0);
  });

  it("runs a subagent's thread under its parent, local-only and unlogged like the parent", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "subagent.strong", s.cloudRef);
    const parent = s.thread("private", { unlogged: true });
    const { id } = parent.view.own.createThread({ interface: "cli", parent: parent.threadId, subagent: true });
    const call = s.models.childContext(parent.call, id, { tier: "strong" });
    const { session, runtime, chat, dispose } = await s.open({ ...parent, threadId: id, call });
    try {
      expect(chat).toEqual(s.localRef);
      expect(runtime.getProviders().map((p) => p.id)).toEqual([s.gpu.id]);
      await session.prompt("check the list");
    } finally {
      dispose();
    }
    expect(parent.view.own.listThreads({ parent: parent.threadId })).toEqual([
      expect.objectContaining({ id, parent: parent.threadId, subagent: true, unlogged: true }),
    ]);
    expect(s.cloud.requests).toHaveLength(0);
    expect(s.local.requests).toHaveLength(1);
  });

  it("clears an endpoint's down time when a reply comes back, so a working endpoint never goes stale", async () => {
    const s = await setup();
    const db = s.users.userDb(s.ada.id);
    db.prepare("UPDATE endpoints SET down_since = ? WHERE id = ?").run(new Date(Date.now() - 13 * 86_400_000).toISOString(), s.gpu.id);
    const { session, dispose } = await s.open(s.thread("private"));
    try {
      await session.prompt("hello");
    } finally {
      dispose();
    }
    expect(s.models.endpoint(s.ada.id, s.gpu.id)!.downSince).toBeUndefined();
  });
});

describe("each turn's model", () => {
  it("falls back to the next model when the first one's machine is off, and records it", async () => {
    const s = await setup();
    const off = s.models.addEndpoint(s.ada, { name: "off", kind: "local", baseUrl: await deadUrl() });
    const first = { offeringId: s.models.addModel(s.ada, off.id, { modelId: "qwen3.8-27b" }).id };
    s.models.setColumnTask(s.ada.id, "private", "chat", [first, s.localRef]);
    const t = s.thread("private");
    const { session, prepare, dispose } = await s.open(t);
    try {
      const r = await prepare();
      expect(r.label).toBe("gpu/qwen3.8-27b");
      await session.prompt("hello");
    } finally {
      dispose();
    }
    expect(s.local.requests).toHaveLength(1);
    expect(s.models.recentCalls(s.ada.id, { threadId: t.threadId })[0]).toMatchObject({ label: "gpu/qwen3.8-27b", kind: "local", fallback: expect.stringContaining("off/qwen3.8-27b was skipped (off is down)") });
  });

  it("passes the thread's thinking level to a model that thinks, and none to one that doesn't, noting it", async () => {
    const s = await setup();
    s.models.setCapabilities(s.ada, s.cloudRef.offeringId, { reasoning: ["low", "medium", "high"] });
    s.models.setDefaultThinking(s.ada.id, "high");
    for (const t of [s.thread("general"), s.thread("private")]) {
      const { session, prepare, dispose } = await s.open(t);
      try {
        await prepare();
        await session.prompt("think about it");
      } finally {
        dispose();
      }
    }
    expect((s.cloud.requests[0] as unknown as Record<string, unknown>).reasoning_effort).toBe("high");
    const local = s.local.requests[0] as unknown as Record<string, unknown>;
    expect(local.reasoning_effort).toBeUndefined();
    expect(local.chat_template_kwargs).toBeUndefined();
    const [plain, thought] = s.models.recentCalls(s.ada.id);
    expect(plain!.note).toBe("gpu/qwen3.8-27b can't think, so it answered without thinking");
    expect(thought!.note).toBeUndefined();
  });

  it("drops the can't-think note once a model with no levels is seen thinking, and doesn't add it again", async () => {
    const s = await setup();
    s.models.setDefaultThinking(s.ada.id, "high");
    s.local.reply({ deltas: [{ reasoning_content: "Let me think it over." }, { content: "Done." }] });
    for (let i = 0; i < 2; i++) {
      const { session, prepare, dispose } = await s.open(s.thread("private"));
      try {
        await prepare();
        await session.prompt("think about it");
      } finally {
        dispose();
      }
    }
    const calls = s.models.recentCalls(s.ada.id);
    expect(calls).toHaveLength(2);
    for (const c of calls) expect(c.note).toBeUndefined();
  });

  it("thinks at medium unless someone chooses, with no note for a model that can't", async () => {
    const s = await setup();
    s.models.setCapabilities(s.ada, s.cloudRef.offeringId, { reasoning: ["low", "medium", "high"] });
    for (const t of [s.thread("general"), s.thread("private")]) {
      const { session, prepare, dispose } = await s.open(t);
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
    }
    expect((s.cloud.requests[0] as unknown as Record<string, unknown>).reasoning_effort).toBe("medium");
    expect(s.models.recentCalls(s.ada.id).map((c) => c.note)).toEqual([undefined, undefined]);
  });

  it("asks again at medium when a provider won't run a model without thinking, and keeps thinking from then on", async () => {
    const s = await setup();
    s.models.setCapabilities(s.ada, s.cloudRef.offeringId, { reasoning: ["low", "medium", "high"] });
    s.models.setDefaultThinking(s.ada.id, "off");
    s.cloud.reply({ status: 400, message: "Reasoning is mandatory for this endpoint and cannot be disabled." });
    const { session, prepare, dispose } = await s.open(s.thread("general"));
    try {
      await prepare();
      await session.prompt("hello");
      expect(session.messages.at(-1)).toMatchObject({ role: "assistant", stopReason: "stop" });
      await prepare();
      await session.prompt("and again");
    } finally {
      dispose();
    }
    const sent = s.cloud.requests.map((r) => (r as unknown as Record<string, unknown>).reasoning_effort);
    expect(sent).toEqual([undefined, "medium", "medium"]);
    expect(s.models.recentCalls(s.ada.id)[0]!.note).toBe("openrouter/deepseek/deepseek-4.1-flash can't turn thinking off, so it thought at medium");
  });

  it("thinks on LM Studio as its own API says, and turns thinking off with none unless it can't", async () => {
    const s = await setup();
    const studio = await fakeOpenAI({ models: [{ id: "flash" }, { id: "glm" }], lmStudio: [
      { type: "llm", key: "flash", capabilities: { vision: true, reasoning: { allowed_options: ["off", "on"], default: "on" } }, loaded_instances: [] },
      { type: "llm", key: "glm", capabilities: { vision: true, reasoning: { allowed_options: ["on"], default: "on" } }, loaded_instances: [] },
    ] });
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [flash, glm] = await s.models.discover(s.ada, ep.id);
    const ask = async (offeringId: string, level: "medium" | "off") => {
      s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId }]);
      s.models.setDefaultThinking(s.ada.id, level);
      const { session, prepare, dispose } = await s.open(s.thread("private"));
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
      return (studio.requests.at(-1) as unknown as Record<string, unknown>).reasoning_effort;
    };
    expect(await ask(flash!.id, "medium")).toBe("medium");
    expect(await ask(flash!.id, "off")).toBe("none");
    expect(await ask(glm!.id, "off")).toBe("medium");
    expect(s.models.recentCalls(s.ada.id).map((c) => c.note)).toEqual(["studio/glm can't turn thinking off, so it thought at medium", undefined, undefined]);
  });

  it("turns a plain llama-server model's thinking on and off through its chat template's switch", async () => {
    const s = await setup();
    const direct = await fakeOpenAI({ models: [{ id: "qwen.gguf" }],
      props: { "": { chat_template: "{%- if enable_thinking %}<think>{%- endif %}", default_generation_settings: { n_ctx: 32768 } } } });
    const ep = s.models.addEndpoint(s.ada, { name: "direct", kind: "local", baseUrl: direct.baseUrl });
    const [qwen] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: qwen!.id }]);
    const sent: unknown[] = [];
    for (const level of ["high", "off"] as const) {
      s.models.setDefaultThinking(s.ada.id, level);
      const { session, prepare, dispose } = await s.open(s.thread("private"));
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
      const r = direct.requests.at(-1) as unknown as Record<string, unknown>;
      expect(r.reasoning_effort).toBeUndefined();
      sent.push(r.chat_template_kwargs);
    }
    expect(sent).toEqual([expect.objectContaining({ enable_thinking: true }), expect.objectContaining({ enable_thinking: false })]);
    expect(s.models.recentCalls(s.ada.id).map((c) => c.note)).toEqual([undefined, undefined]);
  });

  it("leaves a subagent role's own thinking level alone", async () => {
    const s = await setup();
    s.models.setCapabilities(s.ada, s.localRef.offeringId, { reasoning: ["low", "medium", "high"] });
    s.models.setDefaultThinking(s.ada.id, "low");
    const { session, prepare, dispose } = await s.open(s.thread("private"));
    try {
      session.setThinkingLevel("high");
      await prepare({ thinking: false });
      expect(session.thinkingLevel).toBe("high");
      await prepare();
      expect(session.thinkingLevel).toBe("low");
    } finally {
      dispose();
    }
  });

  it("never makes thinking text searchable", () => {
    const stored = toStoredEntry({
      type: "message", id: "e1", parentId: null, timestamp: new Date().toISOString(),
      message: { role: "assistant", content: [{ type: "thinking", thinking: "a private chain of thought about Miso" }, { type: "text", text: "Miso is fine." }] },
    } as never);
    expect(stored.text).toBe("Miso is fine.");
  });
});

describe("a model host", () => {
  it("is called over mutual TLS with its pinned key, streaming, with thinking through the chat template", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "lyrica-blackwell" });
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [host.address], code: host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }]);
    s.models.setDefaultThinking(s.ada.id, "high");
    const t = s.thread("private");
    const { session, prepare, dispose } = await s.open(t);
    try {
      const r = await prepare();
      expect(r.endpoint.api).toBe("host");
      await session.prompt("hello over TLS");
    } finally {
      dispose();
    }
    expect(session.messages.at(-1)).toMatchObject({ role: "assistant", content: [{ type: "text", text: "ok from lyrica-blackwell" }] });
    expect(host.chats).toEqual([expect.objectContaining({ model: o!.modelId, chat_template_kwargs: { enable_thinking: true, preserve_thinking: true }, client: [...host.pinned.keys()][0] })]);
    expect(host.chats[0]!.reasoning_effort).toBeUndefined();
    expect(s.models.recentCalls(s.ada.id)[0]!.note).toBeUndefined();
  });

  it("is given longer than Pi's 5 minutes to start its answer, and another server isn't", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "lyrica-blackwell" });
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [host.address], code: host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    const lan = s.models.addEndpoint(s.ada, { name: "lan", kind: "local", baseUrl: s.local.baseUrl });
    const [qwen] = await s.models.discover(s.ada, lan.id);
    const runtime = await modelRuntimeFor(s.models, s.models.callContext(s.ada.id, "private", "test"));
    const r = runtime as unknown as { prepareRequest(m: unknown, o: object): Promise<{ options: { timeoutMs?: number } }> };
    const pi = 5 * 60_000;
    expect((await r.prepareRequest(runtime.getModel(ep.id, o!.modelId)!, { timeoutMs: pi })).options.timeoutMs).toBe(HOST_ANSWER_MS);
    expect((await r.prepareRequest(runtime.getModel(lan.id, qwen!.modelId)!, { timeoutMs: pi })).options.timeoutMs).toBe(pi);
  });
});

describe("how a model answers", () => {
  it("sends the offering's saved values with every call, only those set, and never another user's", async () => {
    const s = await setup();
    const bob = await s.users.createUser("bob", "pw", { displayName: "Bob", pronouns: PRONOUN_PRESETS.he }, { admin: false });
    await s.users.authenticate("bob", "pw");
    const lan = s.models.addEndpoint(s.ada, { name: "lan", kind: "local", baseUrl: s.local.baseUrl }, { shared: true });
    const [qwen] = await s.models.discover(s.ada, lan.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: qwen!.id }]);
    s.models.setOfferingSettings(s.ada, qwen!.id, { temperature: 0.6, repeatPenalty: 1.1 }, "shared");
    s.models.setOfferingSettings(s.ada, qwen!.id, { seed: 7, stop: ["END"], maxTokens: 300 });
    s.models.setOfferingSettings(bob, qwen!.id, { temperature: 1.9, topP: 0.5 });
    const { session, dispose } = await s.open(s.thread("private"));
    try {
      await session.prompt("hello");
    } finally {
      dispose();
    }
    const sent = s.local.requests[0] as unknown as Record<string, unknown>;
    expect(sent).toMatchObject({ temperature: 0.6, repeat_penalty: 1.1, seed: 7, stop: ["END"], max_tokens: 300 });
    expect(sent.top_p).toBeUndefined();
    expect(sent.top_k).toBeUndefined();
  });

  it("asks a llama-server for its prompt progress in a thread's turns, and tells the thread what it read", async () => {
    const s = await setup();
    const facts = { chat_template: "{{ messages }}", default_generation_settings: { n_ctx: 32768 }, total_slots: 1, modalities: { vision: false } };
    const server = await fakeOpenAI({ models: [{ id: "qwen.gguf", meta: { n_ctx: 32768 } }], props: { "": facts } });
    const ep = s.models.addEndpoint(s.ada, { name: "direct", kind: "local", baseUrl: server.baseUrl });
    const [qwen] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: qwen!.id }]);
    const calls: (LiveCall | null)[] = [];
    const { session, dispose } = await s.open(s.thread("private"), undefined, (c) => calls.push(c));
    try {
      await session.prompt("hello");
    } finally {
      dispose();
    }
    expect(server.requests[0]).toMatchObject({ return_progress: true, timings_per_token: true });
    const read = calls.find((c) => c?.read !== undefined);
    expect(read).toMatchObject({ read: expect.any(Number), readRate: expect.any(Number) });
    expect(read).not.toHaveProperty("cached");
    expect(read!.prompt).toBe(read!.read);
    expect(calls.at(-1)).toBeNull();
    // A plain OpenAI-compatible server is asked for nothing it may not know.
    const { session: other, dispose: done } = await s.open(s.thread("general"), undefined, () => {});
    try {
      await other.prompt("hello");
    } finally {
      done();
    }
    expect(s.cloud.requests.at(-1)).not.toHaveProperty("return_progress");
  });

  it("tells a llama-server with several slots which one each thread uses, and keeps the thread on it", async () => {
    const s = await setup();
    const facts = { chat_template: "{{ messages }}", default_generation_settings: { n_ctx: 32768 }, total_slots: 2, modalities: { vision: false } };
    const server = await fakeOpenAI({ models: [{ id: "qwen.gguf", meta: { n_ctx: 32768 } }], props: { "": facts } });
    const ep = s.models.addEndpoint(s.ada, { name: "direct", kind: "local", baseUrl: server.baseUrl });
    const [qwen] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: qwen!.id }]);
    s.models.setOfferingSettings(s.ada, qwen!.id, { temperature: 0.6 });
    const a = s.thread("private"), b = s.thread("private");
    const turn = async (thread: typeof a) => {
      const { session, dispose } = await s.open(thread);
      try { await session.prompt("hello"); } finally { dispose(); }
    };
    await turn(a);
    await turn(b);
    const slots = (server.requests as unknown as Record<string, unknown>[]).map((r) => r.id_slot);
    // The other thread gets the slot nobody has used, not the one holding the first thread's prompt; saved values still go.
    expect(slots).toEqual([0, 1]);
    expect(server.requests[1]).toMatchObject({ temperature: 0.6 });
  });

  it("names a slot to a host's llama.cpp and never to Maya, which refuses it", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "maya", models: [
      { id: "ds/model.gguf", contextLength: 32768, tools: true, engine: "maya", parallel: 2 },
      { id: "qwen/model.gguf", contextLength: 32768, tools: true, parallel: 2 },
    ] });
    const ep = await s.models.pairHost(s.ada, { name: "maya", addresses: [host.address], code: host.newCode() });
    for (const o of await s.models.discover(s.ada, ep.id)) {
      s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o.id }]);
      const { session, dispose } = await s.open(s.thread("private"));
      try { await session.prompt("hello"); } finally { dispose(); }
    }
    expect(host.chats.map((c) => [c.model, c.id_slot])).toEqual([["ds/model.gguf", undefined], ["qwen/model.gguf", 0]]);
  });

  it("caps a reply at the smaller of 131,072 tokens and a quarter of the context window, clamping a longer saved maximum", async () => {
    const s = await setup();
    const id = s.localRef.offeringId;
    s.models.setOfferingSettings(s.ada, id, { maxTokens: 200_000 });
    const sentFor = async (contextWindow: number) => {
      s.models.setCapabilities(s.ada, id, { contextWindow });
      const { session, dispose } = await s.open(s.thread("private"));
      try {
        await session.prompt("hello");
      } finally {
        dispose();
      }
      return (s.local.requests.at(-1) as unknown as Record<string, unknown>).max_tokens;
    };
    expect(await sentFor(1_048_576)).toBe(131_072);
    expect(await sentFor(262_144)).toBe(65_536);
    expect(await sentFor(32_768)).toBe(8192);
  });
});

describe("each model's own settings", () => {
  it("sends the fallback model its own values, and a cloud API only what it takes", async () => {
    const s = await setup();
    const off = s.models.addEndpoint(s.ada, { name: "off", kind: "local", baseUrl: await deadUrl() });
    const first = s.models.addModel(s.ada, off.id, { modelId: "qwen3.8-27b" });
    s.models.setOfferingSettings(s.ada, first.id, { temperature: 1.5 });
    s.models.setOfferingSettings(s.ada, s.localRef.offeringId, { temperature: 0.3 });
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: first.id }, s.localRef]);
    s.models.setOfferingSettings(s.ada, s.cloudRef.offeringId, { temperature: 0.9, topK: 20 });
    for (const t of [s.thread("private"), s.thread("general")]) {
      const { session, prepare, dispose } = await s.open(t);
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
    }
    expect((s.local.requests[0] as unknown as Record<string, unknown>).temperature).toBe(0.3);
    const cloud = s.cloud.requests[0] as unknown as Record<string, unknown>;
    expect(cloud.temperature).toBe(0.9);
    expect(cloud.top_k).toBeUndefined();
  });

  it("doesn't tag a request to OpenRouter as Pi's", async () => {
    const s = await setup();
    const headers: Headers[] = [];
    const real = globalThis.fetch;
    // OpenRouter's address, answered by the fake cloud server.
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith("https://openrouter.ai/api/v1/")) return real(input, init);
      if (url.endsWith("/chat/completions")) headers.push(new Headers(input instanceof Request ? input.headers : init?.headers));
      return real(url.replace("https://openrouter.ai/api/v1", `${s.cloud.baseUrl}`), input instanceof Request ? input : init);
    });
    try {
      const ep = s.models.addEndpoint(s.ada, { name: "or", kind: "cloud", baseUrl: "https://openrouter.ai/api/v1", apiKey: "sk-test" });
      const [o] = await s.models.discover(s.ada, ep.id);
      s.models.setColumnTask(s.ada.id, "general", "chat", [{ offeringId: o!.id }]);
      const { session, prepare, dispose } = await s.open(s.thread("general"));
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect(headers).toHaveLength(1);
    for (const name of ["http-referer", "x-openrouter-title", "x-openrouter-categories"]) expect(headers[0]!.get(name)).toBeNull();
  });
});

describe("thinking on a host", () => {
  it("sends reasoning_effort to a host model with levels, and the chat-template switch only for one with an on/off switch", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "vllm", models: [
      { id: "Qwen/Qwen3.8-27B", kind: "chat", contextLength: 32768, tools: true, reasoning: ["low", "medium", "high"] },
    ] });
    const ep = await s.models.pairHost(s.ada, { name: "vllm", addresses: [host.address], code: host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(o!.reasoning).toEqual(["low", "medium", "high"]);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }]);
    s.models.setDefaultThinking(s.ada.id, "high");
    const { session, prepare, dispose } = await s.open(s.thread("private"));
    try {
      await prepare();
      await session.prompt("think hard");
    } finally {
      dispose();
    }
    expect(host.chats[0]).toMatchObject({ reasoning_effort: "high" });
    expect(host.chats[0]!.chat_template_kwargs).toBeUndefined();
  });

  it("sends refusal ablation only for a host that advertises it, reading the thread on each request", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "maya", models: [{ id: "ds/model.gguf", kind: "chat", contextLength: 32768, tools: true, ablate: true }] });
    const ep = await s.models.pairHost(s.ada, { name: "maya", addresses: [host.address], code: host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }]);
    const thread = s.thread("private");
    const { session, prepare, dispose } = await s.open(thread);
    try {
      await prepare();
      await session.prompt("hello");
      s.models.setThreadAblation(s.ada.id, thread.threadId, false);
      await session.prompt("hello again");
      expect(host.chats.map((c) => c.ablate)).toEqual([true, false]);
    } finally {
      dispose();
    }
  });

  it("asks a host model with levels and an off (Qwen 4) for none when thinking is off", async () => {
    const s = await setup();
    const host = await fakeHost({ name: "qwen4", models: [
      { id: "Qwen4-35B-A3B.gguf", kind: "chat", contextLength: 32768, tools: true, reasoning: ["off", "low", "medium", "high"] },
    ] });
    const ep = await s.models.pairHost(s.ada, { name: "qwen4", addresses: [host.address], code: host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(o!.reasoning).toEqual(["low", "medium", "high"]);
    expect(o!.alwaysThinks).toBeFalsy();
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }]);
    for (const level of ["medium", "off"] as const) {
      s.models.setDefaultThinking(s.ada.id, level);
      const { session, prepare, dispose } = await s.open(s.thread("private"));
      try {
        await prepare();
        await session.prompt("hello");
      } finally {
        dispose();
      }
    }
    expect(host.chats[0]!.ablate).toBeUndefined();
    expect(host.chats.map((c) => c.reasoning_effort)).toEqual(["medium", "none"]);
  });
});

it("says plainly when OpenRouter's provider can't serve a model, in words Pi won't retry", async () => {
  const raw = '404 Provider returned error\n{"error":{"message":"Function \'f\': Not found for account \'a\'"},"metadata":{"provider_name":"Nvidia"}}';
  const source = createAssistantMessageEventStream();
  const error = { ...fauxAssistantMessage(""), stopReason: "error" as const, errorMessage: raw };
  expect(isRetryableAssistantError(error)).toBe(true);
  source.push({ type: "error", reason: "error", error });
  source.end();
  const out = [];
  for await (const e of markUnservable("vendor/big:free", source)) out.push(e);
  const shown = out[0]!.type === "error" ? out[0]!.error : error;
  expect(shown.errorMessage).toBe("Nvidia can't serve vendor/big:free right now (OpenRouter answered 404). Pick another model, or try again later.");
  expect(isRetryableAssistantError(shown)).toBe(false);
});

describe("a host's chat request waiting for its GPU", () => {
  it("is tagged, says what it waits for, and stops once the answer starts", async () => {
    let tag: string | null = null;
    let reads = 0;
    let answer!: (r: Response) => void;
    const fake = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(String(input));
      if (url.pathname.startsWith("/host/v1/jobs/")) {
        expect(url.pathname).toBe(`/host/v1/jobs/${tag}`);
        reads++;
        return Response.json(reads < 3 ? { state: "queued", progress: null, busyWith: "a chat model" } : { state: "queued", progress: null, loading: true });
      }
      tag = new Headers(init?.headers).get("x-lyrica-job");
      if (init?.method !== "POST") return new Response("[]");
      return new Promise<Response>((r) => (answer = r));
    }) as typeof fetch;
    const heard: (GpuWait | null)[] = [];
    const f = waitingFetch(fake, "https://box:7236", (w) => heard.push(w), 10);
    const reply = f("https://box:7236/v1/chat/completions", { method: "POST", body: "{}" });
    await new Promise((r) => setTimeout(r, 80));
    expect(tag).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    answer(new Response("ok"));
    expect(await (await reply).text()).toBe("ok");
    expect(heard).toEqual([{ busyWith: "a chat model" }, { loading: true }, null]);
    // Anything else goes through untagged.
    tag = "unset";
    await f("https://box:7236/v1/models");
    expect(tag).toBe(null);
  });
});
