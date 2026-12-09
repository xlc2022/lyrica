import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { Type } from "typebox";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { Memory } from "@lyrica/core";
import { profile, withModels } from "../../core/test/helpers.ts";
import { modelRuntimeFor, openThreadSession, piModelFor } from "../src/index.ts";

const ORIGIN = "https://api.anthropic.com";
const ID = "claude-test-console";
const KEY = "synthetic-console-key-1234";
const NEXT_KEY = "synthetic-console-key-5678";
const real = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

function reply(block: object, deltas: object[], stop_reason: string) {
  const events = [
    { type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: ID, content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: 17, output_tokens: 1, cache_creation_input_tokens: 3, cache_read_input_tokens: 5 } } },
    { type: "content_block_start", index: 0, content_block: block },
    ...deltas.map(delta => ({ type: "content_block_delta", index: 0, delta })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
  return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
}

it("selects a discovered Claude Console model in chat, streams its reply and returns a tool result with native usage", async () => {
  const { models, ada, users, keyring, ctx, openrouter, cloud } = await withModels();
  const keys: (string | null)[] = [];
  const requests: any[] = [];
  let fail = false;
  let redirect = false;
  vi.stubEnv("ANTHROPIC_API_KEY", "unused-environment-key");
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === new URL(cloud.baseUrl).origin) return real(input, init);
    expect(url.origin).toBe(ORIGIN);
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("anthropic-version")).toBe("2026-10-21");
    keys.push(headers.get("x-api-key"));
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: ID, type: "model", max_input_tokens: 200_000, max_tokens: 8_192,
      capabilities: { image_input: { supported: true } } }], has_more: false });
    expect(url.pathname).toBe("/v1/messages");
    expect(init?.method).toBe("POST");
    if (fail) return Response.json({ error: { message: NEXT_KEY } }, { status: 401 });
    if (redirect) return new Response(null, { status: 307, headers: { location: "https://example.test/" } });
    const body = JSON.parse(String(init?.body));
    requests.push(body);
    return requests.length === 1
      ? reply({ type: "tool_use", id: "toolu_test", name: "read_count", input: {} }, [{ type: "input_json_delta", partial_json: '{"id":' }, { type: "input_json_delta", partial_json: '7}' }], "tool_use")
      : reply({ type: "text", text: "" }, [{ type: "text_delta", text: "Count: " }, { type: "text_delta", text: "42" }], "end_turn");
  });
  try {
    const ep = await models.addClaudeConsole(ada, { name: "Claude-Console", apiKey: KEY });
    const [offering] = models.offerings(ada.id, ep.id);
    expect(offering).toMatchObject({ modelId: ID, tools: true, vision: true, contextWindow: 200_000, maxOutput: 8_192 });
    expect(ep.apiKey).toBeUndefined();
    const ref = { offeringId: offering!.id };
    models.setColumnTask(ada.id, "general", "chat", ref);
    const general = ctx();
    const runtime = await modelRuntimeFor(models, general);
    const model = piModelFor(runtime, models, "chat", general).model;
    expect(model).toMatchObject({ provider: ep.id, id: ID, api: "anthropic-messages", maxTokens: 8_192 });
    expect(runtime.getModel(openrouter.id, "deepseek/deepseek-4.1-flash")?.api).toBe("openai-completions");
    for (const restricted of [ctx({ pool: "private" }), ctx({ localOnly: true })]) {
      const local = await modelRuntimeFor(models, restricted);
      expect(local.getModel(ep.id, ID)).toBeUndefined();
      expect(() => models.claudeConsoleFetch(restricted, ep.id)).toThrow("cloud endpoint");
    }
    const other = await users.createUser("sam", "pw", profile("Sam"), { admin: false });
    await users.authenticate("sam", "pw");
    expect((await modelRuntimeFor(models, ctx({ userId: other.id }))).getModel(ep.id, ID)).toBeUndefined();
    // Even a fetch asked to use another user's ID or another origin cannot forward the key.
    await expect(models.claudeConsoleFetch(ctx({ userId: other.id }), ep.id)(`${ORIGIN}/v1/messages`)).rejects.toThrow("Set a workspace API key");
    await expect(models.claudeConsoleFetch(general, ep.id)("https://example.test/v1/messages")).rejects.toThrow("only be sent to Anthropic");
    models.editEndpoint(ada, ep.id, { apiKey: NEXT_KEY });

    const cwd = mkdtempSync(join(tmpdir(), "lyrica-console-"));
    const view = new Memory(keyring, users).openThreadView(ada.id, "general");
    const { id } = view.own.createThread({ interface: "cli" });
    const { session, dispose } = await openThreadSession({
      cwd, models, thread: { user: ada, view, pool: "general", threadId: id, interface: "cli", call: models.callContext(ada.id, "general", id) },
      extensions: [pi => pi.registerTool({ name: "read_count", label: "Read count", description: "Read a synthetic count", parameters: Type.Object({ id: Type.Integer() }),
        execute: async (_id, args) => ({ content: [{ type: "text", text: `Fixture ${args.id}: 42` }], details: {} }) })],
    });
    const final: AssistantMessage[] = [];
    const streamed: string[] = [];
    session.subscribe(e => {
      if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") streamed.push(e.assistantMessageEvent.delta);
      if (e.type === "message_end" && e.message.role === "assistant") final.push(e.message);
    });
    try { await session.prompt("Read count seven."); }
    finally { dispose(); rmSync(cwd, { recursive: true, force: true }); }
    expect(streamed).toEqual(["Count: ", "42"]);
    expect(final.at(-1)).toMatchObject({ stopReason: "stop", usage: { input: 17, output: 9, cacheRead: 5, cacheWrite: 3 } });
    expect(requests).toHaveLength(2);
    expect(requests[0]).toMatchObject({ model: ID, stream: true, max_tokens: 8_192, tools: [{ name: "read_count", input_schema: { type: "object" } }] });
    expect(requests[1].messages).toContainEqual({ role: "assistant", content: [{ type: "tool_use", id: "toolu_test", name: "read_count", input: { id: 7 } }] });
    expect(requests[1].thread).toBeUndefined();
    expect(requests[1].messages.at(-1).content).toContainEqual(expect.objectContaining({ type: "tool_result", tool_use_id: "toolu_test", content: "Fixture 7: 42" }));
    expect(keys).toEqual([KEY, NEXT_KEY, NEXT_KEY]);

    const prompt = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
    fail = true;
    const rejected = await runtime.completeSimple(model, prompt);
    expect(rejected.errorMessage).toContain("Replace it with a valid workspace API key");
    expect(rejected.errorMessage).not.toContain(NEXT_KEY);
    expect(keys.at(-1)).toBe(NEXT_KEY); // already-open runtime follows the endpoint's rotated key
    fail = false; redirect = true;
    const moved = await runtime.completeSimple(model, prompt, { maxRetries: 0 });
    expect(moved.errorMessage).toContain("did not forward the API key");
    expect(cloud.requests).toHaveLength(0);
  } finally { vi.unstubAllEnvs(); }
});

it("carries what each Console model takes, keeps its own retry guidance, and refuses a key it cannot send", async () => {
  const { models, ada, ctx } = await withModels();
  const bodies: any[] = [];
  let status = 200;
  let spendCap = false;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/v1/models") return Response.json({ data: [
      { id: "claude-opus-5", max_input_tokens: 200_000, capabilities: { image_input: { supported: true }, thinking: { supported: true, types: { adaptive: { supported: true } } } } },
      { id: "claude-test-budget", max_input_tokens: 32_000, max_tokens: 256, capabilities: { thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } } } },
      { id: "claude-test-thinks", max_input_tokens: 32_000, max_tokens: 4096, capabilities: { thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } } } },
    ] });
    expect(url.pathname).toBe("/v1/messages");
    bodies.push(JSON.parse(String(init?.body)));
    if (status !== 200) {
      return Response.json({ type: "error", error: { message: `synthetic ${status}`, details: spendCap ? { error_code: "enforced_spend_limit_reached" } : undefined } }, {
        status, headers: spendCap ? { "x-should-retry": "false" } : { "retry-after": "0", "x-should-retry": "true" },
      });
    }
    const events = [{ type: "message_start", message: { id: "msg_test", type: "message", role: "assistant", model: "claude-test-budget", content: [], stop_reason: null,
      usage: { input_tokens: 4, output_tokens: 1 } } },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "Thinking about the synthetic reply." } },
      { type: "content_block_stop", index: 0 },
      { type: "message_delta", delta: { stop_reason: "model_context_window_exceeded" }, usage: { output_tokens: 6 } },
    ];
    return new Response(events.map(e => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), { headers: { "content-type": "text/event-stream" } });
  });
  try {
    const ep = await models.addClaudeConsole(ada, { name: "Claude-Console", apiKey: KEY });
    const [opus, budget] = models.offerings(ada.id, ep.id);
    const runtime = await modelRuntimeFor(models, ctx());
    // What the model itself takes comes from Pi's catalogue; Lyrica still owns the conversation.
    expect(runtime.getModel(ep.id, "claude-opus-5")?.compat).toMatchObject({ forceAdaptiveThinking: true, supportsMidConvoToolChanges: true, supportsStrictTools: true, supportsMessageThreads: false });
    const small = runtime.getModel(ep.id, "claude-test-budget")!;
    // A cap too small to leave room for thinking asks for none, rather than a budget Anthropic would refuse.
    expect(small).toMatchObject({ maxTokens: 256, reasoning: false });
    const reply = await runtime.completeSimple(small, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { reasoning: "high" });
    expect(bodies[0]!.thinking?.type ?? "none").not.toBe("enabled");
    expect(bodies[0]!.max_tokens).toBeLessThanOrEqual(256);
    expect(reply.errorMessage).toContain("filled Claude's context window");

    // Where the cap does leave room, the budget stays under it.
    const thinks = runtime.getModel(ep.id, "claude-test-thinks")!;
    expect(thinks).toMatchObject({ maxTokens: 4096, reasoning: true });
    await runtime.completeSimple(thinks, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, { reasoning: "high" });
    expect(bodies[1]!.thinking).toMatchObject({ type: "enabled" });
    expect(bodies[1]!.thinking.budget_tokens).toBeLessThanOrEqual(bodies[1]!.max_tokens);

    // Anthropic's own retry guidance carries through: a rate limit is retried, a spend limit is not.
    const retries = { maxRetries: 2, maxRetryDelayMs: 1000 };
    status = 429;
    const before = bodies.length;
    const capped = await runtime.completeSimple(small, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, retries);
    expect(capped.errorMessage).toContain("rate limit");
    expect(bodies.length).toBeGreaterThan(before);
    spendCap = true;
    const beforeSpend = bodies.length;
    const spent = await runtime.completeSimple(small, { messages: [{ role: "user", content: "hello", timestamp: 1 }] }, retries);
    expect(spent.errorMessage).toContain("monthly spend limit");
    expect(bodies.length - beforeSpend).toBe(1);
  } finally { vi.unstubAllEnvs(); }
});

it("fits a fixed thinking budget under a copy's own Maximum reply length, or sends no thinking when none fits", async () => {
  const { models, ada, ctx } = await withModels();
  const bodies: any[] = [];
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.pathname === "/v1/models") return Response.json({ data: [
      { id: "claude-test-budget", max_input_tokens: 200_000, max_tokens: 64_000, capabilities: { thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } } } },
      { id: "claude-test-short", max_input_tokens: 32_000, max_tokens: 1500, capabilities: { thinking: { supported: true, types: { adaptive: { supported: false }, enabled: { supported: true } } } } },
    ] });
    bodies.push(JSON.parse(String(init?.body)));
    return reply({ type: "text", text: "" }, [{ type: "text_delta", text: "ok" }], "end_turn");
  });
  const ep = await models.addClaudeConsole(ada, { name: "Claude-Console", apiKey: KEY });
  const [budget] = models.offerings(ada.id, ep.id);
  const hello = { messages: [{ role: "user" as const, content: "hello", timestamp: 1 }] };
  // Anthropic refuses a budget under 1,024 or not under max_tokens, so every request with thinking on must keep both.
  const valid = (body: any) => body.thinking?.type !== "enabled" || (body.thinking.budget_tokens >= 1024 && body.thinking.budget_tokens < body.max_tokens);

  models.setOfferingSettings(ada, budget!.id, { maxTokens: 4000 });
  let runtime = await modelRuntimeFor(models, ctx());
  const model = runtime.getModel(ep.id, "claude-test-budget")!;
  expect((await runtime.completeSimple(model, hello, { reasoning: "medium" })).errorMessage).toBeUndefined();
  // Medium's 8,192 is fitted under the copy's 4,000, leaving 1,024 for the answer.
  expect(bodies.at(-1)).toMatchObject({ max_tokens: 4000, thinking: { type: "enabled", budget_tokens: 2976 } });

  // A cap that leaves room for an answer but not for the smallest budget sends no thinking.
  models.setOfferingSettings(ada, budget!.id, { maxTokens: 1500 });
  runtime = await modelRuntimeFor(models, ctx());
  await runtime.completeSimple(runtime.getModel(ep.id, "claude-test-budget")!, hello, { reasoning: "low" });
  expect(bodies.at(-1).max_tokens).toBe(1500);
  expect(bodies.at(-1).thinking?.type ?? "none").not.toBe("enabled");

  // A model whose own cap is that small offers no thinking at all.
  const short = runtime.getModel(ep.id, "claude-test-short")!;
  expect(short).toMatchObject({ maxTokens: 1500, reasoning: false });
  await runtime.completeSimple(short, hello, { reasoning: "low" });
  expect(valid(bodies.at(-1))).toBe(true);
});
