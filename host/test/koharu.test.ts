import http from "node:http";
import type { AddressInfo } from "node:net";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { isKoharuFolder, Koharu, KOHARU_FILES, koharuModel, koharuStarter, MANGA_OCR_AR_FILES } from "../src/koharu.ts";
import { Runtime } from "../src/runtime.ts";
import { Scheduler } from "../src/scheduler.ts";
import { defaultGpu, validate, type GpuSettings } from "../src/placement.ts";
import type { Gpu } from "../src/gpus.ts";
import { FakeGpus, GIB, PNG } from "./fakes.ts";
import { call, lyrica, pair, startHost } from "./helpers.ts";

const dirs: string[] = [];
const open: { close(): unknown }[] = [];
afterEach(async () => {
  for (const o of open.splice(0)) await o.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

/** A models folder with Headless Koharu's files at their sizes (sparse: no bytes are written), all or some. */
function folder(files = KOHARU_FILES) {
  const root = mkdtempSync(join(tmpdir(), "koharu-")); dirs.push(root);
  for (const f of files) {
    const path = join(root, "lyrica/huggingface", f.repo, f.file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, "");
    truncateSync(path, f.size);
  }
  return root;
}

describe("Headless Koharu in the library (docs/briefs/headless-koharu.md)", () => {
  it("is one model once every pinned file is here at its size, and its folders are no models of their own", () => {
    expect(koharuModel(folder(KOHARU_FILES.slice(1)))).toBeNull();
    const root = folder();
    expect(koharuModel(root)).toMatchObject({ id: "koharu", kind: "translate", server: "koharu", size: KOHARU_FILES.reduce((n, f) => n + f.size, 0) });
    truncateSync(join(root, "lyrica/huggingface", KOHARU_FILES[0]!.repo, KOHARU_FILES[0]!.file), 1);
    expect(koharuModel(root)).toBeNull();
    expect(isKoharuFolder("lyrica/huggingface/mayocream/lama-manga")).toBe(true);
    expect(isKoharuFolder("lyrica/huggingface/Qwen/Qwen3-8B")).toBe(false);
  });

  it("is a starter with a part per repository, each present once all its files are", () => {
    const missing = KOHARU_FILES.find((f) => f.repo === "JustANormalTinkerer/hayai-ocr-v2.7-supernova" && f.file === "tokenizer.json")!;
    const s = koharuStarter(folder(KOHARU_FILES.filter((f) => f !== missing)));
    expect(s).toMatchObject({ id: "headless-koharu", family: "Translation", does: ["translate"] });
    expect(s.parts.map((p) => [p.role, p.present])).toEqual([["detector", true], ["reader", false], ["clean-up", true], ["picture detector", true], ["picture clean-up", true], ["font detection", true], ["fonts", true]]);
    expect(s.parts.reduce((n, p) => n + p.size, 0)).toBe(KOHARU_FILES.reduce((n, f) => n + f.size, 0));
  });

  it("is placed on one GPU that allows images, never split", () => {
    const m = koharuModel(folder())!;
    const gpus: Gpu[] = [0, 1].map((index) => ({ index, name: "RTX 3090", vendor: "nvidia", total: 24 * GIB, used: GIB }));
    const all = (i: number): GpuSettings => (void i, defaultGpu());
    expect(validate(m, { placement: { mode: "gpus", gpus: [1] } }, gpus, all).placement).toEqual({ mode: "gpus", gpus: [1] });
    expect(() => validate(m, { placement: { mode: "gpus", gpus: [0, 1] } }, gpus, all)).toThrow(/one GPU/);
    expect(() => validate(m, { placement: { mode: "auto" }, contextLength: 4096 }, gpus, all)).toThrow(/placement and styles only/);
    // Style detection: off unless set, a boolean, and Headless Koharu's alone.
    expect(validate(m, { placement: { mode: "auto" }, styles: true }, gpus, all)).toEqual({ placement: { mode: "auto" }, styles: true });
    expect(() => validate(m, { placement: { mode: "auto" }, styles: "yes" }, gpus, all)).toThrow("styles is true or false.");
  });
});

describe("the Headless Koharu server through the host", () => {
  it("notices a server that restarted without its device, and loads it again on the next read", async () => {
    // A fake server: /load takes a device, and a restart (as Docker's) forgets it.
    let device: number | null | undefined, loads = 0;
    const urls: string[] = [];
    const server = http.createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        const answer = (status: number, body: unknown) => res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
        if (req.url === "/health") return answer(200, {});
        if (req.url === "/load") return (loads++, (device = 0), answer(200, {}));
        urls.push(req.url!);
        if (req.url!.startsWith("/read")) return device === undefined ? answer(503, { error: "Headless Koharu isn't loaded" }) : answer(200, { scan: "s", lines: [] });
        if (req.url === "/letter") return res.writeHead(200, { "content-type": "image/png", "koharu-lettered": '[{"line":1,"size":14,"fit":"shrink","overflows":false}]' }).end(PNG);
        answer(404, {});
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    open.push({ close: () => new Promise((r) => server.close(r)) });
    const models = folder();
    const h = await startHost({ log: () => {}, modelsDir: models });
    open.push(h.host);
    const gpus = new FakeGpus([24]);
    const koharu = new Koharu({ url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` });
    const scheduler = new Scheduler({ monitor: gpus, backends: { llamacpp: koharu, vllm: koharu, koharu }, state: h.host.state, log: () => {} });
    h.host.runtime = new Runtime({ scheduler, modelsDir: models, state: h.host.state, log: () => {} });
    await h.host.runtime.start();
    const me = lyrica();
    const code: string = await new Promise((resolve) => {
      http.request({ host: "127.0.0.1", port: h.local, path: "/dashboard/pairing", method: "POST", headers: { host: "127.0.0.1:7236" } }, (res) => {
        let d = "";
        res.on("data", (c) => (d += c));
        res.on("end", () => resolve(JSON.parse(d).code));
      }).end();
    });
    const pinned = await pair(h.tls, me, code);
    const read = (as: unknown = "comic") => call({ port: h.tls, path: "/host/v1/koharu/read", identity: me, pinned, body: { image: PNG.toString("base64"), as } });

    expect((await read()).status).toBe(200);
    expect(loads).toBe(1);
    device = undefined; // the container restarted
    const lost = await read();
    expect(lost.status).toBe(503);
    expect(lost.body.error.message).toBe("The Headless Koharu server restarted and lost its scans; try again.");
    expect(scheduler.placement("koharu")).toBeNull();
    expect((await read()).status).toBe(200);
    expect(loads).toBe(2);
    // Style detection is off unless the model's setting turns it on.
    expect(urls.filter((u) => u.startsWith("/read"))).toEqual(["/read?as=comic", "/read?as=comic", "/read?as=comic"]);
    const model = h.host.runtime.models.find((x) => x.id === "koharu")!;
    // Saved as any model's settings are, and read back.
    const put = await call({ port: h.tls, path: "/host/v1/models/settings", method: "PUT", identity: me, pinned, body: { model: "koharu", settings: { placement: { mode: "auto" }, styles: true } } });
    expect(put.status).toBe(200);
    expect((await call({ port: h.tls, path: "/host/v1/models/settings?model=koharu", identity: me, pinned })).body.settings).toEqual({ placement: { mode: "auto" }, styles: true });
    expect(scheduler.settings(model)).toMatchObject({ styles: true });
    await read();
    expect(urls.at(-1)).toBe("/read?as=comic&style=true");
    // A picture other than a comic: its lines come back for the caller to read; it says which it is.
    await read("picture");
    expect(urls.at(-1)).toBe("/read?as=picture&style=true");
    expect((await call({ port: h.tls, path: "/host/v1/koharu/read", identity: me, pinned, body: { image: PNG.toString("base64") } })).status).toBe(400);
    expect((await read("photo")).body.error.message).toBe("as is comic or picture.");
    // A letter's line may set its size and fit; the answer says how each line fit.
    const letter = (line: Record<string, unknown>) => call({ port: h.tls, path: "/host/v1/koharu/letter", identity: me, pinned, body: { scan: "0".repeat(36), lines: [{ line: 1, to: "Hi", ...line }] } });
    const lettered = await letter({ size: 14, fit: "shrink" });
    expect(lettered.status).toBe(200);
    expect(lettered.headers["koharu-lettered"]).toBe('[{"line":1,"size":14,"fit":"shrink","overflows":false}]');
    expect((await letter({ size: 2 })).body.error.message).toBe("size is the line's size in pixels, 4 to 400.");
    expect((await letter({ fit: "best" })).body.error.message).toBe("fit is shrink or none.");
  });
});

describe("Headless Koharu's pinned files", () => {
  // The server opens only the files its runtime pins (host/koharu/runtime/src/models.rs), so one the host downloads
  // that the runtime doesn't pin fails at its first use: Helvetica Neue did, on Lunasa.
  it("are the files the host downloads, by repository, revision, name and SHA-256", () => {
    const rust = readFileSync(fileURLToPath(new URL("../koharu/runtime/src/models.rs", import.meta.url)), "utf8");
    const pinned = [...rust.matchAll(/^\s*\("([^"]+)", "([0-9a-f]{40})", "([^"]+)", "([0-9a-f]{64})"\),$/gm)].map((m) => `${m[1]}@${m[2]} ${m[3]} ${m[4]}`);
    expect(pinned.length).toBeGreaterThan(10);
    expect(pinned.sort()).toEqual([...KOHARU_FILES, ...MANGA_OCR_AR_FILES].map((f) => `${f.repo}@${f.revision} ${f.file} ${f.sha256}`).sort());
  });
});
