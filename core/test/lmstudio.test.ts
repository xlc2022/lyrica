import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { fakeOpenAI } from "./fake-openai.ts";
import { profile, withModels } from "./helpers.ts";

const servers: Server[] = [];
afterEach(() => { for (const s of servers.splice(0)) s.close(); });

/** A fake LM Studio: its OpenAI-compatible list, and its own REST API's models, load and unload. */
async function fakeLmStudio(o: { context?: number; max: number; refuseAbove?: number; vision?: boolean; reasoning?: unknown }) {
  let loaded: number | undefined = o.context, vision = o.vision, reasoning = o.reasoning;
  const calls: string[] = [];
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (c) => (body += c));
    req.on("end", () => {
      const json = (status: number, v: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(v)); };
      if (req.method === "GET" && req.url === "/v1/models") return json(200, { object: "list", data: [{ id: "qwen-flash", object: "model" }] });
      if (req.method === "GET" && req.url === "/api/v1/models") {
        return json(200, { models: [{ type: "llm", key: "qwen-flash", max_context_length: o.max, capabilities: { vision: vision ?? false, trained_for_tool_use: true, ...(reasoning !== undefined ? { reasoning } : {}) }, loaded_instances: loaded ? [{ id: "qwen-flash", config: { context_length: loaded, parallel: 4 } }] : [] }] });
      }
      const b = JSON.parse(body || "{}") as { instance_id?: string; model?: string; context_length?: number };
      if (req.method === "POST" && req.url === "/api/v1/models/unload") { calls.push(`unload ${b.instance_id}`); loaded = undefined; return json(200, { instance_id: b.instance_id }); }
      if (req.method === "POST" && req.url === "/api/v1/models/load") {
        calls.push(`load ${b.model} ${b.context_length}`);
        if (o.refuseAbove && b.context_length! > o.refuseAbove) return json(400, { error: { message: "Insufficient memory to load the model." } });
        loaded = b.context_length;
        return json(200, { type: "llm", instance_id: b.model, status: "loaded" });
      }
      res.writeHead(404); res.end();
    });
  });
  servers.push(server);
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, calls, loadInStudio: (n: number | undefined) => { loaded = n; }, setVision: (v: boolean) => { vision = v; }, setReasoning: (r: unknown) => { reasoning = r; } };
}

describe("LM Studio context", () => {
  it("plans by the loaded context, and loads the model again with a longer one", async () => {
    const studio = await fakeLmStudio({ context: 4096, max: 131072 });
    const s = await withModels();
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering).toMatchObject({ contextWindow: 4096, parallel: 4 });
    expect(await s.models.localContext(s.ada.id, o!.id)).toEqual({ served: 4096, max: 131072 });
    expect(s.models.localCopies(s.ada, s.ctx()).map((c) => c.name)).toContain("qwen-flash");
    // A private or local-only thread has none: the models tool isn't there.
    expect(s.models.localCopies(s.ada, s.ctx({ localOnly: true }))).toEqual([]);

    await s.models.loadLocalContext(s.ada, o!.id, 65536);
    expect(studio.calls).toEqual(["unload qwen-flash", "load qwen-flash 65536"]);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.contextWindow).toBe(65536);
  });

  it("reads the loaded context again, so a load made in LM Studio itself is planned by, and keeps it once unloaded", async () => {
    const studio = await fakeLmStudio({ context: 4096, max: 262144 });
    const s = await withModels();
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [o] = await s.models.discover(s.ada, ep.id);
    studio.loadInStudio(262144);
    await s.models.refreshServed(s.ada.id, o!.id);
    expect(s.models.offeringSettings(s.ada.id, o!.id).contextWindow).toEqual({ value: 262144, source: "host" });
    studio.loadInStudio(undefined);
    await s.models.refreshServed(s.ada.id, o!.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.contextWindow).toBe(262144);
    // So does reading the whole list again.
    await s.models.discover(s.ada, ep.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering).toMatchObject({ contextWindow: 262144, parallel: 4 });
  });

  it("leaves an unloaded model's window to the hand setting, not its maximum", async () => {
    const studio = await fakeLmStudio({ max: 131072 });
    const s = await withModels();
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.contextWindow).toBeUndefined();
    expect(await s.models.localContext(s.ada.id, o!.id)).toEqual({ max: 131072 });
  });

  it("takes vision from LM Studio's own API", async () => {
    const s = await withModels();
    const sees = await fakeLmStudio({ max: 131072, vision: true });
    const [o] = await s.models.discover(s.ada, s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: sees.baseUrl }).id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.vision).toBe(true);
    const blind = await fakeLmStudio({ max: 131072 });
    const [b] = await s.models.discover(s.ada, s.models.addEndpoint(s.ada, { name: "studio-2", kind: "local", baseUrl: blind.baseUrl }).id);
    expect(s.models.offering(s.ada.id, b!.id)!.offering.vision).toBe(false);
  });

  it("takes thinking from LM Studio's own API, so a thinking model thinks", async () => {
    const s = await withModels();
    const add = async (name: string, reasoning?: unknown) => {
      const studio = await fakeLmStudio({ max: 262144, reasoning });
      const [o] = await s.models.discover(s.ada, s.models.addEndpoint(s.ada, { name, kind: "local", baseUrl: studio.baseUrl }).id);
      return { studio, r: s.models.offering(s.ada.id, o!.id)! };
    };
    const { studio, r: on } = await add("studio", { allowed_options: ["off", "on"], default: "on" });
    expect(on.offering.reasoning).toEqual(["medium"]);
    expect(s.models.thinkingFor({ ...on, label: "studio/qwen-flash" }, "medium")).toEqual({ level: "medium" });
    expect(s.models.thinkingFor({ ...on, label: "studio/qwen-flash" }, "high")).toEqual({ level: "medium" });
    expect(s.models.thinkingFor({ ...on, label: "studio/qwen-flash" }, "off")).toEqual({ level: "off" });
    const always = (await add("studio-4", { allowed_options: ["on"], default: "on" })).r;
    expect(always.offering).toMatchObject({ reasoning: ["medium"], alwaysThinks: true });
    expect(s.models.thinkingFor({ ...always, label: "studio-4/qwen-flash" }, "off")).toEqual({ level: "medium", note: "studio-4/qwen-flash can't turn thinking off, so it thought at medium" });
    expect((await add("studio-2", { allowed_options: ["off", "low", "medium", "high"], default: "medium" })).r.offering.reasoning).toEqual(["low", "medium", "high"]);
    expect((await add("studio-3")).r.offering.reasoning).toBeUndefined();

    // One stored before discovery read thinking catches up before its next request.
    studio.setReasoning(undefined);
    const [o] = await s.models.discover(s.ada, on.endpoint.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.reasoning).toBeUndefined();
    studio.setReasoning({ allowed_options: ["off", "on"], default: "on" });
    await s.models.refreshServed(s.ada.id, o!.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.reasoning).toEqual(["medium"]);
  });

  it("takes embedding models and tool use from LM Studio's own API", async () => {
    const s = await withModels();
    const studio = await fakeOpenAI({ models: [{ id: "nomic-embed" }, { id: "flash" }, { id: "plain" }], lmStudio: [
      { type: "embedding", key: "nomic-embed", capabilities: {}, loaded_instances: [] },
      { type: "llm", key: "flash", capabilities: { vision: true, trained_for_tool_use: true }, loaded_instances: [] },
      { type: "llm", key: "plain", capabilities: { vision: false, trained_for_tool_use: false }, loaded_instances: [] },
    ] });
    const found = await s.models.discover(s.ada, s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl }).id);
    const [embed, flash, plain] = ["nomic-embed", "flash", "plain"].map((id) => s.models.offering(s.ada.id, found.find((o) => o.modelId === id)!.id)!.offering);
    expect(embed).toMatchObject({ embedding: true });
    expect(flash).toMatchObject({ tools: true });
    expect(flash!.embedding).toBeUndefined();
    // LM Studio runs tools for a model not trained for them, so that isn't a no.
    expect(plain!.tools).toBeUndefined();
    expect(s.models.textModels(s.ctx()).map((m) => m.label)).not.toContain("studio/nomic-embed");
  });

  it("catches up a model stored as blind once a request or a restart's re-read sees its vision", async () => {
    const s = await withModels();
    const studio = await fakeLmStudio({ max: 131072 });
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.vision).toBe(false);
    studio.setVision(true);
    // Before a request, even with the model unloaded.
    await s.models.refreshServed(s.ada.id, o!.id);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.vision).toBe(true);

    // Once per run, the first unlock reads every local endpoint, shared ones as an administrator.
    const shared = await fakeLmStudio({ max: 131072 });
    const sh = s.models.addEndpoint(s.ada, { name: "shared-studio", kind: "local", baseUrl: shared.baseUrl }, { shared: true });
    const [so] = await s.models.discover(s.ada, sh.id);
    studio.setVision(false);
    shared.setVision(true);
    const sam = await s.users.createUser("sam", "pw", profile("Sam"), { admin: false });
    await s.users.authenticate("sam", "pw");
    await s.models.rereadLocal(sam);
    expect(s.models.offering(s.ada.id, so!.id)!.offering.vision).toBe(true);
    await s.models.rereadLocal(s.ada);
    expect(s.models.offering(s.ada.id, o!.id)!.offering.vision).toBe(false);
    // Not again in the same run.
    shared.setVision(false);
    await s.models.rereadLocal(s.ada);
    expect(s.models.offering(s.ada.id, so!.id)!.offering.vision).toBe(true);
  });

  it("passes LM Studio's refusal on and loads the model again as it was", async () => {
    const studio = await fakeLmStudio({ context: 8192, max: 131072, refuseAbove: 32768 });
    const s = await withModels();
    const ep = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl });
    const [o] = await s.models.discover(s.ada, ep.id);
    await expect(s.models.loadLocalContext(s.ada, o!.id, 131072)).rejects.toThrow("LM Studio answered 400: Insufficient memory to load the model.");
    expect(studio.calls).toEqual(["unload qwen-flash", "load qwen-flash 131072", "load qwen-flash 8192"]);
  });

  it("isn't offered for a local server that isn't LM Studio, and a shared one needs an administrator", async () => {
    const s = await withModels();
    expect(await s.models.localContext(s.ada.id, s.localRef.offeringId)).toBeNull();
    expect(s.models.localCopies(s.ada, s.ctx())).toEqual([]);
    await expect(s.models.loadLocalContext(s.ada, s.localRef.offeringId, 65536)).rejects.toThrow("isn't LM Studio");

    const studio = await fakeLmStudio({ context: 4096, max: 131072 });
    const shared = s.models.addEndpoint(s.ada, { name: "studio", kind: "local", baseUrl: studio.baseUrl }, { shared: true });
    const [o] = await s.models.discover(s.ada, shared.id);
    const sam = await s.users.createUser("sam", "pw", profile("Sam"), { admin: false });
    await s.users.authenticate("sam", "pw");
    expect(s.models.localCopies(sam, s.models.callContext(sam.id, "general", "web/t"))).toEqual([]);
    await expect(s.models.loadLocalContext(sam, o!.id, 65536)).rejects.toThrow("only an administrator");
  });
});

describe("a thread's context limit", () => {
  it("is saved with the thread, cleared with null, and inherited by its children", async () => {
    const s = await withModels();
    s.models.setContextLimit(s.ada.id, "web/a", 16384);
    const parent = s.models.callContext(s.ada.id, "general", "web/a");
    expect(parent.contextLimit).toBe(16384);
    expect(s.models.inheritContext(parent, "web/b").contextLimit).toBe(16384);
    s.models.setContextLimit(s.ada.id, "web/a", null);
    expect(s.models.callContext(s.ada.id, "general", "web/a").contextLimit).toBeUndefined();
    expect(() => s.models.setContextLimit(s.ada.id, "web/a", 100)).toThrow("1024 or more");
  });
});
