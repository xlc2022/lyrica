// Fake GPUs and model servers, so host-api runs without a GPU.
import { createHash } from "node:crypto";
import http from "node:http";
import { existsSync, readFileSync } from "node:fs";
import https from "node:https";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import type { Backend, Measured } from "../src/backends.ts";
import { HostError } from "../src/http.ts";
import type { Gpu, GpuMonitor } from "../src/gpus.ts";
import { makeIdentity } from "../src/identity.ts";
import type { TextModel } from "../src/library.ts";
import type { ModelSettings, Option } from "../src/placement.ts";

export const GIB = 1024 ** 3;

/** GPUs whose used memory is a baseline plus what the fake backend loaded on each. */
export class FakeGpus implements GpuMonitor {
  readonly gpus: Gpu[];
  readonly loaded = new Map<string, Record<number, number>>();

  constructor(totals: number[], baseline = GIB, names?: string[]) {
    this.gpus = totals.map((t, index) => ({ index, name: names?.[index] ?? `Fake GPU ${index}`, vendor: "nvidia", total: t * GIB, used: baseline }));
  }

  async read(): Promise<Gpu[]> {
    return this.gpus.map((g) => ({ ...g, used: g.used + [...this.loaded.values()].reduce((n, l) => n + (l[g.index] ?? 0), 0) }));
  }

  /** The GPUs a model is on. */
  on(id: string): number[] {
    return Object.keys(this.loaded.get(id) ?? {}).map(Number);
  }
}

/** A backend that "loads" a model by taking what its placement expects on each of its GPUs. */
export class FakeBackend implements Backend {
  readonly calls: string[] = [];
  readonly gpus: FakeGpus;
  loadMs = 0;
  /** What a load takes on each of its GPUs, when it isn't what was expected. */
  takes?: number;
  slept = false;

  constructor(gpus: FakeGpus) {
    this.gpus = gpus;
  }

  readonly placements = new Map<string, Option>();
  /** The server's own measurement of a placement, when set: what each GPU needs, and how much of it isn't weights. */
  measurements?: (model: TextModel, at: Option, settings: ModelSettings) => Record<number, Measured> | null;
  forgotten: string[] = [];

  async measure(model: TextModel, at: Option, settings: ModelSettings) {
    if (!this.measurements) return null;
    this.calls.push(`measure ${model.id}@${at.gpus.join("+")}`);
    return this.measurements(model, at, settings);
  }
  forget(model: TextModel) {
    this.forgotten.push(model.id);
  }

  /** Whether a load stops when its signal aborts, as llama.cpp and vLLM do; ComfyUI's finishes. */
  stoppable = true;

  async load(model: TextModel, at: Option, _s?: unknown, _p?: unknown, signal?: AbortSignal): Promise<void> {
    this.calls.push(`load ${model.id}@${at.gpus.join("+")}`);
    await new Promise<void>((ok, fail) => {
      const t = setTimeout(ok, this.loadMs);
      if (this.stoppable) signal?.addEventListener("abort", () => {
        clearTimeout(t);
        this.calls.push(`stopped ${model.id}`);
        fail(new HostError(409, "load_cancelled", "The model's load was cancelled."));
      });
    });
    this.placements.set(model.id, at);
    this.gpus.loaded.set(model.id, this.takes === undefined ? { ...at.need } : Object.fromEntries(at.gpus.map((g) => [g, this.takes!])));
  }
  async unload(model: TextModel, _release?: boolean) {
    this.calls.push(`unload ${model.id}`);
    this.gpus.loaded.delete(model.id);
  }
  url() {
    return "http://fake";
  }
  async reset() {
    for (const id of [...this.gpus.loaded.keys()]) this.gpus.loaded.delete(id);
  }
  async sleep() {
    this.slept = true;
  }
  async wake() {
    this.slept = false;
  }
}

export function textModel(id: string, gb: number, over: Partial<TextModel> = {}): TextModel {
  return {
    id,
    kind: "chat",
    server: "llamacpp",
    format: "gguf",
    size: gb * GIB,
    identity: { basename: id, sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: true, vision: false, embedding: false, reasoning: null },
    contextLength: 8192,
    kvPerToken: null,
    mmproj: null,
    remoteCode: false,
    ...over,
  };
}

/**
 * A fake llama.cpp router: presets from the shared folder, /models, load and
 * unload, and chat completions that echo the last message.
 */
export async function fakeLlamaRouter(loadState = "loaded", opts: { serving?: string } = {}) {
  const status = new Map<string, string>();
  // A model's measurement as the router reports it (`memory` on GET /models): one a test sets, else, with `serving`, a small one.
  const memory = new Map<string, { status: string; min?: unknown }>();
  // Each chat request's body, as the router got it.
  const chats: Record<string, unknown>[] = [];
  // Each slot erase, as "<model> <slot>".
  const erased: string[] = [];
  let refuseErase = false;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString()) : {};
    const url = new URL(req.url!, "http://x");
    const json = (code: number, b: unknown) => {
      res.writeHead(code, { "content-type": "application/json" });
      res.end(JSON.stringify(b));
    };
    // loadState "crashed": the server exited while loading, as the router reports it.
    if (url.pathname === "/models" && url.searchParams.get("reload") && opts.serving) {
      // As the router does, a reload forgets the measurement of a model whose preset section is gone.
      const ini = existsSync(join(opts.serving, "llamacpp.ini")) ? readFileSync(join(opts.serving, "llamacpp.ini"), "utf8") : "";
      for (const id of [...memory.keys()]) if (!ini.includes(`[${id}]`)) memory.delete(id);
      // As the router does, it measures every section it has no measurement of: a little on each of its devices.
      for (const part of ini.split("\n[").slice(1)) {
        const id = part.slice(0, part.indexOf("]"));
        const devices = /^device = (.*)$/m.exec(part)?.[1]?.split(",") ?? [];
        if (id !== "*" && !memory.has(id)) memory.set(id, { status: "measured", min: { devices: devices.map((name) => ({ kind: "device", name, model: 2 ** 20, context: 2 ** 20, compute: 2 ** 20 })) } });
      }
      return json(200, { data: [] });
    }
    if (url.pathname === "/models") {
      // Every model the router knows of: loaded or loading ones, and ones it has only measured (status "unloaded").
      const ids = new Set([...status.keys(), ...memory.keys()]);
      return json(200, { data: [...ids].map((id) => {
        const value = status.get(id) ?? "unloaded";
        return { id, status: value === "crashed" ? { value: "unloaded", failed: true, exit_code: 134 } : { value }, ...(memory.has(id) ? { memory: memory.get(id) } : {}) };
      }) });
    }
    if (url.pathname === "/models/load") {
      status.set(body.model, loadState);
      return json(200, { success: true });
    }
    if (url.pathname === "/models/unload") {
      status.set(body.model, "unloaded");
      return json(200, { success: true });
    }
    if (url.pathname === "/v1/chat/completions") {
      if (status.get(body.model) !== "loaded") return json(400, { error: { message: "model not loaded" } });
      chats.push(body);
      const text = `echo: ${body.messages.at(-1).content}`;
      // Error paths: a server error that repeats the prompt, and a stream cut off half way.
      if (text.includes("FAIL")) return json(500, { error: { message: `failed on: ${text}` } });
      if (text.includes("BREAK") || text.includes("HOLD")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: text } }] })}\n\n`);
        if (text.includes("HOLD")) return; // the client will cancel
        return void setTimeout(() => res.socket?.destroy(), 5);
      }
      // As llama.cpp answers: standard usage with a cached count, and its own timings, which show a reused prefix.
      const usage = { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10, prompt_tokens_details: { cached_tokens: 5 } };
      const timings = { cache_n: 5, prompt_n: 2, prompt_ms: 1.5, predicted_n: 3 };
      if (!body.stream) return json(200, { choices: [{ message: { role: "assistant", content: text } }], usage, timings });
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const word of text.split(" ")) res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: word + " " } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [], usage, timings })}\n\n`);
      return res.end("data: [DONE]\n\n");
    }
    const slot = /^\/slots\/(\d+)$/.exec(url.pathname);
    if (slot && url.searchParams.get("action") === "erase") {
      if (status.get(body.model) !== "loaded" || refuseErase) return json(400, { error: { message: "model not loaded" } });
      erased.push(`${body.model} ${slot[1]}`);
      return json(200, { id_slot: Number(slot[1]), n_erased: 7 });
    }
    if (url.pathname === "/v1/embeddings") return json(200, { data: [{ embedding: [0.1, 0.2] }], usage: { prompt_tokens: 2, total_tokens: 2 } });
    json(404, {});
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { server, status, memory, chats, erased, refuseErase: (on: boolean) => void (refuseErase = on), url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}

export const TOKEN = "hf_marker_token_8812";
export const sha256 = (b: Buffer) => createHash("sha256").update(b).digest("hex");
const gitSha1 = (b: Buffer) => createHash("sha1").update(`blob ${b.length}\0`).update(b).digest("hex");

/** A fake Hugging Face over HTTPS on localhost. */
/**
 * opts.readme: org/repo's README.md (a model card); opts.base: an org/base
 * repository (revision def456) with its own config.json and README.md, for
 * a card that names its base model.
 */
export async function fakeHub(opts: { lie?: boolean; redirectTo?: string; gated?: boolean; masked?: boolean; oversend?: boolean; readme?: string; base?: { config: string; readme: string }; drops?: number; down?: boolean; trickles?: number } = {}) {
  // drops: that many file transfers are cut off after 100 kB; down: every file answers 503;
  // masked: gated as Hugging Face does it, the listing public with its checksums starred out and only the files refused;
  // trickles: that many send 100 kB, then 10 bytes every 50 ms and never finish.
  let drops = opts.drops ?? 0;
  let trickles = opts.trickles ?? 0;
  const id = makeIdentity("hub", ["localhost"]);
  const files: Record<string, Buffer> = {
    "model-Q4_K_M.gguf": Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(299_996, 7)]),
    "fake.gguf": Buffer.alloc(1000, 7),
    "nosize.gguf": Buffer.concat([Buffer.from("GGUF"), Buffer.alloc(996, 7)]),
    "config.json": Buffer.from('{"architectures":["X"]}'),
    "pytorch_model.bin": Buffer.alloc(10, 1),
    // A voice model: ONNX starts with its IR version; voices are plain float32.
    "onnx/model.onnx": Buffer.concat([Buffer.from([0x08, 0x08]), Buffer.alloc(998, 7)]),
    "fake.onnx": Buffer.alloc(1000, 7),
    "voices/af_heart.bin": Buffer.alloc(1024, 0),
    "voices/zf_pickled.bin": Buffer.concat([Buffer.from([0x80, 0x04]), Buffer.alloc(1022, 0)]),
    // whisper.cpp's ggml format starts with its magic, 0x67676d6c little-endian.
    "ggml-tiny.bin": Buffer.concat([Buffer.from("lmgg", "latin1"), Buffer.alloc(996, 7)]),
    "ggml-pickled.bin": Buffer.concat([Buffer.from([0x80, 0x04]), Buffer.alloc(998, 7)]),
    ...(opts.readme !== undefined ? { "README.md": Buffer.from(opts.readme) } : {}),
  };
  const base: Record<string, Buffer> = opts.base ? { "config.json": Buffer.from(opts.base.config), "README.md": Buffer.from(opts.base.readme) } : {};
  const seen: string[] = [];
  // The ETag its files carry, when set.
  const hub: { etag?: string | undefined } = {};
  const server = https.createServer({ key: id.key, cert: id.cert }, (req, res) => {
    seen.push(req.headers.authorization ?? "");
    const url = new URL(req.url!, "https://localhost");
    if ((opts.gated || (opts.masked && url.pathname.includes("/resolve/"))) && req.headers.authorization !== `Bearer ${TOKEN}`) return void res.writeHead(401).end();
    const json = (v: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(v));
    // Civitai: model 42, its version 7 with one file, downloaded through a redirect to its storage.
    if (url.pathname === "/api/v1/models/42") {
      const enc = civitaiFile();
      return json({ id: 42, modelVersions: [{ id: 7, files: [
        { name: "enc.safetensors", sizeKB: enc.length / 1024, hashes: { SHA256: (opts.lie ? "0".repeat(64) : sha256(enc)).toUpperCase() }, downloadUrl: `https://${req.headers.host}/api/download/models/7?type=Model` },
        { name: "elsewhere.safetensors", sizeKB: 1, hashes: {}, downloadUrl: "https://example.com/elsewhere.safetensors" },
      ] }] });
    }
    if (url.pathname === "/api/download/models/7") return void res.writeHead(307, { location: "/storage/enc.safetensors" }).end();
    if (url.pathname === "/storage/enc.safetensors") {
      const enc = civitaiFile();
      return void res.writeHead(200, { "content-length": enc.length }).end(enc);
    }
    if (url.pathname === "/api/models/org/repo/revision/main" || url.pathname === "/api/models/org/repo/revision/abc123") return json({ sha: "abc123", gated: opts.gated || opts.masked ? "auto" : false, cardData: { base_model: "org/base", base_model_relation: "quantized" } });
    if (opts.base && url.pathname === "/api/models/org/base/revision/main") return json({ sha: "def456", gated: false, cardData: {} });
    if (opts.base && url.pathname === "/api/models/org/base/tree/def456") return json(Object.entries(base).map(([path, b]) => ({ type: "file", path, size: b.length, oid: gitSha1(b) })));
    const fromBase = url.pathname.match(/^\/org\/base\/resolve\/def456\/(.+)$/);
    if (fromBase && base[fromBase[1]!]) return void res.writeHead(200, { "content-length": base[fromBase[1]!]!.length }).end(base[fromBase[1]!]);
    if (url.pathname === "/api/models/org/repo/tree/abc123") {
      const all = Object.entries(files).map(([path, b]) =>
        path.endsWith(".json") || path.endsWith(".md") ? { type: "file", path, size: b.length, oid: gitSha1(b) } : { type: "file", path, size: b.length, oid: "x", lfs: { oid: opts.masked && req.headers.authorization !== `Bearer ${TOKEN}` ? "*".repeat(64) : opts.lie ? "0".repeat(64) : sha256(b), size: b.length } });
      // In pages of 4, as Hugging Face pages its trees (of 1,000), each naming the next in a Link header.
      const from = Number(url.searchParams.get("cursor") ?? 0), more = from + 4 < all.length;
      const link = more ? { link: `<https://${req.headers.host}/api/models/org/repo/tree/abc123?recursive=true&limit=4&cursor=${from + 4}>; rel="next"` } : {};
      return void res.writeHead(200, { "content-type": "application/json", ...link }).end(JSON.stringify(all.slice(from, from + 4)));
    }
    const file = url.pathname.match(/^\/org\/repo\/resolve\/abc123\/(.+)$/);
    if (file && opts.redirectTo) return void res.writeHead(302, { location: opts.redirectTo }).end();
    const body = file ? files[decodeURIComponent(file[1]!)] : undefined;
    if (!body) return void res.writeHead(404).end();
    // A link served without its size.
    if (url.pathname.endsWith("/nosize.gguf")) {
      res.writeHead(200, { "transfer-encoding": "chunked" });
      return void res.end(body);
    }
    if (opts.oversend) {
      // Says one size, sends more.
      res.writeHead(200);
      return void res.end(Buffer.concat([body, Buffer.alloc(5000, 1)]));
    }
    if (opts.down) return void res.writeHead(503).end();
    const asked = req.headers["if-range"];
    const range = asked === undefined || asked === hub.etag ? req.headers.range?.match(/^bytes=(\d+)-$/) : null;
    const from = range ? Number(range[1]) : 0;
    if (range && from >= body.length) return void res.writeHead(416).end();
    if (hub.etag) res.setHeader("etag", hub.etag);
    if (range) res.setHeader("content-range", `bytes ${from}-${body.length - 1}/${body.length}`);
    if (drops > 0 && body.length - from > 100_000) {
      drops--;
      res.writeHead(range ? 206 : 200, { "content-length": body.length - from });
      res.write(body.subarray(from, from + 100_000));
      return void setTimeout(() => res.socket?.destroy(), 20);
    }
    if (trickles > 0 && body.length - from > 100_000) {
      trickles--;
      res.writeHead(range ? 206 : 200, { "content-length": body.length - from });
      res.write(body.subarray(from, from + 100_000));
      let at = from + 100_000;
      const drip = setInterval(() => void res.write(body.subarray(at, (at += 10))), 50);
      return void res.on("close", () => clearInterval(drip));
    }
    if (range) {
      res.writeHead(206, { "content-length": body.length - from });
      return void res.end(body.subarray(from));
    }
    res.writeHead(200, { "content-length": body.length });
    res.end(body);
  });
  await new Promise<void>((r) => server.listen(0, r));
  const close = () => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); });
  return Object.assign(hub, { base: `https://localhost:${(server.address() as AddressInfo).port}`, files, seen, ca: id.cert, close });
}


/** The fake Civitai model's one file: a safetensors header and some weights. */
export const civitaiFile = () => Buffer.concat([safetensors({ "w": { dtype: "F16", shape: [4] } }), Buffer.alloc(8, 1)]);

/** A safetensors file with just a header: tensor names, types and shapes. */
export function safetensors(tensors: Record<string, { dtype?: string; shape?: number[] }>, metadata?: Record<string, string>): Buffer {
  const header: Record<string, unknown> = metadata ? { __metadata__: metadata } : {};
  for (const [name, t] of Object.entries(tensors)) header[name] = { dtype: t.dtype ?? "BF16", shape: t.shape ?? [1], data_offsets: [0, 0] };
  const json = Buffer.from(JSON.stringify(header));
  const len = Buffer.alloc(8);
  len.writeBigUInt64LE(BigInt(json.length));
  return Buffer.concat([len, json]);
}

/** A 1×1 PNG. */
export const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
/** Bytes standing in for an MP4 clip: the host passes them on without reading them. */
export const MP4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from("ftypisom"), Buffer.alloc(12, 1)]);

/**
 * A fake ComfyUI: /upload/image, /prompt, /history, /free, and a websocket
 * that sends one PNG per batch item and then "executing" with node null.
 * `pieces`: a clip comes in two messages, as the save node sends a long one.
 */
export async function fakeComfy(o: { hang?: boolean; slow?: number; hold?: () => Promise<void>; pieces?: boolean; port?: number; objectInfo?: Record<string, unknown>; refuse?: (prompt: Record<string, unknown>) => object } = {}) {
  const { createHash } = await import("node:crypto");
  const seen = { uploads: [] as string[], uploadBodies: [] as Buffer[], prompts: [] as any[], historyCleared: 0, freed: 0, interrupted: [] as string[], deleted: [] as string[], ids: [] as string[] };
  const sockets = new Map<string, import("node:net").Socket>();
  const frame = (op: number, data: Buffer) => {
    const head = data.length < 126 ? Buffer.from([0x80 | op, data.length]) : Buffer.from([0x80 | op, 126, data.length >> 8, data.length & 0xff]);
    return Buffer.concat([head, data]);
  };
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks);
    const url = new URL(req.url!, "http://x");
    if (url.pathname === "/upload/image") {
      const name = body.toString("latin1").match(/filename="([^"]+)"/)?.[1] ?? "x.png";
      seen.uploads.push(name);
      seen.uploadBodies.push(body);
      return res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ name }));
    }
    if (url.pathname === "/history") {
      if (JSON.parse(body.toString()).clear) seen.historyCleared++;
      return res.writeHead(200).end();
    }
    if (url.pathname === "/interrupt") {
      seen.interrupted.push(JSON.parse(body.toString()).prompt_id);
      return res.writeHead(200).end();
    }
    if (url.pathname === "/queue") {
      seen.deleted.push(...JSON.parse(body.toString()).delete);
      return res.writeHead(200).end();
    }
    if (url.pathname === "/system_stats") return res.writeHead(200, { "content-type": "application/json" }).end("{}");
    if (url.pathname === "/object_info") return res.writeHead(o.objectInfo ? 200 : 404, { "content-type": "application/json" }).end(JSON.stringify(o.objectInfo ?? {}));
    if (url.pathname === "/free") {
      seen.freed++;
      return res.writeHead(200).end();
    }
    if (url.pathname === "/prompt") {
      const { prompt, client_id, prompt_id } = JSON.parse(body.toString());
      seen.prompts.push(prompt);
      if (o.refuse) return res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify(o.refuse(prompt)));
      // ComfyUI takes the client's own ID when it sends one.
      const id: string = prompt_id ?? `p${seen.prompts.length}`;
      seen.ids.push(id);
      // `slow`: it checks the workflow for this long before it answers, and queues the job all the same.
      if (o.slow) await new Promise((r) => setTimeout(r, o.slow));
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ prompt_id: id }));
      if (o.hang) return;
      const ws = sockets.get(client_id);
      const latent = Object.values(prompt as Record<string, { class_type: string; inputs: Record<string, unknown> }>).find((n) => /Latent/.test(n.class_type) && ("batch_size" in n.inputs || "amount" in n.inputs));
      const count = Number(latent?.inputs.batch_size ?? latent?.inputs.amount ?? 1);
      // A video workflow gets a poster and then the clip, as SaveVideoWebsocket sends them.
      const video = Object.values(prompt as Record<string, { class_type: string }>).some((n) => n.class_type === "SaveVideoWebsocket");
      const send = (format: number, data: Buffer) => {
        const head = Buffer.alloc(8);
        head.writeUInt32BE(1, 0);
        head.writeUInt32BE(format, 4);
        ws?.write(frame(2, Buffer.concat([head, data])));
      };
      // Each sampler starts and reports its first of two steps; `hold` keeps the job there until the test lets it finish,
      // and the last step comes just before the result, so the sampling took measurable time.
      const samplers = Object.entries(prompt as Record<string, { class_type: string }>).filter(([, n]) => /Sampler/.test(n.class_type)).map(([node]) => node);
      for (const node of samplers) {
        ws?.write(frame(1, Buffer.from(JSON.stringify({ type: "executing", data: { node, prompt_id: id } }))));
        ws?.write(frame(1, Buffer.from(JSON.stringify({ type: "progress", data: { node, value: 1, max: 2, prompt_id: id } }))));
      }
      setTimeout(async () => {
        await o.hold?.();
        for (const node of samplers) ws?.write(frame(1, Buffer.from(JSON.stringify({ type: "progress", data: { node, value: 2, max: 2, prompt_id: id } }))));
        if (video) {
          send(2, PNG);
          if (o.pieces) send(17, MP4.subarray(0, 10));
          send(16, o.pieces ? MP4.subarray(10) : MP4);
        } else for (let i = 0; i < count; i++) send(2, PNG);
        ws?.write(frame(1, Buffer.from(JSON.stringify({ type: "executing", data: { node: null, prompt_id: id } }))));
      }, 5);
      return;
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket) => {
    const key = req.headers["sec-websocket-key"]!;
    const accept = createHash("sha1").update(key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest("base64");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    sockets.set(new URL(req.url!, "http://x").searchParams.get("clientId")!, socket as import("node:net").Socket);
    socket.on("error", () => {});
  });
  await new Promise<void>((r) => server.listen(o.port ?? 0, "127.0.0.1", r));
  const close = () => new Promise<void>((r) => { for (const s of sockets.values()) s.destroy(); server.closeAllConnections(); server.close(() => r()); });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, close };
}

/**
 * stable-diffusion.cpp's sd-server, as host/src/sdcpp.ts uses it, with the
 * part gate.sh plays: it reports whatever attempt host-api asks for in
 * serving/sdcpp.json as started, and `seen.tensor` as the tensor cores' rate.
 * `hang` keeps jobs generating.
 */
export async function fakeSdServer(serving: string, status: string, o: { hang?: boolean } = {}) {
  const { readFileSync, writeFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const seen = { jobs: [] as any[], cancelled: [] as string[], started: [] as string[][], tensor: "throttled" };
  let last = "";
  const gate = setInterval(() => {
    let state: { run?: boolean; attempt?: string; args?: string[] } = {};
    try {
      state = JSON.parse(readFileSync(join(serving, "sdcpp.json"), "utf8"));
    } catch {}
    const key = state.run ? String(state.attempt) : "";
    if (key !== last && state.run) seen.started.push(state.args ?? []);
    last = key;
    writeFileSync(status, JSON.stringify({ ...(state.run ? { attempt: state.attempt } : {}), tensor: seen.tensor }));
  }, 20);
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = Buffer.concat(chunks).toString();
    const url = new URL(req.url!, "http://x");
    const json = (code: number, v: unknown) => res.writeHead(code, { "content-type": "application/json" }).end(JSON.stringify(v));
    if (url.pathname === "/sdcpp/v1/models/status") return json(200, { state: "ready" });
    if (url.pathname === "/sdcpp/v1/img_gen") {
      seen.jobs.push(JSON.parse(body));
      return json(202, { id: `job_${seen.jobs.length}`, status: "queued" });
    }
    const cancel = url.pathname.match(/^\/sdcpp\/v1\/jobs\/([\w-]+)\/cancel$/);
    if (cancel) {
      seen.cancelled.push(cancel[1]!);
      return json(200, {});
    }
    const job = url.pathname.match(/^\/sdcpp\/v1\/jobs\/job_(\d+)$/);
    if (job) {
      const n = seen.jobs[Number(job[1]) - 1]?.batch_count ?? 1;
      if (o.hang) return json(200, { status: "generating", result: null, error: null });
      return json(200, { status: "completed", result: { images: Array.from({ length: n }, (_, i) => ({ index: i, b64_json: PNG.toString("base64") })) }, error: null });
    }
    json(404, { error: "not found" });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    seen,
    close: () => { clearInterval(gate); return new Promise<void>((r) => server.close(() => r())); },
  };
}
