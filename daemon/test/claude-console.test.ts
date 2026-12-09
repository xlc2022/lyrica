import { afterEach, expect, it, vi } from "vitest";
import type { EndpointInfo } from "../src/api.ts";
import { browser, daemon, login, runtime } from "./helpers.ts";

const KEY = "test-only-console-key-1234";
const real = globalThis.fetch;
afterEach(() => vi.unstubAllGlobals());

it("verifies a Claude Console key before saving, lists all pages, and shares models without exposing the key", async () => {
  const rt = await runtime();
  const { d, base, logs } = await daemon(rt);
  await browser(base).post("/api/unlock", { passphrase: "passphrase" });
  const owner = await login(base, "ada", "pw");
  const other = await login(base, "sam", "pw2");
  const path = (id: string) => `/api/u/${id}/endpoints`;
  const reads: (string | null)[] = [];
  let status = 401;
  vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin === base) return real(input, init);
    expect(url.origin + url.pathname).toBe("https://api.anthropic.com/v1/models");
    expect(init?.redirect).toBe("manual");
    const headers = new Headers(init?.headers);
    expect(headers.get("x-api-key")).toBe(KEY);
    expect(headers.get("anthropic-version")).toBe("2026-10-21");
    expect(headers.get("authorization")).toBeNull();
    const after = url.searchParams.get("after_id");
    reads.push(after);
    if (status !== 200) return Response.json({ error: { message: `rejected ${KEY}` } }, { status });
    if (!after) return Response.json({ data: [{ id: "claude-test-a", type: "model" }], has_more: true, last_id: "claude-test-a" });
    return Response.json({ data: [{ id: "claude-test-b", type: "model", max_input_tokens: 200_000, max_tokens: 32_000 }], has_more: false });
  });
  const input = { name: "Claude-Console", api: "claude-console", apiKey: KEY, shared: true };
  expect((await other.post(path(rt.sam.id), input)).status).toBe(403);
  expect((await owner.post(path(rt.ada.id), { ...input, kind: "local", baseUrl: "https://example.test" })).status).toBe(400);
  expect(reads).toEqual([]);
  const rejected = await owner.post<{ error: string }>(path(rt.ada.id), input);
  expect(rejected.status).toBe(400);
  expect(rejected.body.error).toContain("Replace it with a valid workspace API key");
  expect(rejected.body.error).not.toContain(KEY);
  expect((await owner.get(path(rt.ada.id))).body).toEqual([]);

  status = 200;
  const saved = await owner.post<EndpointInfo>(path(rt.ada.id), input);
  expect(saved.status).toBe(200);
  expect(saved.body).toMatchObject({ api: "claude-console", kind: "cloud", baseUrl: "https://api.anthropic.com/v1", shared: true, hasApiKey: true, keyLast4: "1234" });
  expect(saved.body.models.map(m => m.modelId)).toEqual(["claude-test-a", "claude-test-b"]);
  const own = `${path(rt.ada.id)}/${saved.body.id}`;
  const shared = (await other.get<EndpointInfo[]>(path(rt.sam.id))).body;
  expect(shared[0]).toMatchObject({ id: saved.body.id, baseUrl: "https://api.anthropic.com", hasApiKey: true });
  expect(JSON.stringify([saved.body, shared])).not.toContain(KEY);
  expect((await other.patch(`${path(rt.sam.id)}/${saved.body.id}`, { apiKey: "not-their-key" })).status).toBe(403);
  expect((await owner.patch(own, { baseUrl: "https://example.test" })).status).toBe(400);
  expect((await owner.patch(own, { api: "openai-compatible" })).status).toBe(400);
  expect((await owner.get(`${own}/probe`)).body).toMatchObject({ state: "up" });
  expect(reads).toEqual([null, null, "claude-test-a", null]);

  // A key this release cannot send (an import writing the row directly) fails closed, without a request.
  // This endpoint is shared, so its row is in self.db, as an administrator's import would write it.
  d.keyring.self().prepare("UPDATE endpoints SET api_key = ? WHERE id = ?").run("sk-ant-oat01-synthetic-plan-token", saved.body.id);
  const probes = await owner.get<{ state: string }>(`${own}/probe`);
  expect(probes.body.state).toBe("down");
  expect(reads.at(-1)).toBe(null);

  expect((await owner.patch(own, { apiKey: KEY })).status).toBe(200);
  status = 403;
  const refused = await owner.post<{ error: string }>(`${own}/discover`);
  expect(refused.status).toBe(400);
  expect(refused.body.error).toContain("Check its workspace and model permissions");
  expect((await owner.get<EndpointInfo[]>(path(rt.ada.id))).body[0]?.models.map(m => m.status)).toEqual(["listed", "listed"]);
  expect(logs.join("\n")).not.toContain(KEY);
});
