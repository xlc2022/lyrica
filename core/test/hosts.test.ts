import { describe, expect, it, vi } from "vitest";
import { Forbidden, hostOrigin, PairingFailed, normaliseCode, pairingProofs } from "../src/index.ts";
import { hostFetch, makeIdentity } from "../src/models/host.ts";
import { createServer } from "node:https";
import { letterAt } from "../src/models/koharu.ts";
import { createServer as createTcp, type AddressInfo } from "node:net";
import { deadUrl } from "./fake-openai.ts";
import { fakeHost } from "./fake-host.ts";
import { profile, withModels } from "./helpers.ts";
import { withProgress, type JobProgress } from "../src/models/progress.ts";

async function setup() {
  const m = await withModels();
  const bob = await m.users.createUser("bob", "pw", profile("Bob"), { admin: false });
  await m.users.authenticate("bob", "pw");
  const host = await fakeHost({ name: "lyrica-blackwell" });
  return { ...m, bob, host };
}

describe("pairing", () => {
  it("matches the test vector in host/PAIRING.md", () => {
    expect(normaliseCode("7kq2-m9xd-4rtb-w1hz")).toBe("7KQ2M9XD4RTBW1HZ");
    expect(normaliseCode("7KQ2 M9XD 4RTB WIHZ")).toBe("7KQ2M9XD4RTBW1HZ");
    expect(pairingProofs("7KQ2M9XD4RTBW1HZ", "1".repeat(64), "2".repeat(64), "A".repeat(43))).toEqual({
      client: "acKMiH71_UsFFMT2FChTk49sf1unJSbzakH9g2jZpbY", host: "an8T3niOqqc4RbFGohVv7KASZd_iq2rLT4l6gaCy_l4",
    });
  });

  it("pins both sides, and the host's models become offerings", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    expect(ep).toMatchObject({ api: "host", kind: "local", fingerprint: s.host.fingerprint, addresses: [s.host.address], unencrypted: false });
    // The host pinned this lyricad's key, which lives in self.db.
    const mine = (s.keyring.self().prepare("SELECT cert FROM host_identity").get() as { cert: string }).cert;
    const { fingerprint } = await import("../src/index.ts");
    expect([...s.host.pinned.keys()]).toEqual([fingerprint(mine)]);
    const [o] = await s.models.discover(s.ada, ep.id);
    expect(o).toMatchObject({ modelId: "lyrica/huggingface/Qwen/Qwen3.8-27B-GGUF/Qwen3.8-27B-Q4_K_M.gguf", contextWindow: 32768, parallel: 1, tools: true, reasoning: ["medium"], opensThinking: true, digest: "ab".repeat(32), server: "llama.cpp" });
    expect(o!.alwaysThinks).toBeUndefined();
    expect(await s.models.probe(s.ada.id, ep.id)).toEqual({ state: "up" });
    // The sampling its file recommends shows as the model's own, and nothing is set.
    expect(s.models.offeringSettings(s.ada.id, o!.id)).toMatchObject({ values: {}, defaults: { temperature: 0.7, topP: 0.8, topK: 20 }, contextWindow: { value: 32768, source: "host" } });
  });

  it("takes effort levels with no off (GLM-5.3's template) as three levels that think even when off is asked", async () => {
    const m = await withModels();
    const host = await fakeHost({ name: "lyrica-glm", models: [{ id: "shared/glm-Q3_K_XL.gguf", kind: "chat", reasoning: ["low", "medium", "high"], opensThinking: true, efforts: { low: "low", medium: "high", high: "max" } }] });
    const ep = await m.models.pairHost(m.ada, { name: "glm", addresses: [host.address], code: host.newCode() });
    const [o] = await m.models.discover(m.ada, ep.id);
    expect(o).toMatchObject({ reasoning: ["low", "medium", "high"], alwaysThinks: true, opensThinking: true, levelNames: { low: "low", medium: "high", high: "max" } });
    expect(m.models.thinkingFor({ offering: o!, label: "glm", endpoint: { api: "host" } }, "off")).toEqual({ level: "medium", note: "glm can't turn thinking off, so it thought at medium" });
  });

  it("keeps the LoRAs a host model loads, and a thread's own strengths for that copy, which children inherit and forgetting removes", async () => {
    const m = await withModels();
    const loras = [{ file: "loras/a.gguf", strength: 0.6 }, { file: "loras/b.gguf", strength: 1 }];
    const host = await fakeHost({ name: "lyrica-loras", models: [{ id: "z/qwen4-Q4.gguf", kind: "chat", loras }] });
    const ep = await m.models.pairHost(m.ada, { name: "loras", addresses: [host.address], code: host.newCode() });
    const [o] = await m.models.discover(m.ada, ep.id);
    expect(o!.chatLoras).toEqual(loras);
    expect(m.models.offering(m.ada.id, o!.id)?.offering.chatLoras).toEqual(loras);
    m.models.setThreadLoras(m.ada.id, "web/l", { offering: o!.id, list: [{ file: "loras/a.gguf", strength: 0 }] });
    expect(m.models.callContext(m.ada.id, "general", "web/l").loras).toEqual({ offering: o!.id, list: [{ file: "loras/a.gguf", strength: 0 }] });
    expect(() => m.models.setThreadLoras(m.ada.id, "web/l", { offering: o!.id, list: [{ file: "loras/a.gguf", strength: 3 }] })).toThrow(/strength from 0 to 2/);
    m.models.inheritContext(m.models.callContext(m.ada.id, "general", "web/l"), "web/l.child");
    expect(m.models.callContext(m.ada.id, "general", "web/l.child").loras?.list).toEqual([{ file: "loras/a.gguf", strength: 0 }]);
    m.models.setThreadAblation(m.ada.id, "web/l", false);
    m.models.inheritContext(m.models.callContext(m.ada.id, "general", "web/l"), "web/l.off");
    expect(m.models.callContext(m.ada.id, "general", "web/l.off").ablate).toBe(false);
    m.models.forgetThread(m.ada.id, "general", "web/l");
    expect(m.models.callContext(m.ada.id, "general", "web/l").loras).toBeUndefined();
    m.models.setThreadLoras(m.ada.id, "web/l.child", null);
    expect(m.models.callContext(m.ada.id, "general", "web/l.child").loras).toBeUndefined();
  });

  it("carries a thread's LoRA strengths through Reset IDs and Replace, for the files the new copy loads", async () => {
    const m = await withModels();
    const [a, b, c] = ["a", "b", "c"].map((x) => ({ file: `loras/${x}.gguf`, strength: 1 }));
    const host = await fakeHost({ name: "lyrica-loras", models: [{ id: "z/one.gguf", kind: "chat", loras: [a!, b!] }, { id: "z/two.gguf", kind: "chat", loras: [b!, c!] }, { id: "z/plain.gguf", kind: "chat" }] });
    const ep = await m.models.pairHost(m.ada, { name: "loras", addresses: [host.address], code: host.newCode() });
    const one = (await m.models.discover(m.ada, ep.id)).find((o) => o.modelId === "z/one.gguf")!;
    const loras = () => m.models.callContext(m.ada.id, "general", "web/l").loras;
    m.models.setThreadLoras(m.ada.id, "web/l", { offering: one.id, list: [{ file: a!.file, strength: 0 }, { file: b!.file, strength: 0.5 }] });
    const fresh = m.models.resetIds(m.ada, ep.id);
    const now = (id: string) => m.models.offerings(m.ada.id, fresh).find((o) => o.modelId === id)!.id;
    expect(loras()).toEqual({ offering: now("z/one.gguf"), list: [{ file: a!.file, strength: 0 }, { file: b!.file, strength: 0.5 }] });
    m.models.replace(m.ada, now("z/one.gguf"), now("z/two.gguf"));
    expect(loras()).toEqual({ offering: now("z/two.gguf"), list: [{ file: b!.file, strength: 0.5 }] });
    m.models.replace(m.ada, now("z/two.gguf"), now("z/plain.gguf"));
    expect(loras()).toBeUndefined();
  });

  it("keeps a typed port 443, and uses the host's own when none is typed", () => {
    for (const [typed, origin] of [
      ["host.example:443", "https://host.example:443"], ["https://host.example:443", "https://host.example:443"], ["https://host.example:443/", "https://host.example:443"], ["[fd7a::1]:443", "https://[fd7a::1]:443"],
      ["host.example", "https://host.example:7236"], ["https://host.example", "https://host.example:7236"], ["fd7a::443", "https://[fd7a::443]:7236"], ["https://[fd7a::443]", "https://[fd7a::443]:7236"], ["host.example:8443", "https://host.example:8443"],
    ]) {
      expect(hostOrigin(typed!), typed).toBe(origin);
      expect(hostOrigin(origin!), origin).toBe(origin);
    }
  });

  it("doesn't call a host away when the caller stopped the request, whatever reason it gave", async () => {
    const host = await fakeHost({ name: "stopped" });
    const said: string[] = [];
    const fetch = hostFetch(makeIdentity("Lyrica"), { addresses: [host.address], pin: host.fingerprint }, (reason) => void said.push(reason));
    await expect(fetch("https://host/host/v1/status", { signal: AbortSignal.abort("the thread was deleted") })).rejects.toBe("the thread was deleted");
    expect(said).toEqual([]);
  });

  it("says a host that goes away in the middle of its pairing answer can't be reached", async () => {
    const id = makeIdentity("cut-off");
    const server = createServer({ key: id.key, cert: id.cert, requestCert: true, rejectUnauthorized: false }, (_req, res) => {
      res.writeHead(200, { "content-length": "100" });
      res.write("{");
      setTimeout(() => res.destroy(), 20);
    });
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    try {
      const m = await withModels();
      await expect(m.models.pairHost(m.ada, { name: "cut", addresses: [`127.0.0.1:${(server.address() as AddressInfo).port}`], code: "7KQ2-M9XD-4RTB-W1HZ" })).rejects.toThrow(/Couldn't reach the host/);
    } finally {
      server.close();
    }
  });

  it("refuses a malformed code without contacting the host, and a wrong one without pinning", async () => {
    const s = await setup();
    await expect(s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: "short" })).rejects.toThrow(PairingFailed);
    expect(s.host.requests).toBe(0);
    await expect(s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: "0000-0000-0000-0000" })).rejects.toThrow(/no pairing code/);
    s.host.newCode();
    await expect(s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: "0000-0000-0000-0000" })).rejects.toThrow(/didn't match/);
    expect(s.host.pinned.size).toBe(0);
    expect(s.models.endpoints(s.ada.id).some((e) => e.api === "host")).toBe(false);
  });

  it("pins the key the connection presented, never the one the host's answer names", async () => {
    const s = await setup();
    s.host.lieAboutKey();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    expect(ep.fingerprint).toBe(s.host.fingerprint);
  });

  it("pins nothing when the host can't prove it knows the code", async () => {
    const s = await setup();
    s.host.lie();
    await expect(s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() })).rejects.toThrow(/couldn't prove/);
    expect(s.models.endpoints(s.ada.id).some((e) => e.api === "host")).toBe(false);
  });
});

describe("calling a host", () => {
  it("tries the addresses in order, and an edited address keeps trust and IDs", async () => {
    const s = await setup();
    const dead = new URL(await deadUrl()).host;
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [dead, s.host.address], code: s.host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    await s.host.move();
    expect(await s.models.probe(s.ada.id, ep.id)).toMatchObject({ state: "down" });
    const moved = s.models.setHostAddresses(s.ada, ep.id, [s.host.address]);
    expect(moved).toMatchObject({ id: ep.id, fingerprint: ep.fingerprint });
    expect(await s.models.probe(s.ada.id, ep.id)).toEqual({ state: "up" });
    expect(s.models.offerings(s.ada.id, ep.id).map((x) => x.id)).toEqual([o!.id]);
  });

  it("refuses a host whose key changed, with the plain reason, before sending anything, and pairing again keeps its IDs", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    await s.host.replaceKey();
    const before = s.host.requests;
    await expect(s.models.hostStatus(s.ada.id, ep.id)).rejects.toThrow("This host's identity changed. Pair it again.");
    expect(s.host.requests).toBe(before);
    expect(await s.models.probe(s.ada.id, ep.id)).toMatchObject({ state: "down" });
    const again = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() }, { endpointId: ep.id });
    expect(again).toMatchObject({ id: ep.id, fingerprint: s.host.fingerprint });
    await s.models.discover(s.ada, ep.id);
    expect(s.models.offerings(s.ada.id, ep.id).map((x) => x.id)).toEqual([o!.id]);
  });

  it("never tries the next address when a key changed, even where the old key still answers", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    const original = s.host.identity;
    await s.host.replaceKey();
    const twin = await fakeHost({ name: "twin", identity: original });
    s.models.setHostAddresses(s.ada, ep.id, [s.host.address, twin.address]);
    await expect(s.models.hostStatus(s.ada.id, ep.id)).rejects.toThrow("This host's identity changed. Pair it again.");
    expect(twin.requests).toBe(0);
  });

  it("reaches the next address while the first says nothing, and starts there from then on", async () => {
    const s = await setup();
    let asked = 0;
    const silent = createTcp((socket) => { asked++; socket.on("error", () => {}); });
    await new Promise<void>((r) => silent.listen(0, "127.0.0.1", r));
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    s.models.setHostAddresses(s.ada, ep.id, [`127.0.0.1:${(silent.address() as AddressInfo).port}`, s.host.address]);
    // The Models page gives a host three seconds, and the router one or two.
    expect(await s.models.pageStatus(s.ada.id, ep.id, 1000)).toMatchObject({ state: "up" });
    await s.models.fetchFor(s.models.endpoint(s.ada.id, ep.id)!)!(`https://${s.host.address}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: "m", messages: [] }) });
    expect(asked).toBe(1);
    silent.close();
  });

  it("stays up when only its download service is away, and is down when it can't run a model", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }, s.localRef]);
    const answers = () => s.models.resolve("chat", { userId: s.ada.id, pool: "private", localOnly: true }).ref;
    const gone = { status: 503, code: "unavailable", message: "The downloader didn't answer." };
    const call = (path: string, method: string) => s.models.fetchFor(ep)!(`https://${s.host.address}${path}`, { method, ...(method === "POST" ? { body: "{}" } : {}) });
    s.host.refuse("/host/v1/downloads", gone);
    s.host.refuse("/v1/chat/completions", gone);
    expect((await call("/host/v1/downloads", "GET")).status).toBe(503);
    expect(answers()).toEqual({ offeringId: o!.id });
    await call("/v1/chat/completions", "POST");
    expect(answers()).toEqual(s.localRef);
  });

  it("falls back when the host is paused, and back again when it resumes", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    const [o] = await s.models.discover(s.ada, ep.id);
    s.models.setColumnTask(s.ada.id, "private", "chat", [{ offeringId: o!.id }, s.localRef]);
    const priv = { userId: s.ada.id, pool: "private" as const, localOnly: true };
    expect((await s.models.resolveLive("chat", priv)).ref).toEqual({ offeringId: o!.id });
    // The page gets the whole status back, and keeps showing it paused (so it can offer Resume) while the router skips the host.
    expect(await s.models.hostControl(s.ada, ep.id, "pause")).toMatchObject({ state: "paused", gpus: expect.any(Array) });
    expect(await s.models.pageStatus(s.ada.id, ep.id)).toMatchObject({ state: "down", status: { state: "paused" } });
    const r = await s.models.resolveLive("chat", priv);
    expect(r.ref).toEqual(s.localRef);
    expect(r.skipped[0]).toEqual({ label: `blackwell/${o!.modelId}`, reason: "blackwell is down" });
    // A paused host answers its /v1 with "paused", which marks it down too.
    s.host.pause(false);
    await s.models.hostControl(s.ada, ep.id, "resume");
    expect((await s.models.resolveLive("chat", priv)).ref).toEqual({ offeringId: o!.id });
    s.host.pause(true);
    const res = await s.models.fetchFor(ep)!(`https://${s.host.address}/v1/chat/completions`, { method: "POST", body: JSON.stringify({ model: o!.modelId, messages: [] }) });
    expect(res.status).toBe(503);
    expect(s.models.resolve("chat", priv).ref).toEqual(s.localRef);
    // Every /v1 request is tagged, so the host keeps it queued up to 15 minutes.
    expect(s.host.jobTags.at(-1)).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
  });
});

describe("image jobs on a paired host", () => {
  // The real pinned fetch, not a stand-in: undici's fetch sent Node's FormData as "[object FormData]" (12/07).
  it("sends an edit's image and mask as bytes in a form, and reads the edited image from the form it answers", async () => {
    const s = await setup();
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=", "base64");
    s.host.recipes.push({ id: "qwen-edit", name: "Qwen-Image 2.1", state: "confirmed", does: ["create", "edit"], parts: [] });
    s.host.answerJobs(png);
    const ep = await s.models.pairHost(s.ada, { name: "Mystria", addresses: [s.host.address], code: s.host.newCode() });
    await s.models.discover(s.ada, ep.id);
    const o = s.models.offerings(s.ada.id, ep.id).find((x) => x.modelId === "recipe/qwen-edit")!;
    s.models.setColumnTask(s.ada.id, "private", "image.edit", [{ offeringId: o.id }]);
    const photo = Buffer.concat([png, Buffer.from([0, 255, 13, 10])]);
    const out = await s.models.image(s.ctx({ pool: "private", localOnly: true }), { action: "edit", prompt: "Add flowers", image: { bytes: photo, type: "image/png" }, mask: { bytes: png, type: "image/png" } });
    expect(s.host.jobs).toHaveLength(1);
    expect(s.host.jobs[0]).toMatchObject({ action: "edit", fields: { recipe: "qwen-edit", prompt: "Add flowers" } });
    expect(s.host.jobs[0]!.fields).not.toHaveProperty("image");
    expect(s.host.jobs[0]!.files.image![0]!.equals(photo)).toBe(true);
    expect(s.host.jobs[0]!.files.mask![0]!.equals(png)).toBe(true);
    expect(out.images).toEqual([expect.objectContaining({ type: "image/png", width: 1, height: 1, seed: 7 })]);
  });
});

describe("lettering on a paired host", () => {
  it("reads the report of a picture with 500 lines, which comes in one long header", async () => {
    const s = await setup();
    s.host.answerJobs(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aS1sAAAAASUVORK5CYII=", "base64"));
    const ep = await s.models.pairHost(s.ada, { name: "Mystria", addresses: [s.host.address], code: s.host.newCode() });
    const lines = Array.from({ length: 500 }, (_, i) => ({ line: i + 1, to: "Hello" }));
    const out = await letterAt({ baseUrl: `https://${s.host.address}`, fetch: s.models.fetchFor(s.models.endpoint(s.ada.id, ep.id)!)! }, "0".repeat(36), "en", lines);
    expect(out.lettered).toHaveLength(500);
  });
});

describe("host updates", () => {
  it("asks the host for Lyrica's release, and keeps showing it updating while it restarts", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    const sha = "c".repeat(40);
    await expect(s.models.hostUpdate(s.ada, ep.id, { tag: "../x", commit: sha })).rejects.toThrow("update/");
    await expect(s.models.hostUpdate(s.ada, ep.id, { commit: "main" })).rejects.toThrow("full commit");
    expect(await s.models.hostUpdate(s.ada, ep.id, { tag: "update/2026-10-18", commit: sha })).toMatchObject({ update: { state: "requested" } });
    // A tag goes with the commit it must point at; the latest merge is the commit alone.
    expect(s.host.updates).toEqual([`update/2026-10-18 ${sha}`]);
    s.host.updates.length = 0;
    await s.models.hostUpdate(s.ada, ep.id, { commit: sha });
    expect(s.host.updates).toEqual([sha]);
    await s.host.stop();
    expect(await s.models.pageStatus(s.ada.id, ep.id)).toMatchObject({ state: "down", status: { update: { state: "requested" } } });
    // Silent far longer than a restart takes, it is off: the page says so, whatever its last word was.
    const later = Date.now() + 16 * 60_000;
    vi.spyOn(Date, "now").mockReturnValue(later);
    try {
      const gone = await s.models.pageStatus(s.ada.id, ep.id);
      expect(gone).toMatchObject({ state: "down", error: expect.any(String) });
      expect(gone).not.toHaveProperty("status");
    } finally { vi.restoreAllMocks(); }
  });

  it("asks an updating host on every look, so the page follows it and sees it back", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    await s.models.hostUpdate(s.ada, ep.id, { tag: "update/2026-10-18", commit: "c".repeat(40) });
    expect(await s.models.pageStatus(s.ada.id, ep.id)).toMatchObject({ state: "down", status: { update: { state: "requested" } } });
    // Within the health cache's 30 s, the updater finishes: the next look sees it running, not the step it last showed.
    s.host.updates.length = 0;
    expect(await s.models.pageStatus(s.ada.id, ep.id)).toMatchObject({ state: "up", status: { state: "running", update: { state: "idle" } } });
  });

  it("asks the host's updater for another models folder", async () => {
    const s = await setup();
    const ep = await s.models.pairHost(s.ada, { name: "blackwell", addresses: [s.host.address], code: s.host.newCode() });
    await expect(s.models.hostModelsFolder(s.ada, ep.id, "models")).rejects.toThrow("absolute path");
    expect(await s.models.hostModelsFolder(s.ada, ep.id, "/mnt/big")).toMatchObject({ update: { state: "requested" } });
    expect(s.host.updates).toEqual(["models /mnt/big"]);
  });
});

describe("shared and personal hosts", () => {
  it("keeps a personal host to its user, and lets only administrators manage a shared one", async () => {
    const s = await setup();
    const mine = await s.models.pairHost(s.bob, { name: "laptop", addresses: [s.host.address], code: s.host.newCode() });
    expect(s.models.endpoint(s.ada.id, mine.id)).toBeUndefined();
    await expect(s.models.hostStatus(s.ada.id, mine.id)).rejects.toThrow(/no model host/);
    // Bob manages his own.
    expect(await s.models.hostControl(s.bob, mine.id, "pause")).toMatchObject({ state: "paused" });
    await s.models.hostControl(s.bob, mine.id, "resume");

    const other = await fakeHost({ name: "lyrica-3090" });
    await expect(s.models.pairHost(s.bob, { name: "gpu3090", addresses: [other.address], code: other.newCode() }, { shared: true })).rejects.toThrow(Forbidden);
    const shared = await s.models.pairHost(s.ada, { name: "gpu3090", addresses: [other.address], code: other.newCode() }, { shared: true });
    expect(await s.models.hostStatus(s.bob.id, shared.id)).toMatchObject({ name: "lyrica-3090", state: "running" });
    await expect(s.models.hostControl(s.bob, shared.id, "pause")).rejects.toThrow(Forbidden);
    expect(() => s.models.setHostAddresses(s.bob, shared.id, ["127.0.0.1:1"])).toThrow(Forbidden);
    expect(() => s.models.removeEndpoint(s.bob, shared.id)).toThrow(Forbidden);
    expect(await s.models.hostControl(s.ada, shared.id, "pause")).toMatchObject({ state: "paused" });
  });

  it("unpairs a removed host only when no other endpoint pins it, and removes it anyway when the host can't be reached", async () => {
    const s = await setup();
    const theirs = await s.models.pairHost(s.bob, { name: "laptop", addresses: [s.host.address], code: s.host.newCode() });
    const mine = await s.models.pairHost(s.ada, { name: "laptop", addresses: [s.host.address], code: s.host.newCode() });
    const shared = await s.models.pairHost(s.ada, { name: "shared-laptop", addresses: [s.host.address], code: s.host.newCode() }, { shared: true });
    const release = async (user: typeof s.ada, id: string) => {
      const ep = s.models.endpoint(user.id, id)!;
      s.models.removeEndpoint(user, id);
      return s.models.releaseHost(ep);
    };
    // Bob's own endpoint and the shared one still pin it, then Bob's alone.
    expect(await release(s.ada, mine.id)).toBe("in_use");
    expect(await release(s.ada, shared.id)).toBe("in_use");
    expect(s.host.pinned.size).toBe(1);
    // The last one goes: the host forgets this server.
    expect(await release(s.bob, theirs.id)).toBe("unpaired");
    expect(s.host.pinned.size).toBe(0);

    // A user never indexed since this release might pin it: kept.
    const again = await s.models.pairHost(s.ada, { name: "laptop", addresses: [s.host.address], code: s.host.newCode() });
    s.keyring.self().prepare("DELETE FROM host_pins WHERE user = ?").run(s.bob.id);
    expect(await release(s.ada, again.id)).toBe("in_use");
    expect(s.host.pinned.size).toBe(1);

    // A host that can't be reached is still removed in Lyrica.
    const off = await s.models.pairHost(s.bob, { name: "away", addresses: [s.host.address], code: s.host.newCode() });
    s.models.setHostAddresses(s.bob, off.id, [new URL(await deadUrl()).host]);
    expect(await release(s.bob, off.id)).toBe("failed");
    expect(s.models.endpoint(s.bob.id, off.id)).toBeUndefined();
  });
});

const json = (status: number, body?: object) => new Response(body ? JSON.stringify(body) : null, { status, headers: { "content-type": "application/json" } });
const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("a host job's progress", () => {
  it("tags the job, reports each change while it runs, and stops reading when it ends", async () => {
    const answers = [json(200, { state: "queued", progress: null }), json(200, { state: "running", progress: 0.2 }), json(200, { state: "running", progress: 0.2 }), json(200, { state: "running", progress: 0.5 }), json(200, { state: "running", progress: 0.95, stage: "decoding" }), json(200, { state: "running", progress: 0.96, stage: "<b>" })];
    const asked: string[] = [];
    const fetch = (async (url: string) => { asked.push(url); return answers.shift() ?? json(404, { error: { code: "not_found" } }); }) as typeof globalThis.fetch;
    const seen: JobProgress[] = [];
    let tag: Record<string, string> = {};
    const out = await withProgress({ fetch, baseUrl: "https://h" }, (p) => seen.push(p), async (headers) => { tag = headers; await tick(60); return "made"; }, 5);
    expect(out).toBe("made");
    expect(tag["x-lyrica-job"]).toMatch(/^[A-Za-z0-9_-]{16,64}$/);
    expect(asked[0]).toBe(`https://h/host/v1/jobs/${tag["x-lyrica-job"]}`);
    expect(seen).toEqual([{ queued: true }, { queued: false, progress: 0.2 }, { queued: false, progress: 0.5 }, { queued: false, progress: 0.95, stage: "decoding" }, { queued: false, progress: 0.96 }]);
    const after = asked.length;
    await tick(30);
    expect(asked.length).toBe(after);
  });

  it("leaves a host that never knows the job alone after a few reads, and runs untagged without a listener", async () => {
    let reads = 0;
    const fetch = (async () => { reads++; return json(404, { error: { code: "not_found" } }); }) as typeof globalThis.fetch;
    await withProgress({ fetch, baseUrl: "https://h" }, () => {}, () => tick(100), 5);
    expect(reads).toBe(5);
    let tag: Record<string, string> | undefined;
    await withProgress({ fetch, baseUrl: "https://h" }, undefined, async (h) => { tag = h; });
    expect(tag).toEqual({});
  });
});
