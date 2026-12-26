import { existsSync, mkdirSync, writeFileSync, statSync } from "node:fs";
import { spawn } from "node:child_process";
import { connect, createServer, type AddressInfo } from "node:net";
import { join } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { fakeHost } from "../../core/test/fake-host.ts";
import { fakeOpenAI } from "../../core/test/fake-openai.ts";
import { lineOn } from "../../core/test/helpers.ts";
import type { CleanupItem, EndpointInfo, HostDownload, HostStatus, HubTokenInfo, ModelsPage, LoginResponse, Me, ModelsNotice, OfferingInfo, Presets, MemoryDetail, MemoryFind, MemoryHit, MemoryMarked, MemoryOverview, State, ThreadSettings, ThreadSummary } from "../src/api.ts";
import { BUILD } from "../src/build.ts";
import { MEMORY_CAPS, Workspace } from "@lyrica/core";
import { browser, daemon, enc, localModel, login, runtime } from "./helpers.ts";

describe("lyricad, locked", () => {
  it("answers only the state and unlock endpoints until self.db is unlocked", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    const b = browser(base);
    expect((await b.get<State>("/api/state")).body).toMatchObject({ locked: true, users: [] });
    expect((await b.post("/api/login", { login: "ada", password: "pw" })).status).toBe(503);
    expect((await b.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(503);
    expect((await b.post("/api/unlock", { passphrase: "wrong" })).status).toBe(401);
    expect(d.locked).toBe(true);
    const ok = await b.post<State>("/api/unlock", { passphrase: "passphrase" });
    expect(ok.status).toBe(200);
    expect(ok.body.locked).toBe(false);
    expect((await b.post("/api/login", { login: "ada", password: "pw" })).status).toBe(200);
    expect(statSync(d.socketPath!).mode & 0o777).toBe(0o600);
  });

  it("answers a request a proxy sent on an idle connection while it was busy for several seconds", async () => {
    const rt = await runtime();
    const { d } = await daemon(rt);
    // Both listeners at once, so one busy spell covers both: it has to outlast Node's five-second default to prove anything.
    const proxies = [d.port, d.servePort].map((port) => {
      // Caddy's pooled connection, from another process: one request answered, then idle, then reused while
      // lyricad's one thread is busy (as a long synchronous read holds it), past Node's five-second default.
      const proxy = spawn(process.execPath, ["-e", `
        const s = require("node:net").connect(${port}, "127.0.0.1");
        let got = "", sent = false;
        const ask = () => s.write("GET /api/state HTTP/1.1\\r\\nHost: 127.0.0.1\\r\\n\\r\\n");
        s.on("data", (b) => { got += b; if (!sent) { sent = true; console.log("idle"); setTimeout(ask, 1000); } else if (got.split("HTTP/1.1 200").length > 2) { console.log("answered"); process.exit(0); } });
        s.on("error", (e) => { console.log(e.code); process.exit(0); });
        s.on("close", () => { console.log("closed"); process.exit(0); });
        ask();`]);
      let out = "";
      const idle = new Promise<void>((resolve) => proxy.stdout.on("data", (b) => { out += b; if (out.includes("idle")) resolve(); }));
      const exited = new Promise((resolve) => proxy.on("exit", resolve));
      return { idle, exited, said: () => out.trim().split("\n").at(-1) };
    });
    await Promise.all(proxies.map((p) => p.idle));
    const busy = Date.now();
    while (Date.now() - busy < 7_000) { /* busy */ }
    await Promise.all(proxies.map((p) => p.exited));
    expect(proxies.map((p) => p.said())).toEqual(["answered", "answered"]);
  }, 40_000);

  it("keeps running when a web file can't be read, and answers HEAD without a body", async () => {
    const rt = await runtime();
    const web = join(rt.home, "web");
    mkdirSync(web);
    writeFileSync(join(web, "index.html"), "<!doctype html>");
    // A socket passes the existence check but can't be opened, as a file swapped out by an update can't.
    const sock = createServer();
    await new Promise<void>((resolve) => sock.listen(join(web, "app.js"), resolve));
    const { base } = await daemon(rt, { webDir: web });
    await expect(fetch(`${base}/app.js`).then((r) => r.text())).rejects.toThrow();
    const head = await fetch(`${base}/`, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect((await fetch(`${base}/api/state`)).status).toBe(200);
    sock.close();
  });

  it("starts unlocked, with users' keys, from saved credentials", async () => {
    const rt = await runtime();
    const first = await daemon(rt);
    await browser(first.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(first.base, "ada", "pw");
    expect((await ada.put(`/api/u/${rt.ada.id}/admin/passphrase`, { save: true, passphrase: "wrong" })).status).toBe(401);
    expect((await ada.put(`/api/u/${rt.ada.id}/admin/passphrase`, { save: true, passphrase: "passphrase" })).body).toMatchObject({ savedPassphrase: true });
    expect((await ada.put<Me>(`/api/u/${rt.ada.id}/me/credentials`, { save: true })).body.savedCredentials).toBe(true);
    await first.stop();

    const second = await daemon(rt);
    expect(second.d.locked).toBe(false);
    expect(second.d.keyring.hasUserKey(rt.ada.id)).toBe(true);
    expect(second.d.keyring.hasUserKey(rt.sam.id)).toBe(false);
    // Turning it off deletes the saved credential.
    const again = await login(second.base, "ada", "pw");
    await again.put(`/api/u/${rt.ada.id}/me/credentials`, { save: false });
    expect(existsSync(`${rt.sealed}/user-${rt.ada.id}`)).toBe(false);
    expect(existsSync(`${rt.sealed}/self`)).toBe(true);
  });
  it("refuses a passphrase typed while the saved one is still unlocking it, and builds everything once", async () => {
    const rt = await runtime();
    const first = await daemon(rt);
    await browser(first.base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(first.base, "ada", "pw");
    await ada.put(`/api/u/${rt.ada.id}/admin/passphrase`, { save: true, passphrase: "passphrase" });
    await first.stop();

    const logs: string[] = [];
    let status: number | undefined;
    // The network self-test runs with the listeners already open: the page shows the passphrase form meanwhile.
    const selfTest = vi.spyOn(Workspace.prototype, "selfTest").mockImplementation(async () => {
      if (status !== undefined) return undefined;
      status = 0;
      const port = /listening on 127\.0\.0\.1:(\d+)/.exec(logs.join("\n"))![1];
      status = (await browser(`http://127.0.0.1:${port}`).post("/api/unlock", { passphrase: "passphrase" })).status;
      return undefined;
    });
    try {
      const second = await daemon(rt, { selfTest: true, log: (line) => logs.push(line) });
      expect(status).toBe(409);
      expect(second.d.locked).toBe(false);
      expect(logs.filter((line) => line.startsWith("lyricad is unlocked"))).toHaveLength(1);
    } finally { selfTest.mockRestore(); }
  });
  it.each(["missing", "bad", "empty"])("starts locked with a %s saved passphrase", async (kind) => {
    const rt = await runtime();
    if (kind !== "missing") {
      mkdirSync(rt.sealed, { recursive: true });
      writeFileSync(`${rt.sealed}/self`, "sealed");
      if (kind === "empty") rt.secrets.set("lyrica_self", Buffer.alloc(0));
    }
    const started = await daemon(rt);
    expect(started.d.locked).toBe(true);
    expect(started.d.keyring.hasUserKey(rt.ada.id)).toBe(false);
    if (kind !== "missing") expect(started.logs.join("\n")).toContain("credential self: decrypt failed:");
  });

  it("keeps a user locked when their saved key cannot be unsealed", async () => {
    const rt = await runtime();
    mkdirSync(rt.sealed, { recursive: true });
    writeFileSync(`${rt.sealed}/self`, "sealed");
    writeFileSync(`${rt.sealed}/user-${rt.ada.id}`, "sealed");
    rt.secrets.set("lyrica_self", Buffer.from("passphrase"));
    const started = await daemon(rt);
    expect(started.d.locked).toBe(false);
    expect(started.d.keyring.hasUserKey(rt.ada.id)).toBe(false);
    expect(started.logs.join("\n")).toContain(`credential user-${rt.ada.id}: decrypt failed:`);
  });

});

describe("SearXNG's way out", () => {
  /** SearXNG keeps an idle connection to a search engine open in its pool. */
  async function searching() {
    const site = createServer((c) => c.on("error", () => {}));
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    const free = createServer();
    await new Promise<void>((r) => free.listen(0, "127.0.0.1", r));
    const egressPort = (free.address() as AddressInfo).port;
    await new Promise((r) => free.close(r));
    const rt = await runtime();
    const { d, base, logs, stop } = await daemon(rt, { mullvad: { egressPort, binary: "/nonexistent" } });
    // Locked, the way out refuses every connection.
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const tunnel = connect(egressPort, "127.0.0.1");
    const ended = new Promise((r) => tunnel.on("close", r));
    tunnel.on("error", () => {});
    const to = Buffer.from([5, 1, 0, 1, 127, 0, 0, 1, 0, 0]);
    to.writeUInt16BE((site.address() as AddressInfo).port, 8);
    await new Promise((r) => tunnel.once("connect", r));
    tunnel.write(Buffer.from([5, 1, 0]));
    tunnel.write(to);
    await new Promise<void>((r) => { let got = 0; tunnel.on("data", (b: Buffer) => { if ((got += b.length) >= 12) r(); }); });
    onTestFinished(() => void site.close());
    return { d, logs, stop, ended };
  }

  it("ends the open tunnels when its Mullvad switch changes, so the next search leaves by the new way", async () => {
    const { d, ended } = await searching();
    await d.setMullvad({ privateKey: "k", addresses: ["10.0.0.2/32"], dns: [], peer: { publicKey: "p", endpoint: "192.0.2.1:51820", allowedIPs: ["0.0.0.0/0"] } }, true);
    await ended;
  });

  // systemd kills lyricad 30 s after SIGTERM (TimeoutStopSec), before running turns are kept.
  it("ends the open tunnels at a stop instead of waiting for them, and logs how long it took", async () => {
    const { logs, stop, ended } = await searching();
    const started = Date.now();
    await stop();
    expect(Date.now() - started).toBeLessThan(2000);
    await ended;
    expect(logs.at(-1)).toMatch(/^lyricad stopped in \d+\.\d s$/);
  });
});

describe("logging in", () => {
  it("refuses a wrong password and slows down repeated attempts", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt, { rateLimit: { free: 2, baseMs: 60_000, maxMs: 600_000 } });
    const b = browser(base);
    await b.post("/api/unlock", { passphrase: "passphrase" });
    expect((await b.post("/api/login", { login: "ada", password: "nope" })).status).toBe(401);
    expect((await b.post("/api/login", { login: "ada", password: "nope" })).status).toBe(401);
    const slowed = await b.post("/api/login", { login: "ada", password: "pw" });
    expect(slowed.status).toBe(429);
    expect(Number(slowed.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another login name from the same address is slowed too: the address has failed.
    expect((await b.post("/api/login", { login: "sam", password: "pw2" })).status).toBe(429);
  });

  it("counts parallel attempts, so a burst of guesses gets one try", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt, { rateLimit: { free: 1, baseMs: 60_000, maxMs: 600_000 } });
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const statuses = await Promise.all(Array.from({ length: 5 }, () => browser(base).post("/api/login", { login: "ada", password: "nope" })))
      .then((rs) => rs.map((r) => r.status).sort());
    expect(statuses).toEqual([401, 429, 429, 429, 429]);
  });

  it("slows down guessing the current password with a stolen cookie", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt, { rateLimit: { free: 2, baseMs: 60_000, maxMs: 600_000 } });
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const url = `/api/u/${rt.ada.id}/me/password`;
    expect((await ada.post(url, { oldPassword: "guess1", newPassword: "x" })).status).toBe(401);
    expect((await ada.post(url, { oldPassword: "guess2", newPassword: "x" })).status).toBe(401);
    expect((await ada.post(url, { oldPassword: "pw", newPassword: "x" })).status).toBe(429);
  });

  it("sets a Secure, HttpOnly, SameSite=Strict cookie with a 256-bit ID and refuses cross-origin writes", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const b = await login(base, "ada", "pw");
    const flags = b.setCookie!.split(";").map((s) => s.trim());
    expect(flags).toEqual(expect.arrayContaining(["Secure", "HttpOnly", "SameSite=Strict", "Path=/"]));
    expect(Buffer.from(b.cookie!.split("=")[1]!, "base64url")).toHaveLength(32);

    const evil = browser(base, "https://evil.example");
    evil.cookie = b.cookie;
    expect((await evil.post(`/api/u/${rt.ada.id}/threads`, { pool: "general" })).status).toBe(403);
    expect((await evil.post("/api/login", { login: "ada", password: "pw" })).status).toBe(403);
    const none = await fetch(`${base}/api/u/${rt.ada.id}/threads`, { method: "POST", headers: { cookie: b.cookie!, "content-type": "application/json" }, body: "{\"pool\":\"general\"}" });
    expect(none.status).toBe(403);
    expect(none.headers.get("access-control-allow-origin")).toBeNull();
    expect(none.headers.get("content-security-policy")).toContain("default-src 'self'");
    expect(none.headers.get("x-frame-options")).toBe("DENY");
  });

  it("keeps several users in one browser, and one user can't reach another's threads, settings or memory", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const thread = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "private", title: "t" })).body;
    const sam = await login(base, "sam", "pw2");
    const paths = [
      `/api/u/${rt.ada.id}/threads`, `/api/u/${rt.ada.id}/me`, `/api/u/${rt.ada.id}/endpoints`,
      `/api/u/${rt.ada.id}/threads/private/${enc(thread.id)}/settings`, `/api/u/${rt.ada.id}/threads/private/${enc(thread.id)}/messages`,
      `/api/u/${rt.ada.id}/memory/search?q=x`, `/api/u/${rt.ada.id}/admin/users`,
    ];
    for (const p of paths) expect((await sam.get(p)).status, p).toBe(401);
    expect((await sam.get(`/api/u/${rt.sam.id}/threads/private/${enc(thread.id)}/settings`)).status).toBe(404);
    expect((await sam.get(`/api/u/${rt.sam.id}/admin/users`)).status).toBe(403);

    // Linked (both passwords), the two can share a browser: both are available, without a new password to switch.
    expect((await ada.post(`/api/u/${rt.ada.id}/links`, { password: "pw", login: "sam", otherPassword: "pw2" })).status).toBe(200);
    expect((await ada.post<LoginResponse>("/api/login", { login: "sam", password: "pw2" })).status).toBe(200);
    const state = (await ada.get<State>("/api/state")).body;
    expect(state.users.map((u) => u.login).sort()).toEqual(["ada", "sam"]);
    expect((await ada.get(`/api/u/${rt.sam.id}/me`)).status).toBe(200);
    await ada.post("/api/logout", { userId: rt.sam.id });
    expect((await ada.get(`/api/u/${rt.sam.id}/me`)).status).toBe(401);
    expect((await ada.get(`/api/u/${rt.ada.id}/me`)).status).toBe(200);
  });

  it("Lock drops the key, and the user's requests fail until they log in again", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const other = await login(base, "ada", "pw");
    const t = (await other.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "t" })).body;
    const stream = other.events(`/api/u/${rt.ada.id}/threads/general/${enc(t.id)}/events`);
    await stream.ready;
    expect((await ada.post(`/api/u/${rt.ada.id}/lock`)).status).toBe(200);
    await stream.done; // Lock ends live streams in every browser
    expect(d.keyring.hasUserKey(rt.ada.id)).toBe(false);
    expect((await ada.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(401);
    expect((await other.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(401);
    await ada.post("/api/login", { login: "ada", password: "pw" });
    expect((await ada.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(200);
  });

  it("a login while a lock is finishing waits for it, and then has the key and the home", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const order: string[] = [];
    const { workspace } = d.services!;
    const mount = workspace.mountHome.bind(workspace), unmount = workspace.unmountHome.bind(workspace);
    vi.spyOn(workspace, "mountHome").mockImplementation(async (id) => { order.push("mount"); return mount(id); });
    vi.spyOn(workspace, "unmountHome").mockImplementation(async (id) => { order.push("unmount"); return unmount(id); });
    await d.keyAvailable(rt.ada.id);
    const close = d.services!.host.close.bind(d.services!.host);
    let entered!: () => void, release!: () => void;
    const closing = new Promise<void>((r) => (entered = r)), gate = new Promise<void>((r) => (release = r));
    vi.spyOn(d.services!.host, "close").mockImplementationOnce(async (id) => { entered(); await gate; return close(id); });
    const lock = ada.post(`/api/u/${rt.ada.id}/lock`);
    await closing;
    const again = ada.post("/api/login", { login: "ada", password: "pw" });
    await new Promise((r) => setTimeout(r, 200));
    release();
    expect((await lock).status).toBe(200);
    expect((await again).status).toBe(200);
    expect(order.slice(-2)).toEqual(["unmount", "mount"]);
    expect((await ada.get(`/api/u/${rt.ada.id}/threads`)).status).toBe(200);
  });
});

describe("settings", () => {
  it("leaves a model switched off in its endpoint's list out of the pickers' list", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const cloud = await fakeOpenAI({ models: [{ id: "gpt-a" }, { id: "gpt-b" }] });
    const ep = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "cloudy", kind: "cloud", baseUrl: cloud.baseUrl })).body;
    const off = ep.models.find((m) => m.modelId === "gpt-b")!;
    expect((await ada.patch(`/api/u/${rt.ada.id}/endpoints/${ep.id}/models`, { disabled: true, offeringIds: [off.id] })).status).toBe(200);
    const t = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "g" })).body;
    const s = (await ada.get<ThreadSettings>(`/api/u/${rt.ada.id}/threads/general/${enc(t.id)}/settings`)).body;
    expect(s.allowed.find((e) => e.id === ep.id)!.models.map((m) => m.modelId)).toEqual(["gpt-a"]);
  });

  it("refuses a cloud model for a private thread when it is saved, with the reason", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const cloud = await fakeOpenAI({ models: [{ id: "deepseek" }] });
    const local = await fakeOpenAI();
    const deepseek = { offeringId: (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "openrouter", kind: "cloud", baseUrl: cloud.baseUrl })).body.models[0]!.id };
    const m1 = await localModel(ada, rt.ada.id, local.baseUrl, "m1");
    const t = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "private", title: "p" })).body;
    const url = `/api/u/${rt.ada.id}/threads/private/${enc(t.id)}/settings`;
    const refused = await ada.patch<{ error: string }>(url, { models: { chat: deepseek } });
    expect(refused.status).toBe(400);
    expect(refused.body.error).toMatch(/cloud model/);
    expect((await ada.patch(url, { localOnly: false })).status).toBe(400);
    // Nothing was written; the allowed list offers only local models.
    const s = (await ada.get<ThreadSettings>(url)).body;
    expect(s.models.chat).toMatchObject({ model: m1, label: "gpu/m1", source: "column", kind: "local" });
    expect(s.allowed.map((e) => e.name)).toEqual(["gpu"]);
    // A folder outside the allowed paths is refused too.
    expect((await ada.patch(url, { grants: [{ path: "/etc", writable: false }] })).status).toBe(400);
    // A general thread switched to local-only refuses the cloud model as well.
    const g = (await ada.post<ThreadSummary>(`/api/u/${rt.ada.id}/threads`, { pool: "general", title: "g" })).body;
    const gurl = `/api/u/${rt.ada.id}/threads/general/${enc(g.id)}/settings`;
    expect((await ada.patch(gurl, { models: { chat: deepseek } })).status).toBe(200);
    expect((await ada.patch(gurl, { localOnly: true })).status).toBe(400);
    expect((await ada.patch(gurl, { localOnly: true, models: { chat: null } })).status).toBe(200);
  });

  it("changes another setting while one of the thread's own models is switched off, and refuses choosing that model again", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const local = await fakeOpenAI({ models: [{ id: "m1" }, { id: "m2" }] });
    const u = `/api/u/${rt.ada.id}`;
    const ep = (await ada.post<EndpointInfo>(`${u}/endpoints`, { name: "gpu", kind: "local", baseUrl: local.baseUrl })).body;
    const picked = ep.models[0]!.id;
    const t = (await ada.post<ThreadSummary>(`${u}/threads`, { pool: "general", title: "g" })).body;
    const url = `${u}/threads/general/${enc(t.id)}/settings`;
    expect((await ada.patch(url, { models: { chat: { offeringId: picked } } })).status).toBe(200);
    expect((await ada.patch(`${u}/endpoints/${ep.id}/models`, { disabled: true, offeringIds: [picked] })).status).toBe(200);
    expect((await ada.patch(url, { mode: "ask" })).body).toMatchObject({ mode: "ask" });
    expect((await ada.patch(url, { localOnly: true })).status).toBe(200);
    expect((await ada.patch(url, { models: { chat: { offeringId: picked } } })).status).toBe(400);
  });
});

describe("endpoints and offerings", () => {
  it("keeps IDs through an edit, never returns a key, lets only administrators change shared ones, and tells a user what was rewritten", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const sam = await login(base, "sam", "pw2");
    const local = await fakeOpenAI({ models: [{ id: "qwen3.8-27b" }, { id: "qwen3.8-flash" }] });
    const lan = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints`, { name: "lan", kind: "local", baseUrl: local.baseUrl, apiKey: "sk-secret", shared: true })).body;
    expect(lan).toMatchObject({ name: "lan", hasApiKey: true, shared: true, unencrypted: false, stale: false });
    expect(JSON.stringify(lan)).not.toContain("sk-secret");
    const [qwen, flash] = lan.models;
    const edited = (await ada.patch<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { name: "blackwell", apiKey: null })).body;
    expect(edited).toMatchObject({ id: lan.id, name: "blackwell", hasApiKey: false });
    // A bare address gets http:// and /v1; one that isn't a URL is a plain reason, not an internal error.
    expect((await ada.patch<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { baseUrl: "10.0.0.5:1234" })).body.baseUrl).toBe("http://10.0.0.5:1234/v1");
    expect((await ada.patch(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { baseUrl: "10.0.0.5:99999" })).body).toEqual({ error: "the base URL isn't a valid URL" });
    expect((await ada.patch(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { baseUrl: local.baseUrl })).status).toBe(200);
    expect(edited.models.map((m) => [m.id, m.label])).toEqual([[qwen!.id, "shared.blackwell/qwen3.8-27b"], [flash!.id, "shared.blackwell/qwen3.8-flash"]]);

    const samU = `/api/u/${rt.sam.id}`;
    expect((await sam.put(`${samU}/columns/private/chat`, { model: { offeringId: qwen!.id } })).status).toBe(200);
    expect((await sam.patch(`${samU}/endpoints/${lan.id}`, { name: "mine" })).status).toBe(403);
    expect((await sam.del(`${samU}/offerings/${qwen!.id}`)).status).toBe(403);
    expect((await sam.patch(`${samU}/offerings/${qwen!.id}`, { tools: true })).status).toBe(403);
    expect((await ada.patch<OfferingInfo>(`/api/u/${rt.ada.id}/offerings/${qwen!.id}`, { tools: true, contextWindow: 32768 })).body).toMatchObject({ tools: true, contextWindow: 32768 });
    expect((await ada.post(`/api/u/${rt.ada.id}/offerings/${qwen!.id}/replace`, { with: flash!.id })).status).toBe(200);
    expect((await sam.get<Presets>(`${samU}/presets`)).body.columns.private.entries.chat).toEqual([{ offeringId: flash!.id }]);
    expect((await sam.get<ModelsNotice>(`${samU}/models/notice`)).body.lines).toEqual([
      "shared.blackwell/qwen3.8-27b was replaced by shared.blackwell/qwen3.8-flash in the private column's chat.",
    ]);
    await sam.del(`${samU}/models/notice`);
    expect((await sam.get<ModelsNotice>(`${samU}/models/notice`)).body.lines).toEqual([]);
    expect((await sam.get<CleanupItem[]>(`${samU}/models/cleanup`)).body).toEqual([]);

    // A user name and password never go in the URL; a key in its path or query shows to the administrator only hidden or as stored, and to others not at all.
    expect((await ada.patch(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { baseUrl: "https://ada:FAKE-pass@10.0.0.5/v1" })).body).toEqual({ error: "the base URL can't carry a user name or password: put the key in API key" });
    const keyed = (await ada.patch<EndpointInfo>(`/api/u/${rt.ada.id}/endpoints/${lan.id}`, { baseUrl: "https://10.0.0.5:8443/k/FAKE-path-key/v1?token=FAKE-query-key" })).body;
    expect(keyed.baseUrl).toBe("https://10.0.0.5:8443/k/FAKE-path-key/v1?token=•••");
    const seen = (await sam.get<EndpointInfo[]>(`${samU}/endpoints`)).body.find((e) => e.id === lan.id)!;
    expect(seen.baseUrl).toBe("https://10.0.0.5:8443");
    expect(JSON.stringify((await sam.get(`${samU}/endpoints`)).body)).not.toMatch(/FAKE/);
  });
});

describe("model hosts", () => {
  it("keeps the deleted copy out of the endpoint's model list after a confirmed deletion", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const u = `/api/u/${rt.ada.id}`;
    const path = "lyrica/atlas.gguf";
    const host = await fakeHost({ name: "studio", models: [{ id: path, downloaded: true, folder: "ssd" }, { id: "missing.gguf" }] });
    const ep = (await ada.post<EndpointInfo>(`${u}/hosts`, { name: "studio", addresses: [host.address], code: host.newCode(), shared: true })).body;
    host.models.pop();
    const copy = `${u}/offerings/${ep.models.find((m) => m.modelId === path)!.id}`;
    expect((await ada.put(`${copy}/display-name`, { displayName: "Atlas at home" })).status).toBe(200);
    expect(host.models[0]).toMatchObject({ id: path, displayName: "Atlas at home" });
    const { body: listed } = await ada.post<{ preview: string }>(`${copy}/delete-copy`, {});
    expect(listed).toEqual({ usedIn: [], folder: "ssd", preview: "ssd/" + path, files: [{ path, size: 1, downloaded: true }] });
    expect((await ada.post(`${copy}/delete-copy`, { confirm: true, preview: "stale" })).status).toBe(403);
    expect((await ada.post(`${copy}/delete-copy`, { confirm: true, preview: listed.preview })).body).toMatchObject({ deleted: [path] });
    expect((await ada.post(`${u}/endpoints/${ep.id}/discover`, {})).status).toBe(200);
    const page = (await ada.get<ModelsPage>(`${u}/models/page`)).body;
    expect(page.endpoints.find((e) => e.id === ep.id)?.models).toMatchObject([{ modelId: "missing.gguf", status: "missing" }]);
  });

  it("pairs a shared host, shows its status to everyone, and lets only administrators manage it", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const sam = await login(base, "sam", "pw2");
    const host = await fakeHost({ name: "lyrica-blackwell" });
    const bad = await ada.post<{ error: string }>(`/api/u/${rt.ada.id}/hosts`, { name: "blackwell", addresses: [host.address], code: "0000-0000-0000-0000", shared: true });
    expect(bad).toMatchObject({ status: 400, body: { error: expect.stringMatching(/no pairing code/) } });
    const ep = (await ada.post<EndpointInfo>(`/api/u/${rt.ada.id}/hosts`, { name: "blackwell", addresses: [host.address], code: host.newCode(), shared: true })).body;
    expect(ep).toMatchObject({ api: "host", kind: "local", shared: true, fingerprint: host.fingerprint, addresses: [host.address] });
    expect(ep.models.map((m) => m.modelId)).toEqual(["lyrica/huggingface/Qwen/Qwen3.8-27B-GGUF/Qwen3.8-27B-Q4_K_M.gguf"]);

    const samU = `/api/u/${rt.sam.id}`;
    expect((await sam.get<HostStatus>(`${samU}/hosts/${ep.id}/status`)).body).toMatchObject({ name: "lyrica-blackwell", state: "running" });
    expect((await sam.post(`${samU}/hosts/${ep.id}/pause`)).status).toBe(403);
    expect((await sam.put(`${samU}/hosts/${ep.id}/addresses`, { addresses: ["127.0.0.1:1"] })).status).toBe(403);
    expect((await ada.post<HostStatus>(`/api/u/${rt.ada.id}/hosts/${ep.id}/pause`)).body.state).toBe("paused");

    // A host that's off: a plain reason, not an internal error.
    await host.stop();
    expect(await ada.get(`/api/u/${rt.ada.id}/hosts/${ep.id}/status`)).toMatchObject({ status: 502, body: { error: "blackwell can't be reached." } });
    // Another key at the same address: refused in plain words.
    await host.replaceKey();
    const changed = await ada.get<{ error: string }>(`/api/u/${rt.ada.id}/hosts/${ep.id}/status`);
    expect(changed).toMatchObject({ status: 502, body: { error: "This host's identity changed. Pair it again." } });
  });
});

describe("hub tokens", () => {
  it("never shows a token in an API response, a log or a call record, and sends it to the host with the request", async () => {
    const rt = await runtime();
    const { base, logs } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const u = `/api/u/${rt.ada.id}`;
    const host = await fakeHost({ name: "lyrica-blackwell" });
    const ep = (await ada.post<EndpointInfo>(`${u}/hosts`, { name: "blackwell", addresses: [host.address], code: host.newCode(), shared: true })).body;
    const token = "hf_TOPSECRETvalue4321";
    const saved = await ada.put<HubTokenInfo[]>(`${u}/hub-tokens/huggingface`, { token });
    expect(saved.body).toEqual([{ hub: "huggingface", shared: false, last4: "4321" }]);
    const files = await ada.get(`${u}/hosts/${ep.id}/hub/files?source=huggingface&repo=Qwen/Qwen3-8B-GGUF`);
    expect(files.status).toBe(200);
    await ada.post(`${u}/hosts/${ep.id}/downloads`, { source: "huggingface", repo: "Qwen/Qwen3-8B-GGUF", files: ["m-Q4_K_M.gguf"] });
    expect(host.tokens).toEqual([token, token]);
    const everything = [
      saved, files, await ada.get(`${u}/hub-tokens`), await ada.get(`${u}/models/calls`), await ada.get(`${u}/models/page`), await ada.get(`${u}/hosts/${ep.id}/downloads`),
    ].map((r) => JSON.stringify(r.body)).join("\n");
    expect(everything).not.toContain("TOPSECRET");
    expect(logs.join("\n")).not.toContain("TOPSECRET");
    const page = (await ada.get<ModelsPage>(`${u}/models/page`)).body;
    expect(page.endpoints.find((e) => e.id === ep.id)).toMatchObject({ api: "host", state: "up" });
    expect(page.hosts).toEqual([{ endpointId: ep.id, status: expect.objectContaining({ state: "running" }) }]);
  });
});

describe("model uploads", () => {
  it("passes each piece on to the host as it came, and only for someone who manages the host", async () => {
    const rt = await runtime();
    const { base, logs } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const sam = await login(base, "sam", "pw2");
    const u = `/api/u/${rt.ada.id}`;
    const host = await fakeHost({ name: "lyrica-blackwell" });
    const ep = (await ada.post<EndpointInfo>(`${u}/hosts`, { name: "blackwell", addresses: [host.address], code: host.newCode(), shared: true })).body;
    // A shared host's uploads need an administrator.
    expect((await sam.post(`/api/u/${rt.sam.id}/hosts/${ep.id}/uploads`, { name: "mine.gguf", size: 10 })).status).toBe(403);

    const started = await ada.post<HostDownload>(`${u}/hosts/${ep.id}/uploads`, { name: "mine.gguf", size: 10 });
    expect(started.body).toMatchObject({ source: "upload", state: "uploading", received: 0 });
    const id = started.body.id;
    const send = (offset: number, text: string) => ada.call<HostDownload>("PUT", `${u}/hosts/${ep.id}/uploads/${id}?offset=${offset}`, Buffer.from(text));
    expect((await send(0, "GGUFabc")).body).toMatchObject({ received: 7 });
    // Out of step: the host's refusal comes back as it said it.
    expect(await send(0, "GGUF")).toMatchObject({ status: 409, body: { error: "The upload has 7 bytes; send from there." } });
    expect((await send(7, "def")).body).toMatchObject({ received: 10, state: "done" });
    expect(host.pieces).toEqual([
      { id, offset: 0, text: "GGUFabc", type: "application/octet-stream" },
      { id, offset: 7, text: "def", type: "application/octet-stream" },
    ]);
    expect((await ada.call("PUT", `${u}/hosts/${ep.id}/uploads/${id}?offset=-1`, Buffer.from("x"))).status).toBe(400);
    expect(logs.join("\n")).not.toContain("GGUFabc");
  });
});

describe("copying an image model to another host", () => {
  it("has the target plan and make it, then carries the files only it lacks from the source, piece by piece", async () => {
    const rt = await runtime();
    const { base, logs } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const sam = await login(base, "sam", "pw2");
    const u = `/api/u/${rt.ada.id}`;
    const from = await fakeHost({ name: "lyrica-lunasa" });
    const to = await fakeHost({ name: "lyrica-blackwell" });
    const a = (await ada.post<EndpointInfo>(`${u}/hosts`, { name: "lunasa", addresses: [from.address], code: from.newCode(), shared: true })).body;
    const b = (await ada.post<EndpointInfo>(`${u}/hosts`, { name: "blackwell", addresses: [to.address], code: to.newCode(), shared: true })).body;
    const id = "00000000-0000-4000-8000-000000000001";
    const bundle = { recipe: { id, name: "Flux styled" }, workflow: null, files: [{ file: "lyrica/huggingface/o/r/vae.safetensors", origin: { source: "huggingface", repo: "o/r", path: "vae.safetensors" } }, { file: "mine/style.safetensors", size: 10, origin: null }] };
    from.exports.set(id, bundle);
    from.contents.set("mine/style.safetensors", "0123456789");
    await ada.put(`${u}/hub-tokens/huggingface`, { token: "hf_secret_token" });
    // Both hosts are shared: copying needs an administrator.
    expect((await sam.post(`/api/u/${rt.sam.id}/hosts/${a.id}/recipes/${id}`, { do: "copy-to", host: b.id })).status).toBe(403);
    expect((await ada.post(`${u}/hosts/${a.id}/recipes/${id}`, { do: "copy-to", host: a.id })).status).toBe(400);

    // Planning only asks the target, which gets the bundle as the source gave it, with the hub token for its downloads.
    to.answerImport({ placed: [{ file: "mine/style.safetensors", how: "copy" }], copies: [] });
    await ada.post(`${u}/hosts/${a.id}/recipes/${id}`, { do: "copy-to", host: b.id, check: true });
    expect(to.imports[0]).toEqual({ body: { ...bundle, check: true }, token: "hf_secret_token" });
    expect(to.pieces).toEqual([]);

    to.answerImport({ recipe: { id: "copy" }, copies: [{ file: "mine/style.safetensors", name: "style.safetensors", size: 10, to: "lyrica/upload/style.safetensors" }] });
    // A file the target won't start to take shows in its downloads as failed, and can be cleared.
    const list = async () => (await ada.get<{ downloads: HostDownload[] }>(`${u}/hosts/${b.id}/downloads`)).body.downloads;
    const copy = async () => expect((await ada.post(`${u}/hosts/${a.id}/recipes/${id}`, { do: "copy-to", host: b.id })).status).toBe(200);
    to.refuseUploads("Not enough free space.");
    await copy();
    await vi.waitFor(async () => expect(await list()).toEqual([expect.objectContaining({ path: "lyrica/upload/style.safetensors", state: "failed", error: "Not enough free space.", copyFrom: "lunasa" })]));
    expect((await ada.call("DELETE", `${u}/hosts/${b.id}/downloads/${(await list())[0]!.id}`)).status).toBe(200);
    expect(await list()).toEqual([]);
    // Copied again while still refused, then with room: the refusal is replaced by the copy itself.
    await copy();
    await vi.waitFor(async () => expect(await list()).toHaveLength(1));
    to.refuseUploads();
    await copy();
    expect(to.imports[1]!.body).toEqual(bundle);
    for (let i = 0; i < 50 && !to.downloads.some((d) => d.state === "done"); i++) await new Promise((r) => setTimeout(r, 20));
    expect(to.pieces.map((p) => [p.offset, p.text])).toEqual([[0, "0123456789"]]);
    // Downloads says where it came from.
    const listed = (await ada.get<{ downloads: HostDownload[] }>(`${u}/hosts/${b.id}/downloads`)).body.downloads;
    expect(listed).toEqual([expect.objectContaining({ path: "lyrica/upload/style.safetensors", state: "done", copyFrom: "lunasa" })]);
    expect(logs.join("\n")).not.toContain("0123456789");
  });
});

describe("the memory browser", () => {
  it("adds, edits and restores a user's page and lines, keeping mention tokens", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const m = `/api/u/${rt.ada.id}/memory`;
    const added = await ada.post<MemoryDetail>(`${m}/general/pages`, { title: "The garden", summary: "What {user} grows", text: "- {user} grows tomatoes\n- The shed leaks" });
    expect(added.status).toBe(200);
    const page = added.body.item;
    expect(page).toMatchObject({ id: "p:the-garden", origin: "user", user: true, summary: `What [[u:${rt.ada.id}]] grows`, text: `- [[u:${rt.ada.id}]] grows tomatoes\n- The shed leaks` });
    const [line, shed] = page.lines!;
    expect(line).toMatchObject({ text: `[[u:${rt.ada.id}]] grows tomatoes`, origin: "user", user: true, sources: [] });
    expect(added.body.users[rt.ada.id]!.displayName).toBe("Ada");
    // A taken slug and a line past its size are refused in the store's words; nothing is half made.
    expect((await ada.post(`${m}/general/pages`, { slug: "the-garden", title: "Again", summary: "", text: "" })).status).toBe(409);
    const long = await ada.post<{ error: string }>(`${m}/general/pages`, { title: "Long", summary: "", text: "x".repeat(501) });
    expect([long.status, long.body.error]).toEqual([409, expect.stringContaining("at most 500 characters")]);
    expect((await ada.get(`${m}/general/${enc("p:long")}`)).status).toBe(404);

    const hits = (await ada.get<MemoryHit[]>(`${m}/search?q=tomatoes`)).body;
    expect(hits.map((h) => [h.pool, h.id, h.kind, h.page, h.title])).toEqual([["general", line!.id, "line", "p:the-garden", "The garden"]]);
    expect(hits[0]!.snippet).toContain("Ada");
    // Show general off hides the pool from search too, unless ?all=1.
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showGeneral: false });
    expect((await ada.get<MemoryHit[]>(`${m}/search?q=tomatoes`)).body).toEqual([]);
    expect((await ada.get<MemoryHit[]>(`${m}/search?q=tomatoes&all=1`)).body).toHaveLength(1);

    const url = `${m}/general/${enc(line!.id)}`;
    await ada.patch(url, { text: `[[u:${rt.ada.id}]] grows tomatoes and basil` });
    const edited = (await ada.get<MemoryDetail>(url)).body;
    expect(edited.item).toMatchObject({ kind: "line", page: "p:the-garden" });
    // Details keep the current and newest earlier version for the History preview.
    expect(edited.revisions.map((r) => r.body.text)).toEqual([
      `[[u:${rt.ada.id}]] grows tomatoes and basil`,
      `[[u:${rt.ada.id}]] grows tomatoes`,
    ]);
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showGeneral: true });
    const history = (await ada.get<{ entries: { id: number }[] }>(`${url}/history`)).body;
    await ada.post(`${url}/restore`, { revision: history.entries[1]!.id });
    expect((await ada.get<MemoryDetail>(url)).body.item.text).toBe(`[[u:${rt.ada.id}]] grows tomatoes`);
    // The page's text edited: an unchanged row keeps its line, a new row is a new line, a missing one is deleted.
    const pageUrl = `${m}/general/${enc(page.id)}`;
    const after = (await ada.patch<MemoryDetail>(pageUrl, { summary: "The garden and the shed", text: `- [[u:${rt.ada.id}]] grows tomatoes\n- The shed is dry again` })).body.item;
    expect(after.lines!.map((l) => [l.id === line!.id, l.text])).toEqual([[true, `[[u:${rt.ada.id}]] grows tomatoes`], [false, "The shed is dry again"]]);
    expect((await ada.get(`${m}/general/${enc(shed!.id)}`)).status).toBe(404);
    expect((await ada.del(url)).status).toBe(200);
    expect((await ada.get(url)).status).toBe(404);
    expect((await ada.del(pageUrl)).status).toBe(200);
    expect((await ada.get(pageUrl)).status).toBe(404);
  });
  it("shows a line's sources as links, lists the pages, and keeps private words out of a general detail", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const m = `/api/u/${rt.ada.id}/memory`;
    // A line the agent saved from a conversation, and a private line that cites it.
    const g = d.services!.memory.openThreadView(rt.ada.id, "general");
    const t = g.own.createThread({ interface: "web", title: "Garden talk" });
    const said = g.own.appendEntry(t.id, { piId: "u1", role: "user", data: { type: "message", message: { role: "user", content: "I grow tomatoes in the north bed." } }, text: "I grow tomatoes in the north bed." });
    const line = lineOn(g.own, "The garden", "{user} grows tomatoes in the north bed", { thread: t.id, entry: said });
    g.close();
    const p = d.services!.memory.openThreadView(rt.ada.id, "private");
    const secret = lineOn(p.own, "Cover stories", `The tomatoes are a cover story [general/${line}]`);
    p.close();
    await ada.post<MemoryDetail>(`${m}/general/pages`, { title: "The shed", summary: "It leaks.", text: "- The shed leaks" });

    // The general page's detail: each line with its source, linked by the thread's title; the private citer never by its words.
    const detail = (await ada.get<MemoryDetail>(`${m}/general/${enc("p:the-garden")}`)).body;
    expect(detail.item.lines).toMatchObject([{ id: line, sources: [said], origin: "lyrica", user: false }]);
    expect(detail.links[said]).toMatchObject({ kind: "entry", pool: "general" });
    expect(JSON.stringify(detail)).not.toContain("cover story");
    const lineDetail = (await ada.get<MemoryDetail>(`${m}/general/${enc(line)}`)).body;
    expect(lineDetail.cameFrom).toEqual([said]);
    expect(lineDetail.usedIn).toEqual([{ id: `private/${secret}` }]);
    expect(JSON.stringify(lineDetail)).not.toContain("cover story");

    // The private line's detail links the general line while General is shown, and drops it when hidden.
    const priv = `${m}/private/${enc(secret)}`;
    expect((await ada.get<MemoryDetail>(priv)).body.links[`general/${line}`]).toMatchObject({ kind: "line", pool: "general", snippet: `[[u:${rt.ada.id}]] grows tomatoes in the north bed` });
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showGeneral: false });
    const hiddenGeneral = (await ada.get<MemoryDetail>(priv)).body;
    expect(hiddenGeneral.cameFrom).toEqual([`general/${line}`]);
    expect(hiddenGeneral.links).toEqual({});
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showGeneral: true });

    // The Pages layer, newest change first and paged; the overview.
    const pages = (await ada.get<MemoryHit[]>(`${m}/search?kinds=page&pool=general&limit=1`)).body;
    expect(pages.map((h) => [h.id, h.title, h.snippet])).toEqual([["p:the-shed", "The shed", "It leaks."]]);
    const older = (await ada.get<MemoryHit[]>(`${m}/search?kinds=page&pool=general&limit=1&before=${enc(pages[0]!.updatedAt!)}`)).body;
    expect(older.map((h) => h.id)).toEqual(["p:the-garden"]);
    expect((await ada.get<MemoryHit[]>(`${m}/search?kinds=page&origin=user`)).body.map((h) => h.id)).toEqual(["p:the-shed"]);
    // No Embeddings model: each shown pool says so, with what an embedder would have to do.
    expect((await ada.get<MemoryOverview>(m)).body).toEqual({ pages: 3, lines: 3, caps: { ...MEMORY_CAPS }, embedded: [
      { pool: "general", done: 0, total: 3 }, { pool: "private", done: 0, total: 1 },
    ] });
  });
  it("keeps the Memory page to one scope: counts, pages, a line added at the end, search and the markers' lines", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const m = `/api/u/${rt.ada.id}/memory`;
    const g = d.services!.memory.openThreadView(rt.ada.id, "general");
    const project = g.own.createThread({ interface: "web", title: "Homelab move", project: true });
    const talk = g.own.createThread({ interface: "web", title: "Backups talk" });
    g.own.appendEntry(talk.id, { piId: "u1", role: "user", data: { type: "message", message: { role: "user", content: "The quince backup runs at night." } }, text: "The quince backup runs at night." });
    const about = g.own.aboutPage("lyrica");
    g.own.addLine(about, "{user} likes quince jam", { author: "lyrica" });
    const main = g.own.mainPage(project.id, "lyrica");
    g.own.addLine(main, "The quince server moves first", { author: "lyrica" });
    g.close();
    const shed = (await ada.post<MemoryDetail>(`${m}/general/pages`, { title: "The shed", summary: "It leaks.", text: "- The shed leaks" })).body.item;

    // Counts, and the page layer, of one scope; the page each prompt of the scope reads whole is marked.
    expect((await ada.get<MemoryOverview>(`${m}?pool=general`)).body).toMatchObject({ pages: 2, lines: 2 });
    expect((await ada.get<MemoryOverview>(`${m}?pool=general&project=${enc(project.id)}`)).body).toMatchObject({ pages: 1, lines: 1 });
    const outside = (await ada.get<MemoryHit[]>(`${m}/search?kinds=page&pool=general&project=`)).body;
    expect(outside.map((h) => [h.id, h.always ?? false])).toEqual([[shed.id, false], [about, true]]);
    const inProject = (await ada.get<MemoryHit[]>(`${m}/search?kinds=page&pool=general&project=${enc(project.id)}`)).body;
    expect(inProject.map((h) => [h.id, h.always])).toEqual([[main, true]]);

    // Add line: the user's, at the end; each line counts its saved versions.
    const added = await ada.post<MemoryDetail>(`${m}/general/${enc(shed.id)}/lines`, { text: "The shed roof is felt" });
    expect(added.body.item.lines!.map((l) => [l.text, l.user, l.revisions])).toEqual([["The shed leaks", true, 1], ["The shed roof is felt", true, 1]]);
    const long = await ada.post<{ error: string }>(`${m}/general/${enc(shed.id)}/lines`, { text: "x".repeat(MEMORY_CAPS.line + 1) });
    expect([long.status, long.body.error]).toEqual([409, expect.stringContaining(`at most ${MEMORY_CAPS.line} characters`)]);
    const [leaks] = added.body.item.lines!;
    await ada.patch(`${m}/general/${enc(leaks!.id)}`, { text: "The shed leaks at the back" });
    expect((await ada.get<MemoryDetail>(`${m}/general/${enc(shed.id)}`)).body.item.lines![0]!.revisions).toBe(2);

    // Search in a scope: its lines and its threads' messages; with no Embeddings model, by words only.
    const found = (await ada.get<MemoryFind>(`${m}/find?q=quince&pool=general`)).body;
    expect(found.wordsOnly).toBe(true);
    expect(found.lines.map((h) => [h.page, h.title])).toEqual([[about, "About Ada"]]);
    expect(found.threads.map((h) => [h.id, h.title])).toEqual([[`e:${talk.id}#1`, "Backups talk"]]);
    const there = (await ada.get<MemoryFind>(`${m}/find?q=quince&pool=general&project=${enc(project.id)}`)).body;
    expect(there.lines.map((h) => h.page)).toEqual([main]);
    expect(there.threads).toEqual([]);
    // Private's query goes to a local model only, and a pool the display hides is refused.
    const embed = vi.spyOn(d.services!.models, "queryVectors");
    expect((await ada.get<MemoryFind>(`${m}/find?q=quince&pool=private`)).body.wordsOnly).toBe(true);
    expect(embed.mock.calls.map(([ctx, , pools]) => [ctx.pool, ctx.localOnly, pools])).toEqual([["private", true, ["private"]]]);
    embed.mockRestore();
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showPrivate: false });
    expect((await ada.get(`${m}/find?q=quince&pool=private`)).status).toBe(404);
    expect((await ada.get(`${m}/private/marked?ids=l:00000000`)).status).toBe(404);
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showPrivate: true });

    // What a marker opens: each memory still there, a line with its page's title, a message with its thread's; a deleted one drops out.
    const ids = [leaks!.id, "l:00000000", `e:${talk.id}#1`, shed.id].join(",");
    expect((await ada.get<MemoryMarked[]>(`${m}/general/marked?ids=${enc(ids)}`)).body).toEqual([
      { id: leaks!.id, kind: "line", page: shed.id, title: "The shed", text: "The shed leaks at the back" },
      { id: `e:${talk.id}#1`, kind: "entry", title: "Backups talk", text: "The quince backup runs at night." },
      { id: shed.id, kind: "page", title: "The shed", text: "It leaks." },
    ]);
  });
  it("orders the pages by when each was added, how much the agent used it or title, across both pools, paged by offset", async () => {
    const rt = await runtime();
    const { base, d } = await daemon(rt);
    await browser(base).post("/api/unlock", { passphrase: "passphrase" });
    const ada = await login(base, "ada", "pw");
    const m = `/api/u/${rt.ada.id}/memory`;
    const add = async (pool: string, title: string) => (await ada.post<MemoryDetail>(`${m}/${pool}/pages`, { title, summary: "", text: `- ${title} is here` })).body.item.id;
    const first = await add("general", "Kettle");
    const second = await add("private", "attic");
    const third = await add("general", "Zinc roof");
    // Changing the first page makes it the last changed, not the newest.
    await ada.patch(`${m}/general/${enc(first)}`, { summary: "The kettle is green." });
    const ids = async (query: string) => (await ada.get<MemoryHit[]>(`${m}/search?kinds=page&${query}`)).body.map((h) => h.id);
    expect(await ids("")).toEqual([first, third, second]);
    expect(await ids("sort=added")).toEqual([third, second, first]);
    expect(await ids("sort=oldest")).toEqual([first, second, third]);
    expect(await ids("sort=oldest&limit=1&offset=1")).toEqual([second]);
    expect((await ada.get<MemoryHit[]>(`${m}/search?kinds=page&sort=oldest&limit=1`)).body[0]!.createdAt).toMatch(/^\d{4}-/);
    // Most used: a private thread's count of a general page adds to it while both pools are shown.
    const o = d.services!.memory.openOwnerView(rt.ada.id);
    o.private.countRecalls([`general/${third}`, second], "recalled");
    o.private.countRecalls([`general/${third}`], "searched");
    o.general.countRecalls([first], "opened");
    o.close();
    // Third twice; first and second once each, the last changed first.
    expect(await ids("sort=used")).toEqual([third, first, second]);
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showPrivate: false });
    expect(await ids("sort=used")).toEqual([first, third]);
    await ada.patch(`/api/u/${rt.ada.id}/me/display`, { showPrivate: true });
    // Title orders pages; on another layer it reads as last changed. Anything else is refused.
    expect((await ada.get<MemoryHit[]>(`${m}/search?kinds=page&sort=title`)).body.map((h) => h.title)).toEqual(["attic", "Kettle", "Zinc roof"]);
    expect((await ada.get(`${m}/search?kinds=journal&sort=title`)).status).toBe(200);
    expect((await ada.get(`${m}/search?kinds=page&sort=size`)).status).toBe(400);
  });
});

describe("the user's own view of their threads", () => {
  it("keeps groups, the sort and unread marks per user, and reports the build", async () => {
    const rt = await runtime();
    const { base } = await daemon(rt);
    expect((await browser(base).get<{ version?: string }>("/api/state")).body.version).toBeUndefined();
    const state = (await browser(base).post<{ version: string; build: string }>("/api/unlock", { passphrase: "passphrase" })).body;
    // From git, not a number in package.json: in a checkout, `git describe` over update/* tags.
    expect(state.version).toBe(BUILD.version);
    expect(state.version.length).toBeGreaterThan(0);
    expect(state.build.length).toBeGreaterThan(0);
    const ada = await login(base, "ada", "pw");
    const u = `/api/u/${rt.ada.id}`;
    const t = (await ada.post<{ id: string }>(`${u}/threads`, { pool: "general" })).body;
    const tp = `${u}/threads/general/${enc(t.id)}`;
    const g = (await ada.post<{ id: string; name: string }>(`${u}/thread-groups`, { name: " Garden " })).body;
    expect(g.name).toBe("Garden");
    expect((await ada.post(`${u}/thread-groups`, { name: "  " })).status).toBe(400);
    expect((await ada.patch(tp, { group: g.id, unread: true })).status).toBe(200);
    let list = (await ada.get<{ id: string; group?: string; unread?: boolean }[]>(`${u}/threads`)).body;
    expect(list.find((x) => x.id === t.id)).toMatchObject({ group: g.id, unread: true });
    // Opening the thread clears the mark; the sort is saved with the display settings.
    expect((await ada.get(`${tp}/messages`)).status).toBe(200);
    list = (await ada.get<{ id: string; unread?: boolean }[]>(`${u}/threads`)).body;
    expect(list.find((x) => x.id === t.id)!.unread).toBeUndefined();
    expect((await ada.patch<{ display: { sort: string } }>(`${u}/me/display`, { sort: "title" })).body.display.sort).toBe("title");
    // A folded group stays folded; groups show under every sort, so My groups is no longer one.
    expect((await ada.patch<{ display: { folded: string[] } }>(`${u}/me/display`, { folded: [g.id] })).body.display.folded).toEqual([g.id]);
    expect((await ada.get<{ display: { folded: string[] } }>(`${u}/me`)).body.display.folded).toEqual([g.id]);
    expect((await ada.patch(`${u}/me/display`, { folded: "all" })).status).toBe(400);
    expect((await ada.patch(`${u}/me/display`, { sort: "groups" })).status).toBe(400);
    expect((await ada.patch(`${u}/me/display`, { sort: "sideways" })).status).toBe(400);
    // Removing the group leaves its threads in none; another user sees none of it.
    await ada.del(`${u}/thread-groups/${g.id}`);
    expect((await ada.get(`${u}/thread-groups`)).body).toEqual([]);
    expect((await ada.get<{ id: string; group?: string }[]>(`${u}/threads`)).body.find((x) => x.id === t.id)!.group).toBeUndefined();
    const sam = await login(base, "sam", "pw2");
    expect((await sam.get(`/api/u/${rt.sam.id}/thread-groups`)).body).toEqual([]);
  });
});
