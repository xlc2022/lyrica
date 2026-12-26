import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmdirSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Downloader } from "../src/fetch/downloads.ts";
import { Folders, MARKER, foldersFromEnv } from "../src/folders.ts";
import { isPublic } from "../src/fetch/guard.ts";
import { civitai, huggingFace, modelScope } from "../src/fetch/hubs.ts";
import { Net } from "../src/fetch/net.ts";
import { TOKEN, civitaiFile, fakeHub as makeHub, sha256 } from "./fakes.ts";

const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
});

async function fakeHub(opts?: Parameters<typeof makeHub>[0]) {
  const hub = await makeHub(opts);
  open.push(hub);
  return hub;
}


function setup(hub: { base: string; ca: string }, free = 100 * 1024 ** 3, retryDelays = [10, 10, 10], slowWindow?: number) {
  const models = mkdtempSync(join(tmpdir(), "lyrica-fetch-models-"));
  const data = mkdtempSync(join(tmpdir(), "lyrica-fetch-data-"));
  const lines: string[] = [];
  // The fake hub is on loopback; everything else follows the real rule.
  const net = new Net({ allowed: (a) => a === "127.0.0.1" || a === "::1" || isPublic(a), ca: hub.ca });
  const make = (more: { folders?: Folders; free?: (dir: string) => number } = {}) =>
    new Downloader({ models, data, net, hubs: { huggingface: huggingFace(net, hub.base), modelscope: modelScope(net, hub.base), civitai: civitai(net, hub.base) }, log: (e, f) => void lines.push(JSON.stringify({ e, ...f })), free: () => free, retryDelays, slowWindow, ...more });
  return { models, data, lines, make, d: make() };
}

async function settle(d: Downloader) {
  for (let i = 0; i < 200 && d.list().some((x) => ["queued", "downloading", "verifying"].includes(x.state)); i++) await new Promise((r) => setTimeout(r, 20));
}

/** Every file under a folder, with its contents. */
function everything(dir: string): string {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => readFileSync(join(e.parentPath, e.name), "latin1"))
    .join("\n");
}

describe("addresses", () => {
  it("refuses this machine, the LAN, the tailnet and other private ranges", () => {
    for (const a of ["127.0.0.1", "10.1.2.3", "172.20.0.5", "192.168.1.10", "169.254.169.254", "100.100.1.1", "0.0.0.0", "::1", "fe80::1", "fd7a:115c:a1e0::1", "::ffff:192.168.1.1", "::ffff:c0a8:101", "224.0.0.1", "::c0a8:101", "2002:c0a8:101::1", "64:ff9b:1::1", "fec0::1", "2001::1"]) {
      expect(isPublic(a), a).toBe(false);
    }
    for (const a of ["1.1.1.1", "18.164.0.1", "2606:4700::1111"]) expect(isPublic(a), a).toBe(true);
  });
});

describe("connections", () => {
  it("refuses a name that resolves to a private address", async () => {
    const hub = await fakeHub();
    const net = new Net({ ca: hub.ca }); // the real rule: localhost is refused
    await expect(net.get({ url: `${hub.base}/api/models/org/repo/revision/main` })).rejects.toThrow("localhost is a private or local address");
    expect(hub.seen).toEqual([]);
  });
});

describe("downloads", () => {
  it("lists generic .bin files as available", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const listing = await d.listRepo("huggingface", "org/repo", undefined);
    expect(listing.revision).toBe("abc123");
    expect(listing.card).toEqual({ baseModel: ["org/base"], baseModelRelation: "quantized" });
    expect(listing.files.find((f) => f.path === "pytorch_model.bin")).toMatchObject({ allowed: true, reason: null });
    expect(listing.files.find((f) => f.path === "model-Q4_K_M.gguf")).toMatchObject({ allowed: true, present: false, fits: true });
  });

  it("lists a Civitai model's files by version and downloads one, checked against Civitai's checksum", async () => {
    const hub = await fakeHub();
    const { d, models } = setup(hub);
    await expect(d.listRepo("civitai", "org/repo", undefined)).rejects.toThrow("That isn't a Civitai model");
    const listing = await d.listRepo("civitai", "42", undefined);
    // A file whose link isn't Civitai's own isn't offered.
    expect(listing.files.map((f) => f.path)).toEqual(["7/enc.safetensors"]);
    expect(listing.files[0]).toMatchObject({ size: civitaiFile().length, sha256: sha256(civitaiFile()), allowed: true });
    const [x] = await d.request({ source: "civitai", repo: "42", files: ["7/enc.safetensors"] }, TOKEN);
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "done", verified: true, path: "lyrica/civitai/42/7/enc.safetensors" });
    expect(readFileSync(join(models, "lyrica/civitai/42/7/enc.safetensors"))).toEqual(civitaiFile());
    expect(hub.seen).toContain(`Bearer ${TOKEN}`);
  });

  it("refuses a Civitai file that isn't the one Civitai's checksum names", async () => {
    const hub = await fakeHub({ lie: true });
    const { d } = setup(hub);
    const [x] = await d.request({ source: "civitai", repo: "42", files: ["7/enc.safetensors"] });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "failed" });
    expect(d.get(x!.id)!.error).toMatch(/checksum/i);
  });

  it("downloads a .bin file and checks its digest, but refuses explicit pickle extensions", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const [bin] = await d.request({ source: "huggingface", repo: "org/repo", files: ["pytorch_model.bin"] });
    await settle(d);
    expect(d.get(bin!.id)).toMatchObject({ state: "done", verified: true });
    await expect(d.request({ source: "url", url: "https://example.com/model.ckpt" })).rejects.toThrow("Pickle");
  });

  it("downloads, checks the checksum, then records the file", async () => {
    const hub = await fakeHub();
    const { d, models } = setup(hub);
    const [gguf, config] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf", "config.json"] });
    await settle(d);
    expect(d.get(gguf!.id)).toMatchObject({ state: "done", verified: true, received: 300_000 });
    expect(d.get(config!.id)).toMatchObject({ state: "done", verified: true });
    expect(readFileSync(join(models, "lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toEqual(hub.files["model-Q4_K_M.gguf"]);
    expect(d.record().map((r) => [r.path, r.sha256, r.verified])).toEqual([
      ["lyrica/huggingface/org/repo/model-Q4_K_M.gguf", sha256(hub.files["model-Q4_K_M.gguf"]!), true],
      ["lyrica/huggingface/org/repo/config.json", sha256(hub.files["config.json"]!), true],
    ]);
    expect(d.record()[0]!.card).toEqual({ baseModel: ["org/base"], baseModelRelation: "quantized" });
  });

  it("leaves nothing behind when the checksum is wrong", async () => {
    const hub = await fakeHub({ lie: true });
    const { d, models } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "failed", error: "The file's checksum doesn't match the hub's, so it was deleted." });
    expect(readdirSync(join(models, "lyrica/huggingface/org/repo"))).toEqual([]);
    expect(d.record()).toEqual([]);
  });

  it("refuses a link to a LAN address, and a redirect to one", async () => {
    const lan = await fakeHub();
    const direct = setup(lan);
    const [a] = await direct.d.request({ source: "url", url: "https://192.168.1.10/model.gguf" });
    await settle(direct.d);
    expect(direct.d.get(a!.id)).toMatchObject({ state: "failed", error: "192.168.1.10 is a private or local address, which downloads may not use." });
    await expect(direct.d.request({ source: "url", url: "http://example.com/model.gguf" })).rejects.toThrow("Only https");

    const hub = await fakeHub({ redirectTo: "https://10.0.0.7/model.gguf" });
    const { d, models } = setup(hub);
    const [b] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(d.get(b!.id)).toMatchObject({ state: "failed", error: "10.0.0.7 is a private or local address, which downloads may not use." });
    expect(existsSync(join(models, "lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toBe(false);
  });

  it("uses a gated repository's token without writing it to disk or the log", async () => {
    const hub = await fakeHub({ gated: true });
    const { d, data, models, lines, make } = setup(hub);
    await expect(d.listRepo("huggingface", "org/repo", undefined)).rejects.toThrow("needs an access token");
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] }, TOKEN);
    await settle(d);
    expect(d.get(x!.id)!.state).toBe("done");
    expect(hub.seen).toContain(`Bearer ${TOKEN}`);
    expect(everything(data)).not.toContain(TOKEN);
    expect(everything(models)).not.toContain(TOKEN);
    expect(lines.join("\n")).not.toContain(TOKEN);
    // A gated download interrupted by a restart can't continue without the token.
    writeFileSync(join(data, "downloads.json"), JSON.stringify(d.list().map((y) => ({ ...y, id: "00000000-0000-0000-0000-000000000001", state: "downloading", path: "lyrica/huggingface/org/repo/again.gguf" }))));
    const again = make();
    again.start();
    await settle(again);
    expect(again.list()[0]).toMatchObject({ state: "failed", error: "Start this download again to give the token." });
  });

  it("asks for a token when a gated repository's public listing hides its checksums", async () => {
    const hub = await fakeHub({ masked: true });
    const { d } = setup(hub);
    const listing = await d.listRepo("huggingface", "org/repo", undefined);
    expect(listing.files.find((f) => f.path === "model-Q4_K_M.gguf")).toMatchObject({ sha256: null });
    await expect(d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] })).rejects.toMatchObject({ message: expect.stringContaining("needs an access token"), status: 403 });
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] }, TOKEN);
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "done", verified: true });
  });

  it("resumes a partial file after a restart", async () => {
    const hub = await fakeHub();
    const { d, models, data, make } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    // Pretend it stopped at 100 kB, or once whole but not yet renamed: delete the result, keep a partial, mark it downloading.
    const dir = join(models, "lyrica/huggingface/org/repo");
    for (const received of [100_000, 300_000]) {
      unlinkSync(join(dir, "model-Q4_K_M.gguf"));
      writeFileSync(join(dir, ".model-Q4_K_M.gguf.lyrica-part"), hub.files["model-Q4_K_M.gguf"]!.subarray(0, received));
      writeFileSync(join(data, "record.json"), "[]");
      writeFileSync(join(data, "downloads.json"), JSON.stringify([{ ...d.get(x!.id), state: "downloading", received, finishedAt: null }]));
      const again = make();
      again.start();
      await settle(again);
      expect(again.get(x!.id)).toMatchObject({ state: "done", verified: true, received: 300_000 });
      expect(readFileSync(join(dir, "model-Q4_K_M.gguf"))).toEqual(hub.files["model-Q4_K_M.gguf"]);
    }
  });

  it("tries a dropped connection again from where it stopped", async () => {
    const hub = await fakeHub({ drops: 2 });
    const { d, models, lines } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "done", verified: true, received: 300_000, error: null });
    expect(readFileSync(join(models, "lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toEqual(hub.files["model-Q4_K_M.gguf"]);
    expect(lines.filter((l) => l.includes("download retrying"))).toHaveLength(2);
  });

  it("drops a connection that slows to a trickle and carries on from where it stopped", async () => {
    const hub = await fakeHub({ trickles: 1 });
    const { d, models, lines } = setup(hub, undefined, undefined, 200);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "done", verified: true, received: 300_000, error: null });
    expect(readFileSync(join(models, "lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toEqual(hub.files["model-Q4_K_M.gguf"]);
    expect(lines.filter((l) => l.includes("download retrying"))).toHaveLength(1);
  });

  it("goes on with the next download while one waits to be tried again", async () => {
    const hub = await fakeHub({ drops: 1 });
    const { d } = setup(hub, undefined, [300]);
    const [big, small] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf", "config.json"] });
    while (d.get(small!.id)!.state !== "done") await new Promise((r) => setTimeout(r, 10));
    expect(d.shown(d.get(big!.id)!)).toMatchObject({ state: "downloading", received: expect.any(Number) });
    expect(d.get(big!.id)!.received).toBeLessThan(300_000);
    await settle(d);
    expect(d.get(big!.id)).toMatchObject({ state: "done", verified: true });
  });

  it("gives up on a server that keeps failing, after the retries", async () => {
    const hub = await fakeHub({ down: true });
    const { d, lines } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "failed", error: "The server answered 503." });
    expect(lines.filter((l) => l.includes("download retrying"))).toHaveLength(3);
  });

  it("carries on a failed download with room only for its missing bytes, on the drive that holds the rest", async () => {
    const hub = await fakeHub({ drops: 2 });
    const { models, data, make, d } = setup(hub, 1024 ** 3 + 350_000, []);
    const file = { source: "huggingface" as const, repo: "org/repo", files: ["model-Q4_K_M.gguf"] };
    await d.request(file);
    await settle(d);
    // Of the 100 kB sent, what reached the disk before the cut is here: the rest fits, a second whole copy doesn't.
    expect(d.list()[0]).toMatchObject({ state: "failed" });
    const here = d.list()[0]!.received;
    expect(here).toBe(statSync(join(models, "lyrica/huggingface/org/repo/.model-Q4_K_M.gguf.lyrica-part")).size);
    expect(here).toBeGreaterThan(1000);
    const extra = mkdtempSync(join(tmpdir(), "lyrica-fetch-extra-"));
    mkdirSync(join(extra, "lyrica"));
    writeFileSync(join(extra, "lyrica", MARKER), extra);
    const folders = new Folders([{ name: "Main", dir: models, hostPath: models }, { name: "nvme2", dir: extra, hostPath: extra }]);
    const again = make({ folders, free: (dir) => 1024 ** 3 + (dir === models ? 300_000 - here + 500 : 299_500) });
    expect((await again.listRepo("huggingface", "org/repo", undefined)).files.find((f) => f.path === "model-Q4_K_M.gguf")).toMatchObject({ fits: true });
    await again.request(file);
    await settle(again);
    expect(again.list()[0]).toMatchObject({ state: "failed" });
    expect(again.list()[0]!.received).toBeGreaterThan(here);
    expect(again.list()[0]!.root).toBeUndefined();
    await again.request(file);
    await settle(again);
    expect(again.list()[0]).toMatchObject({ state: "done", verified: true });
    expect(everything(data)).toContain("model-Q4_K_M.gguf");
  });

  it("keeps downloading and starts again while its own disk is full, and records the file once there is room", async () => {
    const hub = await fakeHub();
    const { d, data, models, make } = setup(hub);
    // A folder in the way of each temporary file fails the write as a full disk does.
    const block = (name: string) => mkdirSync(join(data, `${name}.tmp`));
    block("downloads.json");
    const again = make();
    const [x] = await again.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(again);
    expect(again.get(x!.id)).toMatchObject({ state: "done" });
    expect(await again.remove(x!.path)).toBe(x!.path);
    block("record.json");
    const [y] = await again.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(again);
    // Without its line in the record the file isn't offered: it stays partial and can be carried on.
    expect(again.get(y!.id)).toMatchObject({ state: "failed" });
    expect(existsSync(join(models, y!.path))).toBe(false);
    rmdirSync(join(data, "record.json.tmp"));
    rmdirSync(join(data, "downloads.json.tmp"));
    const [z] = await again.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(again);
    expect(again.get(z!.id)).toMatchObject({ state: "done", verified: true });
    void d;
  });

  it("checks free space first", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub, 1000);
    await expect(d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] })).rejects.toThrow("enough free space");
  });

  it("cancels, deleting the partial file", async () => {
    const hub = await fakeHub();
    const { d, models } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    d.cancel(x!.id);
    await settle(d);
    expect(d.get(x!.id)!.state).toBe("cancelled");
    expect(readdirSync(join(models, "lyrica/huggingface/org/repo"))).toEqual([]);
  });

  it("deletes a failed download's partial file once it is cleared, and partial files no download owns on start", async () => {
    const hub = await fakeHub();
    const { d, models, data, make } = setup(hub);
    const [x] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    // Pretend it failed on a dropped connection at 100 kB, which keeps the partial file to resume.
    const dir = join(models, "lyrica/huggingface/org/repo");
    unlinkSync(join(dir, "model-Q4_K_M.gguf"));
    writeFileSync(join(dir, ".model-Q4_K_M.gguf.lyrica-part"), "x");
    writeFileSync(join(dir, ".stray.gguf.lyrica-part"), "x");
    writeFileSync(join(data, "downloads.json"), JSON.stringify([{ ...d.get(x!.id), state: "failed", received: 1, error: "The connection dropped." }]));
    const again = make();
    // The stray one goes at start; the failed download's stays while it is listed.
    expect(readdirSync(dir)).toEqual([".model-Q4_K_M.gguf.lyrica-part"]);
    again.cancel(x!.id);
    expect(readdirSync(dir)).toEqual([]);
    expect(again.list()).toEqual([]);
  });

  it("carries on a failed link's partial file for the same link only", async () => {
    const hub = await fakeHub({ drops: 2 });
    const { d, models } = setup(hub, undefined, []);
    hub.files["v2/model-Q4_K_M.gguf"] = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(399_996, 9)]);
    const link = async (path: string) => {
      const [x] = await d.request({ source: "url", url: `${hub.base}/org/repo/resolve/abc123/${path}` });
      await settle(d);
      return d.get(x!.id)!;
    };
    const saved = () => readFileSync(join(models, "lyrica/url/localhost/model-Q4_K_M.gguf"));
    expect(await link("model-Q4_K_M.gguf")).toMatchObject({ state: "failed" });
    // Another file of that name: from its start, though it stops part way too.
    const second = await link("v2/model-Q4_K_M.gguf");
    expect(second.state).toBe("failed");
    expect(second.received).toBeLessThanOrEqual(100_000);
    expect(await link("v2/model-Q4_K_M.gguf")).toMatchObject({ state: "done", received: 400_000 });
    expect(saved()).toEqual(hub.files["v2/model-Q4_K_M.gguf"]);
  });
});

describe("a link's file replaced while it downloads", () => {
  // The same size with other headers, another size, and a server that names no version at all but its size.
  for (const [what, before, after] of [["a new ETag", '"a"', '"b"'], ["a new weak ETag", 'W/"a"', 'W/"b"'], ["only its size", undefined, undefined]] as const) {
    it(`starts over by ${what}, on a retry and when asked again`, async () => {
      for (const retries of [[10], []]) {
        const hub = await fakeHub({ drops: 1 });
        const { d, models } = setup(hub, undefined, retries);
        hub.etag = before;
        const ask = () => d.request({ source: "url", url: `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf` });
        const [x] = await ask();
        await expect.poll(() => d.get(x!.id)!.received, { interval: 1 }).toBeGreaterThan(0);
        const now = Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(before ? 299_996 : 250_000, 9)]);
        hub.files["model-Q4_K_M.gguf"] = now;
        hub.etag = after;
        await settle(d);
        if (!retries.length) await ask();
        await settle(d);
        expect(d.list()[0]).toMatchObject({ state: "done", size: now.length });
        expect(readFileSync(join(models, "lyrica/url/localhost/model-Q4_K_M.gguf")).equals(now)).toBe(true);
      }
    });
  }
});

describe("tokens and sizes", () => {
  it("refuses a link whose file name another link's model already has, unless its checksum says it's the same file", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const link = (path: string, sha?: string) => ({ source: "url" as const, url: `${hub.base}${path}`, ...(sha ? { sha256: sha } : {}) });
    await d.request(link("/org/repo/resolve/abc123/model-Q4_K_M.gguf"));
    await settle(d);
    await expect(d.request(link("/org/other/resolve/abc123/model-Q4_K_M.gguf"))).rejects.toThrow("already on this host, from another link");
    const before = d.record()[0]!;
    await d.request(link("/org/repo/resolve/abc123/model-Q4_K_M.gguf"));
    await settle(d);
    await d.request(link("/org/other/resolve/abc123/model-Q4_K_M.gguf", before.sha256));
    await settle(d);
    // The same file from another address is fetched again (this one isn't there), and the first copy stays.
    expect(d.list()[0]).toMatchObject({ state: "failed" });
    expect(d.record()).toHaveLength(1);
  });

  it("never sends a hub token with a link, or to another host than the hub's", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const [x] = await d.request({ source: "url", url: `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf` }, TOKEN);
    await settle(d);
    expect(d.get(x!.id)!.state).toBe("done");
    expect(hub.seen.join("")).not.toContain(TOKEN);
    // The hub's token goes to the hub's host only.
    const net = new Net({ allowed: (a) => a === "127.0.0.1" || a === "::1", ca: hub.ca });
    (await net.get({ url: `${hub.base}/api/models/org/repo/revision/main`, token: TOKEN, tokenHost: "huggingface.co" })).resume();
    expect(hub.seen.join("")).not.toContain(TOKEN);
  });

  it("refuses a file that isn't what its name says, a link without a size, and a server that sends too much", async () => {
    const hub = await fakeHub();
    const { d, models } = setup(hub);
    const [fake] = await d.request({ source: "huggingface", repo: "org/repo", files: ["fake.gguf"] });
    await settle(d);
    expect(d.get(fake!.id)).toMatchObject({ state: "failed", error: "The file isn't a valid model file, so it was deleted." });
    const [nosize] = await d.request({ source: "url", url: `${hub.base}/org/repo/resolve/abc123/nosize.gguf` });
    await settle(d);
    expect(d.get(nosize!.id)).toMatchObject({ state: "failed", error: "The link doesn't say how big the file is, so it isn't downloaded." });

    const greedy = await fakeHub({ oversend: true });
    const g = setup(greedy);
    const [more] = await g.d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(g.d);
    expect(g.d.get(more!.id)).toMatchObject({ state: "failed", error: "The server sent more than the file's size." });
    expect(readdirSync(join(g.models, "lyrica/huggingface/org/repo"))).toEqual([]);
    void models;
  });

  it("takes a voice model's ONNX file and plain voices, and refuses a pickled voice or a file that isn't ONNX", async () => {
    const hub = await fakeHub();
    const { d, models } = setup(hub);
    const listing = await d.listRepo("huggingface", "org/repo", undefined);
    expect(listing.files.find((f) => f.path === "voices/af_heart.bin")).toMatchObject({ allowed: true });
    expect(listing.files.find((f) => f.path === "pytorch_model.bin")).toMatchObject({ allowed: true });
    const [onnx, voice, pickled, fake] = await d.request({ source: "huggingface", repo: "org/repo", files: ["onnx/model.onnx", "voices/af_heart.bin", "voices/zf_pickled.bin", "fake.onnx"] });
    await settle(d);
    expect(d.get(onnx!.id)).toMatchObject({ state: "done", verified: true });
    expect(d.get(voice!.id)).toMatchObject({ state: "done", verified: true });
    expect(d.get(pickled!.id)).toMatchObject({ state: "failed", error: "The voice file isn't a plain array of numbers, so it was deleted." });
    expect(d.get(fake!.id)).toMatchObject({ state: "failed", error: "The file isn't a valid model file, so it was deleted." });
    expect(readdirSync(join(models, "lyrica/huggingface/org/repo/voices"))).toEqual(["af_heart.bin"]);
  });

  it("takes a whisper.cpp file by its magic, and refuses one without it", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const listing = await d.listRepo("huggingface", "org/repo", undefined);
    expect(listing.files.find((f) => f.path === "ggml-tiny.bin")).toMatchObject({ allowed: true });
    const [tiny, pickled] = await d.request({ source: "huggingface", repo: "org/repo", files: ["ggml-tiny.bin", "ggml-pickled.bin"] });
    await settle(d);
    expect(d.get(tiny!.id)).toMatchObject({ state: "done", verified: true });
    expect(d.get(pickled!.id)).toMatchObject({ state: "failed", error: "The file isn't a valid model file, so it was deleted." });
  });

  it("keeps a signed link's query out of the list and the record", async () => {
    const hub = await fakeHub();
    const { d, data } = setup(hub);
    const [x] = await d.request({ source: "url", url: `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf?X-Signature=secret-sig-77` });
    await settle(d);
    expect(d.get(x!.id)).toMatchObject({ state: "done", url: `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf` });
    expect(everything(data)).not.toContain("secret-sig-77");
  });

  it("forgets a signed link that is cancelled before it starts, or refused", async () => {
    const hub = await fakeHub();
    const signed = { source: "url" as const, url: `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf?X-Signature=secret-sig-77` };
    const { d } = setup(hub);
    // The link waits behind another download.
    await d.request({ source: "huggingface", repo: "org/repo", files: ["config.json"] });
    const [x] = await d.request(signed);
    expect(d.shown(x!).url).toContain("secret-sig-77");
    d.cancel(x!.id);
    expect(d.shown(x!).url).not.toContain("secret-sig-77");
    await settle(d);
    const full = setup(hub, 0).d;
    await expect(full.request(signed)).rejects.toThrow("enough free space");
    expect((full as unknown as { links: Map<string, string> }).links.size).toBe(0);
  });
});

describe("links", () => {
  it("keeps links short, https, without credentials, one at a time, and shown in full while in flight", async () => {
    const hub = await fakeHub();
    const { d } = setup(hub);
    const base = `${hub.base}/org/repo/resolve/abc123/model-Q4_K_M.gguf`;
    await expect(d.request({ source: "url", url: `${base}?q=${"x".repeat(1024)}` })).rejects.toThrow("at most 1024");
    await expect(d.request({ source: "url", url: base.replace("https://", "https://me:pw@") })).rejects.toThrow("user name or password");
    const [x] = await d.request({ source: "url", url: `${base}?tag=visible` });
    expect(d.shown(x!)).toMatchObject({ url: `${base}?tag=visible` });
    await expect(d.request({ source: "url", url: `${base}?again=1` })).rejects.toThrow("already downloading");
    await settle(d);
    expect(d.shown(d.get(x!.id)!)).toMatchObject({ state: "done", url: base });
  });
});

describe("deleting", () => {
  async function downloaded() {
    const hub = await fakeHub();
    const s = setup(hub);
    await s.d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf", "config.json"] });
    await settle(s.d);
    return s;
  }

  it("deletes a downloaded file that hasn't changed", async () => {
    const { d, models } = await downloaded();
    const path = "lyrica/huggingface/org/repo/config.json";
    await d.remove(path);
    expect(existsSync(join(models, "lyrica/huggingface/org/repo/config.json"))).toBe(false);
    expect(d.record().map((r) => r.path)).toEqual(["lyrica/huggingface/org/repo/model-Q4_K_M.gguf"]);
  });

  it("refuses paths outside lyrica/, through .. or a symlink", async () => {
    const { d, models } = await downloaded();
    writeFileSync(join(models, "lmstudio.gguf"), "theirs");
    await expect(d.remove("lmstudio.gguf")).rejects.toThrow("outside the host's downloads");
    await expect(d.remove("lyrica/../lmstudio.gguf")).rejects.toThrow("outside the host's downloads");
    mkdirSync(join(models, "elsewhere"));
    writeFileSync(join(models, "elsewhere/model-Q4_K_M.gguf"), "theirs");
    symlinkSync(join(models, "elsewhere"), join(models, "lyrica/linked"));
    await expect(d.remove("lyrica/linked/model-Q4_K_M.gguf")).rejects.toThrow("outside the host's downloads");
    expect(readFileSync(join(models, "elsewhere/model-Q4_K_M.gguf"), "utf8")).toBe("theirs");
  });

  it("deletes a file put there by hand, and a downloaded file that changed since, without reading either", async () => {
    const { d, models } = await downloaded();
    writeFileSync(join(models, "lyrica/by-hand.gguf"), "mine");
    await d.remove("lyrica/by-hand.gguf");
    expect(existsSync(join(models, "lyrica/by-hand.gguf"))).toBe(false);
    const path = join(models, "lyrica/huggingface/org/repo/model-Q4_K_M.gguf");
    writeFileSync(path, "changed");
    await d.remove("lyrica/huggingface/org/repo/model-Q4_K_M.gguf");
    expect(existsSync(path)).toBe(false);
    expect(d.record().map((r) => r.path)).toEqual(["lyrica/huggingface/org/repo/config.json"]);
  });
});

describe("models folders", () => {
  /** A main folder and two extras, the second's drive not mounted (no marker); free bytes per folder. */
  function folders(hub: { base: string; ca: string }, free: Record<string, number>) {
    const root = mkdtempSync(join(tmpdir(), "lyrica-fetch-folders-"));
    const data = mkdtempSync(join(tmpdir(), "lyrica-fetch-data-"));
    for (const d of ["main", "extra/1/lyrica", "extra/2/lyrica"]) mkdirSync(join(root, d), { recursive: true });
    writeFileSync(join(root, "extra/1/lyrica", MARKER), "/mnt/nvme2/models\n");
    const set = foldersFromEnv({ MODELS_DIR: join(root, "main"), MODELS_EXTRA: "nvme2=/mnt/nvme2/models:nvme3=/mnt/nvme3/models" }, join(root, "extra"));
    const net = new Net({ allowed: (a) => a === "127.0.0.1" || a === "::1", ca: hub.ca });
    const make = () => new Downloader({ models: join(root, "main"), folders: set, data, net, hubs: { huggingface: huggingFace(net, hub.base), modelscope: modelScope(net, hub.base), civitai: civitai(net, hub.base) }, log: () => {}, free: (dir) => free[dir.slice(root.length + 1)] ?? 0, retryDelays: [10] });
    return { root, data, make, d: make() };
  }

  it("downloads into the folder with the most free space, or the one named, and deletes it there", async () => {
    const hub = await fakeHub();
    const { root, d } = folders(hub, { main: 10 * 1024 ** 3, "extra/1": 50 * 1024 ** 3 });
    const [named] = await d.request({ source: "huggingface", repo: "org/repo", files: ["config.json"], folder: "Main" });
    await settle(d);
    expect(d.shown(d.get(named!.id)!)).not.toHaveProperty("folder");
    expect(existsSync(join(root, "main/lyrica/huggingface/org/repo/config.json"))).toBe(true);

    const [gguf] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    await settle(d);
    expect(existsSync(join(root, "extra/1/lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toBe(true);
    expect(d.shown(d.get(gguf!.id)!)).toMatchObject({ state: "done", folder: "nvme2" });
    expect(d.record().map((r) => r.root)).toEqual([undefined, "/mnt/nvme2/models"]);

    // The same path in another folder would be a duplicate.
    await expect(d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"], folder: "Main" })).rejects.toThrow("is already in nvme2");
    await d.remove("lyrica/huggingface/org/repo/model-Q4_K_M.gguf");
    expect(existsSync(join(root, "extra/1/lyrica/huggingface/org/repo/model-Q4_K_M.gguf"))).toBe(false);
  });

  it("downloads a recorded file again once it is gone, but not while its drive is only unmounted", async () => {
    const hub = await fakeHub();
    const { d, models, make } = setup(hub);
    const file = { source: "huggingface" as const, repo: "org/repo", files: ["model-Q4_K_M.gguf"] };
    const present = async (x: Downloader) => (await x.listRepo("huggingface", "org/repo", undefined)).files.find((f) => f.path === "model-Q4_K_M.gguf")!.present;
    const extra = mkdtempSync(join(tmpdir(), "lyrica-fetch-extra-"));
    mkdirSync(join(extra, "lyrica"));
    writeFileSync(join(extra, "lyrica", MARKER), extra);
    const both = new Folders([{ name: "Main", dir: models, hostPath: models }, { name: "nvme2", dir: extra, hostPath: extra }]);
    const two = make({ folders: both });
    const [x] = await two.request({ ...file, folder: "nvme2" });
    await settle(two);
    expect(await present(two)).toBe(true);
    // Its drive is away: the file still counts, and nothing is fetched in its place.
    renameSync(join(extra, "lyrica"), join(extra, "away"));
    expect(await present(two)).toBe(true);
    await expect(two.request(file)).rejects.toThrow("isn't mounted");
    // The folder is no longer one of this host's.
    const one = make();
    expect(await present(one)).toBe(false);
    await one.request(file);
    await settle(one);
    expect(one.list()[0]).toMatchObject({ state: "done" });
    unlinkSync(join(models, x!.path));
    expect(await present(one)).toBe(false);
    void d;
  });

  it("never writes into a folder whose drive isn't mounted, or one that doesn't exist", async () => {
    const hub = await fakeHub();
    const { d } = folders(hub, { main: 10 * 1024 ** 3, "extra/2": 900 * 1024 ** 3 });
    await expect(d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"], folder: "nvme3" })).rejects.toThrow("isn't mounted");
    await expect(d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"], folder: "nvme9" })).rejects.toThrow("no models folder named nvme9");
    // nvme3 reports the most space, but isn't mounted: the download goes elsewhere.
    const [made] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"] });
    expect(made!.root).toBeUndefined();
    await settle(d);
  });

  it("fails only the download whose drive is gone when it starts again", async () => {
    const hub = await fakeHub();
    const { root, data, d, make } = folders(hub, { main: 10 * 1024 ** 3, "extra/1": 50 * 1024 ** 3 });
    const [gguf] = await d.request({ source: "huggingface", repo: "org/repo", files: ["model-Q4_K_M.gguf"], folder: "nvme2" });
    const [config] = await d.request({ source: "huggingface", repo: "org/repo", files: ["config.json"], folder: "Main" });
    await settle(d);
    // As it was with both under way, and the drive not mounted since.
    writeFileSync(join(data, "record.json"), "[]");
    writeFileSync(join(data, "downloads.json"), JSON.stringify([gguf, config].map((x) => ({ ...d.get(x!.id), state: "downloading", received: 0, finishedAt: null }))));
    unlinkSync(join(root, "extra/1/lyrica", MARKER));
    const again = make();
    again.start();
    await settle(again);
    expect(again.get(gguf!.id)).toMatchObject({ state: "failed", error: "The models folder nvme2 isn't mounted." });
    expect(again.get(config!.id)).toMatchObject({ state: "done" });
  });
});
