import { afterEach, describe, expect, it, vi } from "vitest";
import { PLAN_URLS, isPlanLimit, planLimitReset } from "@lyrica/core";
import { profile, withModels } from "../../core/test/helpers.ts";
import { modelRuntimeFor, planCatalog, planError, startPlanSignIn } from "../src/index.ts";

const TOKEN_URLS = { chatgpt: "https://auth.openai.com/api/accounts/oauth/token", codex: "https://auth.openai.com/oauth/token", grok: "https://auth.x.ai/oauth2/token" };
type Kind = keyof typeof TOKEN_URLS;
/** A made-up access token shaped like OpenAI's, carrying the ChatGPT account ID the Codex login reads from it. */
const fakeJwt = (n: number) => ["{}", JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-ada" }, n })].map((p) => Buffer.from(p).toString("base64url")).join(".") + ".sig";
/** OpenAI's own words for the Subscription Sharing limit (`subscription_sharing_usage_limit_exceeded`). */
const SHARING_LIMIT = "The ChatGPT user has reached their Subscription Sharing usage limit. Ask the user to try again after their usage limit resets or use an API key instead.";
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; vi.restoreAllMocks(); });

/** The user with a ChatGPT plan whose sign-in has `expires`, and its first model in their general column. */
async function setup(expires = Date.now() + 3_600_000, kind: Kind = "chatgpt") {
  const m = await withModels();
  m.models.setPlanCatalog(planCatalog);
  const plan = m.models.addPlan(m.ada, { name: kind, plan: kind, credential: { access: "at-1", refresh: "rt-1", expires, clientId: "client-1", scopes: [] } });
  const offerings = await m.models.discover(m.ada, plan.id);
  m.models.setColumnTask(m.ada.id, "general", "chat", { offeringId: offerings.find((o) => o.modelId === "gpt-6.2-sol")?.id ?? offerings[0]!.id });
  return { ...m, plan, offerings };
}

/** OpenAI's token endpoint, answering each refresh with `status` (and a fresh token when it is 200). */
function tokenEndpoint(status = 200, kind: Kind = "chatgpt") {
  const calls: string[] = [];
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url !== TOKEN_URLS[kind]) throw new Error("Unexpected URL in fake plan transport");
    calls.push(String(init?.body));
    await new Promise((r) => setTimeout(r, 20));
    if (status !== 200) return new Response('{"error":"invalid_grant"}', { status });
    return Response.json({ access_token: kind === "codex" ? fakeJwt(calls.length + 1) : `at-${calls.length + 1}`, refresh_token: `rt-${calls.length + 1}`, scope: "openid chatgpt.tokens.use.direct", expires_in: 3600 });
  }) as typeof fetch;
  return calls;
}

describe("a ChatGPT plan", () => {
  it("is cloud, the user's own, and never in a private or local-only thread's runtime", async () => {
    const s = await setup();
    expect(s.plan).toMatchObject({ kind: "cloud", api: "chatgpt", shared: false, baseUrl: PLAN_URLS.chatgpt });
    expect(s.plan.apiKey).toBeUndefined();
    for (const ctx of [s.ctx({ pool: "private" }), s.ctx({ localOnly: true })]) {
      const runtime = await modelRuntimeFor(s.models, ctx);
      expect(runtime.getProvider(s.plan.id)).toBeUndefined();
    }
    const general = await modelRuntimeFor(s.models, s.ctx());
    // Its chat models; ChatGPT Images is the image tool, called from core, not a chat model.
    expect(general.getModels(s.plan.id).map((m) => m.id).sort()).toEqual(s.offerings.map((o) => o.modelId).filter((id) => id !== "chatgpt-images").sort());

    const bo = await s.users.createUser("bo", "pw", profile("Bo"), { admin: false });
    await s.users.authenticate("bo", "pw");
    expect(s.models.endpoint(bo.id, s.plan.id)).toBeUndefined();
  });

  it("plans by a context window set by hand, past the one its catalogue lists", async () => {
    const s = await setup();
    const o = s.offerings.find((x) => x.modelId === "gpt-6.2-sol")!;
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    const model = runtime.getModel(s.plan.id, "gpt-6.2-sol")!;
    expect(model.contextWindow).toBe(o.contextWindow);
    s.models.setCapabilities(s.ada, o.id, { contextWindow: 1_000_000 });
    await (runtime as unknown as { prepareRequest(m: typeof model): Promise<unknown> }).prepareRequest(model);
    expect(model.contextWindow).toBe(1_000_000);
  });

  it("refuses a name an endpoint can't have, before a sign-in is started for it", async () => {
    const s = await setup();
    expect(() => s.models.checkEndpointName("My ChatGPT")).toThrow(/letters, digits/);
    for (const name of ["chatgpt-2", "ChatGPT", "OpenAI"]) expect(() => s.models.checkEndpointName(name)).not.toThrow();
  });

  it("has no URL or key to edit, and merges only with another plan", async () => {
    const s = await setup();
    expect(() => s.models.editEndpoint(s.ada, s.plan.id, { baseUrl: "https://example.com/v1" })).toThrow(/signs in with ChatGPT/);
    expect(() => s.models.editEndpoint(s.ada, s.plan.id, { apiKey: "sk-x" })).toThrow(/signs in with ChatGPT/);
    expect(() => s.models.merge(s.ada, s.plan.id, s.openrouter.id)).toThrow(/only with another plan of the same kind/);
  });

  it("refreshes once for concurrent calls and keeps the new sign-in", async () => {
    const s = await setup(Date.now() - 1000);
    const calls = tokenEndpoint();
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    const [a, b] = await Promise.all([runtime.getAuth(s.plan.id), runtime.getAuth(s.plan.id)]);
    expect(calls).toHaveLength(1);
    expect(a?.auth.apiKey).toBe("at-2");
    expect(b?.auth.apiKey).toBe("at-2");
    expect(s.models.planCredential(s.ada.id, s.plan.id)).toMatchObject({ access: "at-2", refresh: "rt-2", clientId: "client-1" });
    // A runtime made later, as after a restart, uses the saved sign-in without refreshing.
    await (await modelRuntimeFor(s.models, s.ctx())).getAuth(s.plan.id);
    expect(calls).toHaveLength(1);
  });

  it("is signed out when OpenAI refuses the refresh, and the router skips it until it signs in again", async () => {
    const s = await setup(Date.now() - 1000);
    tokenEndpoint(400);
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    await expect(runtime.getAuth(s.plan.id)).rejects.toThrow();
    expect(s.models.endpoint(s.ada.id, s.plan.id)?.signedOut).toBe(true);
    expect(s.models.planCredential(s.ada.id, s.plan.id)).toBeUndefined();
    expect(() => s.models.resolve("chat", s.ctx())).toThrow(/chatgpt is signed out/);

    s.models.setPlanCredential(s.ada.id, s.plan.id, { access: "at-9", refresh: "rt-9", expires: Date.now() + 3_600_000 });
    expect(s.models.resolve("chat", s.ctx()).endpoint.id).toBe(s.plan.id);
  });

  it.each([200, 400])("keeps a sign-in made, or a sign-out, while the old one is being refreshed (HTTP %s)", async (status) => {
    for (const now of [{ access: "at-9", refresh: "rt-9", expires: Date.now() + 3_600_000 }, null]) {
      const s = await setup(Date.now() - 1000);
      const calls = tokenEndpoint(status);
      const auth = (await modelRuntimeFor(s.models, s.ctx())).getAuth(s.plan.id).catch(() => undefined);
      await vi.waitFor(() => expect(calls).toHaveLength(1), { interval: 1 });
      s.models.setPlanCredential(s.ada.id, s.plan.id, now);
      await auth;
      expect(s.models.planCredential(s.ada.id, s.plan.id)?.access).toBe(now?.access);
      globalThis.fetch = realFetch;
    }
  });

  it("stays a thread's model once its usage limit is reached, for every task, so nothing falls back", async () => {
    const s = await setup();
    s.models.setColumnTask(s.ada.id, "general", "chat", [s.offerings[0]!.id, s.cloudRef.offeringId].map((offeringId) => ({ offeringId })));
    s.models.reportPlanLimit(s.plan.id);
    const r = s.models.resolve("chat", s.ctx());
    expect(r.endpoint.id).toBe(s.plan.id);
    expect(r.skipped).toEqual([]);
    // So does a subagent's or a background job's: none falls back.
    s.models.setColumnTask(s.ada.id, "general", "title", [s.offerings[0]!.id, s.cloudRef.offeringId].map((offeringId) => ({ offeringId })));
    expect(s.models.resolve("title", s.ctx()).endpoint.id).toBe(s.plan.id);
  });

  it("knows when its limit resets, from any reply that hits it, and says so once", async () => {
    const s = await setup();
    const resetsAt = Math.floor(Date.now() / 1000) + 30 * 60;
    globalThis.fetch = (async () => Response.json({ error: { code: "usage_limit_reached", plan_type: "plus", resets_at: resetsAt } }, { status: 429 })) as typeof fetch;
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    const model = runtime.getModel(s.plan.id, "gpt-6.2-sol")!;
    let error: string | undefined;
    for await (const e of runtime.streamSimple(model, { messages: [{ role: "user", content: "Hello.", timestamp: 0 }] })) if (e.type === "error") error = e.error.errorMessage;
    expect(error).toMatch(/usage_limit_reached/);
    const until = s.models.planLimitedUntil(s.plan.id)!;
    expect(until).toBe(resetsAt * 1000);
    // Known already: reporting it again isn't news.
    expect(s.models.reportPlanLimit(s.plan.id, until)).toBe(false);
    expect(planLimitReset("You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.", 0)).toBe(95 * 60_000);
    expect(planLimitReset('{"code":"usage_limit_reached","resets_in_seconds":120}', 0)).toBe(120_000);
    expect(planLimitReset("The usage limit has been reached")).toBeUndefined();
  });

  it("counts only the provider's own limit, not a refusal that mentions one", () => {
    for (const real of [
      'OpenAI API error (429): {"error":{"code":"subscription_sharing_usage_limit_exceeded","message":"You reached your usage limit."}}',
      "Error Code usage_limit_reached: The usage limit has been reached resets_at=1900000000",
      "You have hit your ChatGPT usage limit (plus plan). Try again in ~95 min.",
      "The usage limit has been reached",
      // The Subscription Sharing limit as a stream's error event leaves it: the OpenAI SDK keeps only the message, Pi's Codex adds its prefix.
      SHARING_LIMIT,
      `Codex error: ${SHARING_LIMIT}`,
    ]) expect(isPlanLimit(real), real).toBe(true);
    for (const other of [
      // A refusal whose body echoes what it was sent, and a short rate limit: neither is the plan's limit.
      'OpenAI API error (400): {"error":{"message":"Invalid input: \'why does it say usage limit reached?\'"}}',
      `OpenAI API error (400): Invalid input: '${SHARING_LIMIT}'`,
      `Why does it say "${SHARING_LIMIT}"?`,
      "OpenAI API error (429): Rate limit reached for gpt-5 on tokens per min. Please try again in 2s.",
      "Request was aborted",
    ]) expect(isPlanLimit(other), other).toBe(false);
  });

  it("reads the reset from a refusal that comes as a stream event", async () => {
    const s = await setup();
    const resetsAt = Math.floor(Date.now() / 1000) + 40 * 60;
    const event = { type: "error", code: "usage_limit_reached", message: "The usage limit has been reached", resets_at: resetsAt };
    globalThis.fetch = (async () => new Response(`data: ${JSON.stringify(event)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    const model = runtime.getModel(s.plan.id, "gpt-6.2-sol")!;
    for await (const _ of runtime.streamSimple(model, { messages: [{ role: "user", content: "Hello.", timestamp: 0 }] }));
    expect(s.models.planLimitedUntil(s.plan.id)).toBe(resetsAt * 1000);
  });

  it("waits for the Subscription Sharing limit that comes as a stream's error event, on ChatGPT and Codex", async () => {
    const event = { type: "error", code: "subscription_sharing_usage_limit_exceeded", message: SHARING_LIMIT, param: null, sequence_number: 0 };
    for (const kind of ["chatgpt", "codex"] as const) {
      globalThis.fetch = realFetch;
      const s = await setup(Date.now() + 3_600_000, kind);
      if (kind === "codex") s.models.setPlanCredential(s.ada.id, s.plan.id, { access: fakeJwt(1), refresh: "rt-1", expires: Date.now() + 3_600_000 });
      globalThis.fetch = (async () => new Response(`event: error\ndata: ${JSON.stringify(event)}\n\n`, { status: 200, headers: { "content-type": "text/event-stream" } })) as typeof fetch;
      const runtime = await modelRuntimeFor(s.models, s.ctx());
      const model = runtime.getModel(s.plan.id, s.offerings[0]!.modelId)!;
      let error: string | undefined;
      for await (const e of runtime.streamSimple(model, { messages: [{ role: "user", content: "Hello.", timestamp: 0 }] }, { transport: "sse" } as never)) if (e.type === "error") error = e.error.errorMessage;
      expect(error, kind).toContain(SHARING_LIMIT);
      expect(s.models.planLimitedUntil(s.plan.id), kind).toBeDefined();
    }
  });

  it("sends only what Sign in with ChatGPT accepts: no configuration_update item, no fields it rejects", async () => {
    const s = await setup();
    const bodies: Record<string, unknown>[] = [];
    globalThis.fetch = (async (_: unknown, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ error: { message: "stop here" } }, { status: 400 });
    }) as typeof fetch;
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    // A model whose catalogue entry takes its thinking level mid-conversation, as GPT-6.1 Sol's does.
    const model = runtime.getModel(s.plan.id, "gpt-6.1-sol")!;
    for await (const _ of runtime.streamSimple(model, { messages: [{ role: "user", content: "Hello.", timestamp: 0 }] }, { reasoning: "high", maxTokens: 4096 }));
    const body = bodies[0]!;
    expect((body.input as { type?: string }[]).map((i) => i.type)).not.toContain("configuration_update");
    expect(body).toMatchObject({ reasoning: { effort: "high" } });
    for (const field of ["max_output_tokens", "prompt_cache_retention", "prompt_cache_options"]) expect(body).not.toHaveProperty(field);
  });

  it("waits longer each time it's still limited when its guess of the reset runs out", async () => {
    const s = await setup();
    vi.useFakeTimers({ now: 0, toFake: ["Date"] });
    try {
      const hour = 3_600_000;
      s.models.reportPlanLimit(s.plan.id);
      expect(s.models.planLimitedUntil(s.plan.id)).toBe(hour);
      // Refused again during the wait: the guess stands.
      vi.setSystemTime(hour / 2);
      s.models.reportPlanLimit(s.plan.id);
      expect(s.models.planLimitedUntil(s.plan.id)).toBe(hour);
      // Refused again just after it: two hours, then four, then at most six.
      let at = hour + 60_000;
      for (const wait of [2, 4, 6, 6]) {
        vi.setSystemTime(at);
        s.models.reportPlanLimit(s.plan.id);
        expect(s.models.planLimitedUntil(s.plan.id)! - at).toBe(wait * hour);
        at += wait * hour + 60_000;
      }
      // A limit long after the last guess starts again at an hour, and a known reset is used as it is.
      vi.setSystemTime(at + 24 * hour);
      s.models.reportPlanLimit(s.plan.id);
      expect(s.models.planLimitedUntil(s.plan.id)! - (at + 24 * hour)).toBe(hour);
    } finally { vi.useRealTimers(); }
  });

  it("keeps a network failure from signing it out", async () => {
    const s = await setup(Date.now() - 1000);
    tokenEndpoint(503);
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    await expect(runtime.getAuth(s.plan.id)).rejects.toThrow();
    expect(s.models.endpoint(s.ada.id, s.plan.id)?.signedOut).toBeUndefined();
  });

  it("works the same for a Grok plan, on xAI's provider", async () => {
    const s = await setup(Date.now() - 1000, "grok");
    expect(s.plan).toMatchObject({ api: "grok", kind: "cloud", baseUrl: PLAN_URLS.grok });
    expect(s.offerings.every((o) => o.modelId.startsWith("grok"))).toBe(true);
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    expect(runtime.getModels(s.plan.id).length).toBe(s.offerings.length);
    tokenEndpoint(400, "grok");
    await expect(runtime.getAuth(s.plan.id)).rejects.toThrow();
    expect(s.models.endpoint(s.ada.id, s.plan.id)?.signedOut).toBe(true);
  });
});

describe("a Codex plan", () => {
  it("is ChatGPT through the Codex CLI's login: cloud, the user's own, on Pi's Codex provider", async () => {
    const s = await setup(Date.now() + 3_600_000, "codex");
    expect(s.plan).toMatchObject({ api: "codex", kind: "cloud", shared: false, baseUrl: PLAN_URLS.codex });
    expect(s.plan.apiKey).toBeUndefined();
    expect(s.offerings.length).toBeGreaterThan(0);
    expect(s.offerings.every((o) => o.modelId.startsWith("gpt-"))).toBe(true);
    expect(s.offerings.some((o) => o.modelId === "chatgpt-images")).toBe(false);
    const runtime = await modelRuntimeFor(s.models, s.ctx({ pool: "private" }));
    expect(runtime.getProvider(s.plan.id)).toBeUndefined();
    const general = await modelRuntimeFor(s.models, s.ctx());
    expect(general.getModels(s.plan.id).every((m) => m.api === "openai-codex-responses")).toBe(true);
  });

  it("refreshes with the Codex client and keeps the account ID, and is signed out when OpenAI refuses", async () => {
    const s = await setup(Date.now() - 1000, "codex");
    const calls = tokenEndpoint(200, "codex");
    const runtime = await modelRuntimeFor(s.models, s.ctx());
    await runtime.getAuth(s.plan.id);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain("client_id=app_");
    expect(s.models.planCredential(s.ada.id, s.plan.id)).toMatchObject({ access: fakeJwt(2), refresh: "rt-2", accountId: "acct-ada" });

    s.models.setPlanCredential(s.ada.id, s.plan.id, { access: "at-1", refresh: "rt-1", expires: Date.now() - 1000 });
    tokenEndpoint(401, "codex");
    await expect((await modelRuntimeFor(s.models, s.ctx())).getAuth(s.plan.id)).rejects.toThrow(/Codex refused the sign-in refresh \(HTTP 401\)/);
    expect(s.models.endpoint(s.ada.id, s.plan.id)?.signedOut).toBe(true);
  });

  it("signs in with the Codex CLI's browser login, refusing an address from another sign-in", async () => {
    const first = await startPlanSignIn("codex", "00000000-0000-4000-8000-000000000001");
    const url = new URL(first.url);
    expect(url.origin + url.pathname).toBe("https://auth.openai.com/oauth/authorize");
    expect(url.searchParams.get("redirect_uri")).toBe("http://localhost:1455/auth/callback");
    expect(first.code).toBeUndefined();
    await expect(first.finish("http://localhost:1455/auth/callback?code=c&state=not-this-one")).rejects.toThrow(/State mismatch/);
    first.cancel();
  });
});

describe("a provider's refusal", () => {
  it("is one fixed line naming the provider, never the provider's own text", () => {
    const e = new Error('token request failed (400): {"error":"invalid_grant","echo":"FAKE-refresh-value"}');
    expect(planError(e, "chatgpt", "sign-in").message).toBe("ChatGPT refused the sign-in (HTTP 400).");
    expect(planError(new Error("token refresh failed (HTTP 401)"), "grok", "sign-in refresh").message).toBe("Grok refused the sign-in refresh (HTTP 401).");
    expect(planError(new Error("state mismatch\nmore"), "chatgpt", "sign-in").message).toBe("state mismatch");
  });
});

describe("a ChatGPT sign-in", () => {
  it("lets go of the listener on port 1455 when it is cancelled", async () => {
    const id = "00000000-0000-4000-8000-000000000001";
    const first = await startPlanSignIn("chatgpt", id);
    first.cancel();
    const second = await startPlanSignIn("chatgpt", id); // "Port 1455 is in use" if the first still held it
    second.cancel();
    expect(second.url).toContain("auth");
  });
});
