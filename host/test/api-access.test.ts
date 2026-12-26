// API access (docs/briefs/host-openai-endpoint.md): one model, a key, its own listener, and no way in to the rest.
import http from "node:http";
import https from "node:https";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { execFileSync } from "node:child_process";
import { ApiAccess, hashKey, keyMatches, rebuild, Scrubber } from "../src/api-access.ts";
import { makeIdentity } from "../src/identity.ts";
import { LlamaCpp, Vllm } from "../src/backends.ts";
import { ggufBytes } from "../src/gguf.ts";
import type { TextModel } from "../src/library.ts";
import { Runtime } from "../src/runtime.ts";
import { StateFile } from "../src/state.ts";
import { Scheduler } from "../src/scheduler.ts";
import { FakeGpus, fakeLlamaRouter } from "./fakes.ts";
import { call, lyrica, pair, quietLog, startHost } from "./helpers.ts";
import { until } from "../../core/test/tools.ts";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

const CHAT = "chat/Qwen3-8B-Q4_K_M.gguf";
const EMBED = "embed/embed-Q8_0.gguf";

function models(): string {
  const dir = mkdtempSync(join(tmpdir(), "lyrica-models-"));
  mkdirSync(join(dir, "chat"));
  mkdirSync(join(dir, "embed"));
  writeFileSync(join(dir, CHAT), ggufBytes({ "general.architecture": "qwen3", "qwen3.context_length": 8192, "tokenizer.ggml.model": "gpt2", "tokenizer.chat_template": "{% if tools %}{% endif %}" }));
  writeFileSync(join(dir, EMBED), ggufBytes({ "general.architecture": "qwen3", "qwen3.pooling_type": 3, "tokenizer.ggml.model": "gpt2" }));
  return dir;
}

/** The dashboard at the machine: plain HTTP on the local listener. */
function local(port: number, path: string, method = "GET", body?: unknown): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: { host: "127.0.0.1:7236", "content-type": "application/json" } }, (res) => {
      let d = "";
      res.on("data", (c) => (d += c));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: d ? JSON.parse(d) : {} }));
    });
    r.on("error", reject);
    r.end(body === undefined ? undefined : JSON.stringify(body));
  });
}

async function stack() {
  const dir = models();
  const serving = mkdtempSync(join(tmpdir(), "lyrica-serving-"));
  const router = await fakeLlamaRouter("loaded", { serving });
  open.push({ close: () => router.server.close() });
  const h = await startHost({ modelsDir: dir });
  open.push(h.host);
  const llamacpp = new LlamaCpp({ url: router.url, serving, models: "/models", device: (i) => `CUDA${i}` });
  const vllm = new Vllm({ url: "http://127.0.0.1:1/{port}", serving, models: "/models" });
  const scheduler = new Scheduler({ monitor: new FakeGpus([24]), backends: { llamacpp, vllm }, state: h.host.state, log: quietLog });
  h.host.runtime = new Runtime({ scheduler, modelsDir: dir, state: h.host.state, log: quietLog });
  await h.host.runtime.start();
  const on = async (model = CHAT, shareCache = false) => {
    const r = await local(h.local, "/dashboard/api-access", "POST", { model, shareCache });
    expect(r.status).toBe(200);
    // Turning on loads the model in the background.
    for (let i = 0; i < 100 && h.host.runtime!.scheduler.placement(model) === null; i++) await new Promise((x) => setTimeout(x, 20));
    return { key: r.body.key as string, port: h.host.apiAccess.listening };
  };
  return { ...h, router, on };
}

const ask = (port: number, path: string, o: { key?: string; body?: unknown; headers?: Record<string, string>; method?: string } = {}) =>
  call({ port, path, method: o.method, body: o.body, headers: { ...(o.key ? { authorization: `Bearer ${o.key}` } : {}), ...o.headers } });

describe("API access", () => {
  it("listens only while on, answers only its key, and lets a right key through a guessing limit", async () => {
    const s = await stack();
    expect(s.host.apiAccess.listening).toBe(0);
    const { key, port } = await s.on();
    expect(key).toMatch(/^lyh-[A-Za-z0-9_-]{43}$/);
    // Only the hash is kept.
    expect(JSON.stringify(s.host.state.get())).not.toContain(key);
    expect(s.host.state.get().apiAccess?.keyHash).toBe(hashKey(key));

    expect((await ask(port, "/v1/models")).status).toBe(401);
    // No key counts as a wrong one: with it, ten in all.
    for (let i = 0; i < 9; i++) expect((await ask(port, "/v1/models", { key: "lyh-wrong", headers: { "x-forwarded-for": `10.0.0.${i}` } })).status).toBe(401);
    // The limit is the socket's address, whatever X-Forwarded-For says; a right key is checked first.
    expect((await ask(port, "/v1/models", { key: "lyh-wrong", headers: { "x-forwarded-for": "10.9.9.9" } })).status).toBe(429);
    const listed = await ask(port, "/v1/models", { key });
    expect(listed.status).toBe(200);
    expect(listed.body.data.map((m: { id: string }) => m.id)).toEqual([CHAT]);

    // Regenerate ends the old key at once.
    const fresh = (await local(s.local, "/dashboard/api-access/key", "POST", {})).body.key;
    expect((await ask(port, "/v1/models", { key })).status).toBe(401);
    expect((await ask(port, "/v1/models", { key: fresh })).status).toBe(200);

    await local(s.local, "/dashboard/api-access", "DELETE");
    expect(s.host.apiAccess.listening).toBe(0);
    await expect(ask(port, "/v1/models", { key: fresh })).rejects.toThrow();
  });

  it("serves only its model's one route, never the host's own", async () => {
    const s = await stack();
    const { key, port } = await s.on();
    const routes: [string, string][] = [["/host/v1/status", "GET"], ["/dashboard/me", "GET"], ["/pair/v1", "POST"], ["/v1/completions", "POST"], ["/v1/embeddings", "POST"], ["/", "GET"]];
    for (const [path, method] of routes) {
      expect((await ask(port, path, { key, method, body: method === "POST" ? { model: CHAT } : undefined })).status).toBe(404);
    }
    const other = await ask(port, "/v1/chat/completions", { key, body: { model: EMBED, messages: [{ role: "user", content: "x" }] } });
    expect(other.status).toBe(404);
    // A paired Lyrica server can't reach its controls.
    const me = lyrica();
    const code = (await local(s.local, "/dashboard/pairing", "POST")).body.code;
    const pinned = await pair(s.tls, me, code);
    const refused = await call({ port: s.tls, path: "/dashboard/api-access", identity: me, pinned });
    expect(refused.status).toBe(403);
    // Lyrica sees only that it is on, and its model.
    const status = await call({ port: s.tls, path: "/host/v1/status", identity: me, pinned });
    expect(status.body.apiAccess).toEqual({ model: CHAT });
  });

  it("says when its model needs Share prompt cache, once another engine takes the model over", async () => {
    const s = await stack();
    await s.on();
    const view = async () => (await local(s.local, "/dashboard/api-access")).body.apiAccess;
    expect((await view()).needsShare).toBe(false);
    s.host.runtime!.models.find((m) => m.id === CHAT)!.engine = "maya";
    expect((await view()).needsShare).toBe(true);
    await local(s.local, "/dashboard/api-access", "PUT", { shareCache: true });
    expect((await view()).needsShare).toBe(false);
  });

  it("drops a request whose client left while it waited for a slot", async () => {
    const s = await stack();
    const { key, port } = await s.on();
    const scheduler = s.host.runtime!.scheduler;
    const run = scheduler.run.bind(scheduler);
    let go!: () => void;
    const held = new Promise<void>((r) => (go = r));
    let runs = 0;
    scheduler.run = (async (...a: Parameters<typeof run>) => (runs++ ? run(...a) : held.then(() => run(...a)))) as typeof scheduler.run;
    const body = (content: string) => ({ model: CHAT, messages: [{ role: "user", content }] });
    const first = ask(port, "/v1/chat/completions", { key, body: body("first") });
    await until(() => runs === 1);
    const left = https.request({ host: "127.0.0.1", port, rejectUnauthorized: false, path: "/v1/chat/completions", method: "POST", headers: { authorization: `Bearer ${key}`, "content-type": "application/json" } });
    left.on("error", () => {});
    left.end(JSON.stringify(body("left")));
    await new Promise((r) => setTimeout(r, 200));
    left.destroy();
    await new Promise((r) => setTimeout(r, 100));
    go();
    expect((await first).status).toBe(200);
    expect((await ask(port, "/v1/chat/completions", { key, body: body("last") })).status).toBe(200);
    expect(s.router.chats.map((c) => (c.messages as { content: string }[]).at(-1)!.content)).toEqual(["first", "last"]);
  });

  it("rebuilds the body, refuses media it would fetch, and keeps Lyrica's cache out of its answers", async () => {
    const s = await stack();
    const { key, port } = await s.on();
    const sent = s.router.chats.length;
    const remote = await ask(port, "/v1/chat/completions", { key, body: { model: CHAT, messages: [{ role: "user", content: [{ type: "image_url", image_url: { url: "http://10.0.0.1/secret" } }] }] } });
    expect(remote.status).toBe(400);
    expect((await ask(port, "/v1/chat/completions", { key, body: { model: CHAT, n: 2, messages: [{ role: "user", content: "x" }] } })).status).toBe(400);
    expect(s.router.chats.length).toBe(sent);

    const plain = await ask(port, "/v1/chat/completions", {
      key,
      headers: { "x-lyrica-priority": "background", "x-lyrica-job": "abc", cookie: "lyrica_host=x" },
      body: { model: CHAT, id_slot: 0, lora: [{ id: 0, scale: 1 }], cache_prompt: true, chat_template_kwargs: { x: 1 }, messages: [{ role: "user", content: [{ type: "text", text: "hi" }, { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } }] }] },
    });
    expect(plain.status).toBe(200);
    const got = s.router.chats.at(-1)!;
    expect(got.cache_prompt).toBe(false);
    for (const k of ["id_slot", "lora", "chat_template_kwargs"]) expect(got).not.toHaveProperty(k);
    expect(plain.body).not.toHaveProperty("timings");
    expect(plain.body.usage).toEqual({ prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 });

    // Streamed, the timings come on a chunk: each is rewritten.
    const streamed = await ask(port, "/v1/chat/completions", { key, body: { model: CHAT, stream: true, messages: [{ role: "user", content: "hi" }] } });
    expect(streamed.status).toBe(200);
    expect(streamed.body).toContain("[DONE]");
    expect(streamed.body).not.toContain("timings");
    expect(streamed.body).not.toContain("cached_tokens");

    // Shared, the cache fields are the server's own and pass back.
    await local(s.local, "/dashboard/api-access", "PUT", { shareCache: true });
    const shared = await ask(port, "/v1/chat/completions", { key, body: { model: CHAT, messages: [{ role: "user", content: "hi" }] } });
    expect(s.router.chats.at(-1)).not.toHaveProperty("cache_prompt");
    expect(shared.body.timings).toMatchObject({ cache_n: 5 });
    // Its requests count, with no text kept.
    expect((await local(s.local, "/dashboard/api-access")).body.apiAccess).toMatchObject({ requests: 3, tokens: 30 });
  });

  it("keeps its model loaded: never evicted, never unloaded, and an operator's pin is theirs", async () => {
    const s = await stack();
    await s.on();
    const unload = await local(s.local, "/host/v1/models/unload", "POST", { model: CHAT });
    expect(unload.status).toBe(403);
    const status = await local(s.local, "/host/v1/status");
    expect(status.body.gpus[0].models.find((m: { id: string }) => m.id === CHAT)).toMatchObject({ pinned: true });
    expect((await local(s.local, "/host/v1/models")).body.models.find((m: { id: string }) => m.id === CHAT)).toMatchObject({ pinned: false, apiAccess: true });
    await local(s.local, "/dashboard/api-access", "DELETE");
    // Off, it is an ordinary model again: the operator never pinned it.
    expect((await local(s.local, "/host/v1/models/unload", "POST", { model: CHAT })).status).toBe(200);
  });
});

describe("the body it sends on", () => {
  const model = (server: TextModel["server"] | "maya", kind: TextModel["kind"] = "chat") =>
    (server === "maya" ? { id: "m", server: "llamacpp", engine: "maya", kind, capabilities: {} } : { id: "m", server, kind, capabilities: {} }) as unknown as TextModel;
  const msg = { model: "m", messages: [{ role: "user", content: "x" }] };

  it("salts vLLM's cache and refuses a server that can't keep caches apart", () => {
    expect(rebuild(msg, model("llamacpp"), { shareCache: false, salt: "s1" })).toMatchObject({ cache_prompt: false });
    // vLLM too, until a run against its real server shows cache_salt keeps Lyrica's cache apart.
    expect(() => rebuild(msg, model("vllm"), { shareCache: false, salt: "s1" })).toThrow(/keep its cache apart/);
    expect(rebuild(msg, model("vllm"), { shareCache: true, salt: "s1" })).not.toHaveProperty("cache_salt");
    expect(() => rebuild(msg, model("maya"), { shareCache: false, salt: "s1" })).toThrow(/keep its cache apart/);
    // Embeddings too, until a real server shows cache_prompt or cache_salt reaches /v1/embeddings.
    for (const server of ["llamacpp", "vllm"] as const) expect(() => rebuild({ model: "m", input: "x" }, model(server, "embedding"), { shareCache: false, salt: "s1" })).toThrow(/keep its cache apart/);
    expect(rebuild({ model: "m", input: "x", truncate: true }, model("llamacpp", "embedding"), { shareCache: true, salt: "" })).toEqual({ model: "m", input: "x" });
  });

  it("takes only inline media, and only so much of it", () => {
    const part = (url: string) => ({ model: "m", messages: [{ role: "user", content: [{ type: "image_url", image_url: { url } }] }] });
    for (const url of ["https://example.com/a.png", "file:///etc/passwd", " data:x"]) expect(() => rebuild(part(url), model("vllm"), { shareCache: true, salt: "" })).toThrow(/inline/);
    expect(() => rebuild({ model: "m", messages: [{ role: "user", content: [{ type: "video_url", video_url: "http://x/v.mp4" }] }] }, model("vllm"), { shareCache: true, salt: "" })).toThrow(/inline/);
    const many = { model: "m", messages: [{ role: "user", content: Array.from({ length: 17 }, () => ({ type: "image_url", image_url: { url: "data:," } })) }] };
    expect(() => rebuild(many, model("vllm"), { shareCache: true, salt: "" })).toThrow(/At most 16/);
    expect(() => rebuild({ model: "m", messages: Array(257).fill({ role: "user", content: "x" }) }, model("vllm"), { shareCache: true, salt: "" })).toThrow(/256/);
  });

  it("keeps a character whole when a stream splits it across chunks", () => {
    const line = Buffer.from(`data: ${JSON.stringify({ choices: [{ delta: { content: "héllo 😀" } }], timings: { cache_n: 5 } })}\n\n`);
    const cut = line.indexOf(Buffer.from("😀")) + 2;
    const s = new Scrubber(true, true);
    const out = Buffer.concat([s.feed(line.subarray(0, cut)), s.feed(line.subarray(cut)), s.end()]).toString("utf8");
    expect(out).toContain("héllo 😀");
    expect(out).not.toContain("\ufffd");
    expect(out).not.toContain("timings");
    // A line with nothing to take out passes as it came.
    const plain = Buffer.from('data: {"choices": [{"delta": {"content": "hi"}}]}\n\n');
    expect(new Scrubber(true, true).feed(plain)).toEqual(plain);
  });

  it("counts a stream that ends with llama.cpp's timings alone", () => {
    const chunk = (o: object) => Buffer.from(`data: ${JSON.stringify(o)}\n\n`);
    const timings = { cache_n: 5, prompt_n: 20, predicted_n: 7 };
    const quiet = new Scrubber(true, true);
    // A request can ask for them on every chunk.
    quiet.feed(chunk({ choices: [{ delta: { content: "a" } }], timings: { ...timings, predicted_n: 1 } }));
    quiet.feed(chunk({ choices: [{ delta: {}, finish_reason: "stop" }], timings }));
    expect(quiet.usage).toMatchObject({ prompt_tokens: 25, completion_tokens: 7 });
    const asked = new Scrubber(true, true);
    asked.feed(chunk({ choices: [], usage: { prompt_tokens: 30, completion_tokens: 8 }, timings }));
    expect(asked.usage).toMatchObject({ prompt_tokens: 30, completion_tokens: 8 });
  });

  it("makes a certificate that vouches only for its own names", () => {
    const dir = mkdtempSync(join(tmpdir(), "cert-"));
    const ext = (cert: string) => {
      writeFileSync(join(dir, "c.pem"), cert);
      return execFileSync("openssl", ["x509", "-in", join(dir, "c.pem"), "-noout", "-text"], { encoding: "utf8" });
    };
    const text = ext(makeIdentity("box", ["box.lan"], ["10.0.0.5", "fd00::5"], true).cert);
    expect(text).toMatch(/Basic Constraints: critical\s+CA:TRUE, pathlen:0/);
    expect(text).toMatch(/Name Constraints: critical\s+Permitted:\s+DNS:box\.lan\s+IP:10\.0\.0\.5\/255\.255\.255\.255\s+IP:FD00:0:0:0:0:0:0:5\/FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF:FFFF/);
    // One that isn't a trust anchor (the pairing identity, which has no names) is no CA.
    expect(ext(makeIdentity("box").cert)).not.toMatch(/CA:TRUE|Name Constraints/);
    expect(ext(makeIdentity("box", ["box.lan"]).cert)).not.toMatch(/CA:TRUE|Name Constraints/);
  });

  it("keeps the certificate over a restart, for IPv6 addresses too, and remakes it for a new address", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lyrica-cert-"));
    const print = (...ips: string[]) => {
      const access = new ApiAccess({ dataDir, name: "box", names: ["box.lan", ...ips], lanPort: 7237, state: new StateFile(dataDir), runtime: () => null, log: quietLog });
      open.push({ close: () => access.close() });
      return access.certificate().fingerprint;
    };
    const first = print("10.0.0.5", "fd00::5");
    expect(print("10.0.0.5", "fd00::5")).toBe(first);
    expect(print("10.0.0.5", "fd00::6")).not.toBe(first);
  });

  it("matches a key in constant time by its hash, and nothing else", () => {
    const h = hashKey("lyh-abc");
    expect(keyMatches("Bearer lyh-abc", h)).toBe(true);
    expect(keyMatches("Bearer lyh-abd", h)).toBe(false);
    expect(keyMatches("lyh-abc", h)).toBe(false);
    expect(keyMatches(undefined, h)).toBe(false);
  });
});
