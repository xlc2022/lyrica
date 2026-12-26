// The model servers, driven through their own APIs: llama.cpp's router mode
// (a preset file plus /models/load and /models/unload), and vLLM through a
// small supervisor that starts and stops one server per GPU as a file says.
// Never the Docker socket.
import { modelAt, type ModelsAt } from "./folders.ts";
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { freemem, totalmem } from "node:os";
import { HostError } from "./http.ts";
import type { Gpu } from "./gpus.ts";
import type { TextModel } from "./library.ts";
import type { LogFields, Logger } from "./log.ts";
import { batchOf, concurrentOf, contextOf, ramMost, servedContext, tableInRam, tableOnGpu, hasMayaMtp, kvCacheOf, usesMtp, usesVision, type ModelSettings, type Option } from "./placement.ts";

/** What the server says a model takes on a GPU with a placement: all of it, and the part that isn't weights (cache and compute buffers). */
/**
 * A model's need on one GPU as llama.cpp measures it: all of it, what isn't
 * weights, and of that its cache, beside the cache it keeps on every device
 * and in system RAM together (`cacheAll`).
 */
export interface Measured { bytes: number; extra: number; cache?: number; cacheAll?: number }

export type Calibration = { state: "calibrating" | "failed" } | { state: "complete"; enabled: boolean; withDraft: number; withoutDraft: number };

/** How far a load's reading has got: bytes read from the models disk since it began (uncapped), and the bytes it has to read. */
export interface LoadProgress { read(): number; of: number }

export interface Backend {
  /**
   * Loads the model on the placement's GPUs with its settings, and resolves
   * when it answers. With `progress`, a server that keeps reading is given
   * time; without it, the load has a fixed time. A server that can stop
   * mid-load stops when `signal` aborts (Unload while loading), leaving
   * nothing loaded, and rejects; one that can't finishes and the scheduler
   * unloads it.
   */
  load(model: TextModel, placement: Option, settings: ModelSettings, progress?: LoadProgress, signal?: AbortSignal): Promise<void>;
  /**
   * The server's own measurement of what the model would take on each of the
   * placement's GPUs, before loading it; null when the server doesn't
   * measure before loading. One that measures and can't refuses the load.
   */
  measure?(model: TextModel, placement: Option, settings: ModelSettings, signal?: AbortSignal): Promise<Record<number, Measured> | null>;
  /** Maya's last DSpark measurement, or the one in progress for this load. */
  calibration?(id: string): Calibration | undefined;
  /** Forgets a placement that was measured but won't be loaded. */
  forget?(model: TextModel): void;
  /**
   * Erases what the server keeps of the model's requests: llama.cpp's prompt
   * slots, each once its request ends (its RAM prompt cache stays until newer
   * prompts push it out or the model unloads), or all of vLLM's caches.
   * Answers how many it couldn't erase.
   */
  eraseText?(model: TextModel): Promise<number>;
  /**
   * Unloads the model. With `release`, another server is about to size itself
   * from what is free on these GPUs: resolve only once all of this server's
   * memory there is gone (ComfyUI stops its process at once rather than
   * staying a moment for the next recipe).
   */
  unload(model: TextModel, release?: boolean): Promise<void>;
  /** Base URL for the model's OpenAI-compatible API. */
  url(model: TextModel): string;
  /** Unloads everything; throws if something couldn't be, which then stays counted. */
  reset(): Promise<void>;
}

const unavailable = (what: string) => new HostError(503, "model_unavailable", `${what} didn't answer.`);
/** A load stopped by Unload while it loaded: it and every request waiting on it end with this. */
export const loadCancelled = () => new HostError(409, "load_cancelled", "The model's load was cancelled.");

export function writeAtomic(path: string, text: string): void {
  writeFileSync(`${path}.tmp`, text, { mode: 0o644 });
  renameSync(`${path}.tmp`, path);
}

/** For a question a server answers at once, so one that hangs can't hold a wait past its own limit. */
const answersSoon = () => ({ signal: AbortSignal.timeout(10_000) });

export async function poll(check: () => Promise<boolean>, timeoutMs: number, what: string, intervalMs = 500): Promise<void> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    // A HostError from the check is a definite answer; anything else means "not yet".
    const ok = await check().catch((e) => {
      if (e instanceof HostError) throw e;
      return false;
    });
    if (ok) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw unavailable(what);
}

/**
 * The chat template overrides a server uses, each written once by its hash to
 * templates/<server>/ in the serving folder. `write` returns a template's
 * path; `prune` removes the ones no longer used.
 */
class Templates {
  private readonly dir: string;
  private used = new Set<string>();

  constructor(serving: string, server: string) {
    this.dir = join(serving, "templates", server);
  }

  write(template: string): string {
    const name = `${createHash("sha256").update(template).digest("hex").slice(0, 16)}.jinja`;
    mkdirSync(this.dir, { recursive: true });
    writeAtomic(join(this.dir, name), template);
    this.used.add(name);
    return join(this.dir, name);
  }

  /** Call before writing a server's config; then `done` removes what it didn't use. */
  begin(): void {
    this.used = new Set();
  }

  done(): void {
    let names: string[] = [];
    try {
      names = readdirSync(this.dir);
    } catch {}
    for (const name of names) if (!this.used.has(name)) unlinkSync(join(this.dir, name));
  }
}

export interface LlamaCppOptions {
  url: string; // the router, e.g. http://llamacpp:8080
  serving: string; // folder shared read-only with the router
  models: ModelsAt; // the models folder as the router sees it, or a lookup from ID to path
  device: (gpu: number) => string; // CUDA0, ROCm0, Vulkan0
  loadTimeoutMs?: number;
  /** Longest wait, in ms, for the router to measure a model's memory. */
  measureTimeoutMs?: number;
  /** The machine's memory in bytes, for the prompt cache each loaded model keeps in it. */
  memoryBytes?: number;
  /** Whether a GPU is a CMP 100-210, which reads prompts faster in bigger steps. */
  cmp?: (gpu: number) => boolean;
  /** Where to say that a measurement didn't happen, beside the refusal. */
  log?: Logger;
  /** The GPUs' memory as read now, for the log when a server dies while loading. */
  gpus?: () => Promise<Gpu[]>;
}

/** llama.cpp's own prompt cache in host memory, per loaded model, in MiB. */
const CACHE_RAM_DEFAULT = 8192;
const CACHE_RAM_MOST = 65536;

export class LlamaCpp implements Backend {
  private readonly o: Required<LlamaCppOptions>;
  private readonly placed = new Map<string, { model: TextModel; at: Option; settings: ModelSettings }>();
  private readonly templates: Templates;

  constructor(o: LlamaCppOptions) {
    this.o = { loadTimeoutMs: 10 * 60_000, measureTimeoutMs: 60_000, memoryBytes: totalmem(), cmp: () => false, log: () => {}, gpus: async () => [], ...o };
    this.templates = new Templates(o.serving, "llamacpp");
    this.writePreset();
  }

  get presetPath(): string {
    return join(this.o.serving, "llamacpp.ini");
  }

  /** One section per placed model: its file, GPUs and serving settings. */
  private writePreset(): void {
    // Prompts kept in host memory, so threads taking turns on a model don't each re-read their whole conversation: an eighth of memory, where that is more than llama.cpp's own 8 GiB.
    const cacheRam = Math.min(CACHE_RAM_MOST, Math.floor(this.o.memoryBytes / 8 / 2 ** 20));
    // slot-save-path turns on POST /slots (erase, for a client's forget); the container's /tmp is a tmpfs.
    const lines = ["version = 1", "", "[*]", "jinja = true", "no-webui = true", ...(cacheRam > CACHE_RAM_DEFAULT ? [`cache-ram = ${cacheRam}`] : []), "slot-save-path = /tmp", ""];
    this.templates.begin();
    for (const { model, at, settings: s } of this.placed.values()) {
      lines.push(`[${model.id}]`, `model = ${modelAt(this.o.models, model.id)}`, `device = ${at.gpus.map(this.o.device).join(",")}`);
      if (at.split) lines.push("split-mode = layer", `tensor-split = ${at.split.map((r) => +r.toFixed(3)).join(",")}`);
      else lines.push("split-mode = none");
      lines.push(`c = ${servedContext(model, s)}`);
      // YaRN, as the publisher's card gives it for llama-server.
      if (s.stretch) lines.push("rope-scaling = yarn", `rope-scale = ${s.stretch.factor}`, `yarn-orig-ctx = ${s.stretch.originalContext}`);
      lines.push(`n-gpu-layers = ${at.gpuLayers ?? s.gpuLayers ?? 999}`, `flash-attn = ${s.flashAttention ?? "on"}`);
      // Experts of the first layers kept in system RAM, when the model doesn't fit its GPUs.
      if (at.cpuMoe) lines.push(`n-cpu-moe = ${at.cpuMoe}`);
      // A per-layer embedding table loaded whole onto the model's first GPU: llama.cpp keeps input tensors on the CPU
      // unless a tensor override names a device, and reads this one lazily unless lazy mode is off.
      if (tableOnGpu(model, s)) lines.push("lazy-mode = off", `override-tensor = per_layer_token_embd\\.weight=${this.o.device(at.gpus[0]!)}`);
      // A per-layer embedding table loaded whole into RAM, not mapped from the file, so the page cache can't drop it.
      if (tableInRam(model, s)) lines.push("lazy-mode = off", "load-mode = none");
      // A model larger than system RAM is read straight from disk: mapped, llama.cpp has the kernel pull all of it
      // through a page cache that can't hold it (MAP_POPULATE) before anything reaches the GPUs, for the measurement and again for the load.
      else if (model.size > this.o.memoryBytes) lines.push("load-mode = dio");
      if (s.kvCacheType) lines.push(`cache-type-k = ${s.kvCacheType}`, `cache-type-v = ${s.kvCacheType}`);
      // One cache of the whole context, shared by the requests it serves at once, as the daemon plans.
      const parallel = concurrentOf(model, s);
      if (parallel) lines.push(`parallel = ${parallel}`, "kv-unified = true");
      // A text longer than a step is refused by a model that reads each one whole (server-context.cpp, can_split), and
      // llama.cpp's step is 512 tokens: its steps are as long as its context here, up to 8192.
      const whole = model.readsWhole ? s.batchSize ?? Math.min(servedContext(model, s), 8192) : undefined;
      if (whole ?? s.batchSize) lines.push(`batch-size = ${whole ?? s.batchSize}`);
      // Experts kept in system RAM cross to a GPU once per step of a prompt (llama.cpp computes a step of 32 tokens or
      // more there), so a prompt is read in steps of the whole batch, not llama.cpp's 512: each crossing serves more tokens.
      if (whole) lines.push(`ubatch-size = ${whole}`);
      else if (at.cpuMoe) lines.push(`ubatch-size = ${s.batchSize ?? 2048}`);
      // A CMP reads a prompt about 6% faster in steps of 2048 tokens than in llama.cpp's 512, up to the batch size.
      else if (at.gpus.some(this.o.cmp)) lines.push(`ubatch-size = ${Math.min(s.batchSize ?? 2048, 2048)}`);
      if (s.chatTemplate) lines.push(`chat-template-file = ${this.templates.write(s.chatTemplate)}`);
      if (model.kind === "embedding") lines.push("embeddings = true");
      // No prompt of an embedding model or reranker comes back, so none is kept in host memory.
      if (model.kind === "embedding" || model.kind === "rerank") lines.push("cache-ram = 0");
      if (usesVision(model, s)) lines.push(`mmproj = ${modelAt(this.o.models, model.mmproj!)}`);
      // Meta's command for Muse Glimmer: llama.cpp would cap a picture at 1,024 tokens, a quarter of what it reads.
      if (usesVision(model, s) && model.architecture === "muse-glimmer") lines.push("image-max-tokens = 4096");
      // LoRA adapters with their strengths, in order: a request's `lora` names them by that order.
      if (model.loras?.length) lines.push(`lora-scaled = ${model.loras.map((l) => `${modelAt(this.o.models, l.file)}:${l.strength}`).join(",")}`);
      // Drafting: llama.cpp drafts with the model's MTP layers, or with its MTP or DFlash file.
      if (usesMtp(model, s)) {
        if (model.mtp) lines.push(`model-draft = ${modelAt(this.o.models, model.mtp)}`);
        lines.push(`spec-type = ${model.draftTokens ? "draft-dflash" : "draft-mtp"}`, `spec-draft-n-max = ${s.draftMax ?? model.draftTokens ?? 2}`);
      }
      lines.push("");
    }
    writeAtomic(this.presetPath, lines.join("\n"));
    this.templates.done();
  }
  private async status(id: string): Promise<{ value: string; failed?: boolean; exit_code?: number } | null> {
    const res = await fetch(`${this.o.url}/models`, answersSoon());
    const body = (await res.json()) as { data: { id: string; status: { value: string; failed?: boolean; exit_code?: number } }[] };
    return body.data.find((m) => m.id === id)?.status ?? null;
  }

  /** Models the router has loaded or is loading that this host-api didn't place. */
  private async held(): Promise<string[]> {
    const res = await fetch(`${this.o.url}/models`, answersSoon());
    const body = (await res.json()) as { data: { id: string; status: { value: string } }[] };
    return body.data.filter((m) => m.status.value !== "unloaded" && !this.placed.has(m.id)).map((m) => m.id);
  }

  /** POSTs to the router. A 400 saying the model is already in that state is fine; any other is an error. */
  private async post(path: string, body: unknown): Promise<void> {
    const res = await fetch(`${this.o.url}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => {
      throw unavailable("llama.cpp");
    });
    if (res.ok) return;
    const text = await res.text().catch(() => "");
    if (res.status === 400 && /already (loaded|running)|not (loaded|running)/i.test(text)) return;
    throw new HostError(503, "model_unavailable", res.status === 400 ? "llama.cpp doesn't know this model." : "llama.cpp didn't answer.");
  }

  /**
   * Erases each of the model's slots (`parallel` of them); a busy one is erased by llama.cpp once its request ends.
   * b12973 serves POST /slots/<id> whenever slot-save-path is set (server-context.cpp, post_slots): --no-slots turns
   * off only GET /slots. The router passes the path and query on to the model's server. Answers how many failed.
   */
  async eraseText(model: TextModel): Promise<number> {
    const p = this.placed.get(model.id);
    if (!p) return 0;
    const slots = concurrentOf(model, p.settings) ?? 1;
    // All at once, so a slot whose request runs on doesn't keep the others waiting.
    const erased = await Promise.all(Array.from({ length: slots }, async (_, i) => {
      // autoload=false: a model unloaded meanwhile isn't loaded again only to be erased.
      const res = await fetch(`${this.o.url}/slots/${i}?action=erase&autoload=false`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ model: model.id }) }).catch(() => null);
      await res?.body?.cancel().catch(() => {});
      return !!res?.ok;
    }));
    return erased.filter((ok) => !ok).length;
  }

  /** Makes the router read the preset file again. */
  private async reload(): Promise<void> {
    await fetch(`${this.o.url}/models?reload=1`).catch(() => {
      throw unavailable("llama.cpp");
    });
  }

  /**
   * The router's measurement of the model with this placement (its preset
   * section): a short child reads the GGUF and reports, per device, the
   * weights, cache and compute buffers at the preset's context, allocating
   * nothing. Without one (failed, not done in time, or no figure for a GPU)
   * the load is refused with the reason. The router leaves the vision
   * projector and LoRA adapters out, so they are added on the first GPU, and
   * a separate draft file (MTP or DFlash), which it splits over the GPUs as
   * the model.
   */
  async measure(model: TextModel, at: Option, settings: ModelSettings, signal?: AbortSignal): Promise<Record<number, Measured>> {
    this.placed.set(model.id, { model, at, settings });
    this.writePreset();
    await this.reload();
    type Device = { kind: string; name: string; model: number; context: number; compute: number };
    type Memory = { status: string; min?: { devices: Device[] } | null };
    const end = Date.now() + this.o.measureTimeoutMs;
    let memory: Memory | undefined;
    for (;;) {
      const res = await fetch(`${this.o.url}/models`, answersSoon()).catch(() => null);
      const body = res ? ((await res.json().catch(() => null)) as { data?: { id: string; memory?: Memory }[] } | null) : null;
      memory = body?.data?.find((m) => m.id === model.id)?.memory;
      if (signal?.aborted) throw loadCancelled();
      if (!memory || memory.status === "measured" || memory.status === "failed" || Date.now() > end) break;
      await new Promise((r) => setTimeout(r, 100)); // a small model is measured in well under a second
    }
    // Without one the load is refused with the reason, never planned from the estimate: a load on the estimate hid a
    // stuck router for hours (11/11), so the refusal says what to restart.
    const STUCK = "If every model on this host is refused like this, llama.cpp itself is stuck: restart its container (docker restart lyrica-host-llamacpp-1).";
    const missing = (reason: string): never => {
      this.o.log("not measured", { model: model.id, reason });
      throw new HostError(503, "not_measured", `llama.cpp ${reason}, so the host didn't load it. ${STUCK}`);
    };
    // A measurement that failed says only that the measure child couldn't build the model at this preset: the context
    // or batch, or a router that has stopped measuring at all.
    if (memory?.status === "failed") {
      // The router keeps the record until a reload sees the preset change, so the section goes and the router reads
      // the file again; a later try with the same settings measures afresh instead of reading this failure back.
      this.forget(model);
      await this.reload();
      this.o.log("not measured", { model: model.id, reason: "failed" });
      throw new HostError(503, "not_measured", `llama.cpp couldn't measure this model with a context of ${contextOf(model, settings)} tokens, so the host didn't load it. Lower the context length or the batch size. ${STUCK}`);
    }
    if (memory?.status !== "measured" || !memory.min) return missing(memory ? `was still ${memory.status} measuring this model after ${Math.round(this.o.measureTimeoutMs / 1000)} s` : "gave no measurement of this model");
    const measured: Record<number, Measured> = {};
    // The device rows and the host row share the cache out; the buffer type rows break the same bytes down again.
    const cacheAll = memory.min.devices.filter((x) => x.kind === "device" || x.kind === "host").reduce((sum, x) => sum + x.context, 0);
    for (const g of at.gpus) {
      const d = memory.min.devices.find((x) => x.kind === "device" && x.name === this.o.device(g));
      if (!d) return missing(`gave no figure for ${this.o.device(g)} in its measurement of this model`);
      measured[g] = { bytes: d.model + d.context + d.compute, extra: d.context + d.compute, cache: d.context, cacheAll };
    }
    // llama.cpp's fit leaves LoRA adapters out too (common/fit.cpp): counted on the first GPU, as placement does.
    if (model.loraBytes) {
      const first = at.gpus[0]!;
      measured[first] = { ...measured[first]!, bytes: measured[first]!.bytes + model.loraBytes, extra: measured[first]!.extra + model.loraBytes };
    }
    if (usesVision(model, settings) && model.mmprojSize) {
      const first = at.gpus[0]!;
      const projector = Math.round(model.mmprojSize * 1.1);
      measured[first] = { ...measured[first]!, bytes: measured[first]!.bytes + projector, extra: measured[first]!.extra + projector };
    }
    // The draft takes the model's own tensor split; a tenth more for its cache and buffers, as the projector.
    if (usesMtp(model, settings) && model.mtpSize) {
      const split = at.split ?? at.gpus.map(() => 1);
      const total = split.reduce((a, b) => a + b, 0);
      at.gpus.forEach((g, i) => {
        const draft = Math.round((model.mtpSize! * 1.1 * split[i]!) / total);
        measured[g] = { ...measured[g]!, bytes: measured[g]!.bytes + draft, extra: measured[g]!.extra + draft };
      });
    }
    return measured;
  }

  /**
   * What was left on the GPUs once a server died while loading, beside what the
   * plan gave it there, and the router's other models: llama.cpp's own output
   * is off, so this is what tells memory taken by something else (a server the
   * router lost track of) from a model that didn't fit its plan.
   */
  private async logDied(model: TextModel, at: Option, exitCode: number | undefined): Promise<void> {
    const gib = (n: number) => +(n / 2 ** 30).toFixed(1);
    const gpus = await this.o.gpus().catch(() => [] as Gpu[]);
    const others = await fetch(`${this.o.url}/models`, { signal: AbortSignal.timeout(5_000) })
      .then(async (res) => ((await res.json()) as { data: { id: string; status: { value: string } }[] }).data)
      .then((data) => data.filter((m) => m.id !== model.id && m.status.value !== "unloaded").map((m) => `${m.id} ${m.status.value}`))
      .catch(() => null);
    const fields: LogFields = { model: model.id, exit_code: exitCode ?? null, ram_gib: gib(at.ram ?? 0), others: others === null ? null : others.join(", ") };
    for (const i of at.gpus) {
      const g = gpus.find((x) => x.index === i);
      fields[`gpu${i}`] = `${g ? `${gib(g.used)} of ${gib(g.total)} GiB used` : "not read"}, planned ${gib(at.need[i] ?? 0)} GiB`;
    }
    this.o.log("load died", fields);
  }

  forget(model: TextModel): void {
    if (this.placed.delete(model.id)) this.writePreset();
  }

  async load(model: TextModel, at: Option, settings: ModelSettings, progress?: LoadProgress, signal?: AbortSignal): Promise<void> {
    this.placed.set(model.id, { model, at, settings });
    this.writePreset();
    try {
      await this.reload();
      if (signal?.aborted) throw loadCancelled();
      await this.post("/models/load", { model: model.id });
      // The router marks a server that exited while loading as unloaded with its exit code.
      let failed: { exit_code?: number } | null = null;
      // The time allowed runs from the last time the server read more of the model (a model
      // read whole gets the same time again to finish), so a slow disk isn't a stuck load.
      const limit = this.o.loadTimeoutMs;
      const minutes = Math.round(limit / 60_000);
      const gb = (n: number) => (n / 2 ** 30).toFixed(1);
      let since = Date.now();
      let read = 0;
      for (;;) {
        if (signal?.aborted) throw loadCancelled();
        const s = await this.status(model.id).catch(() => undefined);
        if (s?.value === "loaded") break;
        if (s !== undefined && (!s || s.failed || s.value === "unloaded")) {
          failed = s ?? {};
          break;
        }
        if (progress) {
          const now = Math.min(progress.read(), progress.of);
          if (now > read) {
            read = now;
            since = Date.now();
          }
        }
        if (Date.now() - since > limit) {
          const why = !progress
            ? `llama.cpp was still loading this model after ${minutes} minutes.`
            : read < progress.of
              ? `llama.cpp read ${gb(read)} GB of this model's ${gb(progress.of)} GB, then nothing more for ${minutes} minutes.`
              : `llama.cpp read all ${gb(progress.of)} GB of this model but hadn't finished loading it ${minutes} minutes later.`;
          throw new HostError(503, "model_unavailable", why);
        }
        await new Promise((r) => setTimeout(r, 500));
      }
      if (!failed && (await this.status(model.id))?.value !== "loaded") failed = {};
      if (failed) {
        const { exit_code } = failed as { exit_code?: number };
        await this.logDied(model, at, exit_code);
        throw new HostError(503, "model_unavailable", exit_code ? `llama.cpp's server for this model exited with code ${exit_code} while loading.` : "llama.cpp couldn't load this model.");
      }
    } catch (e) {
      // Leave nothing half-loaded behind: the router stops a server still loading, and a cancelled load waits until it has gone.
      await this.post("/models/unload", { model: model.id }).catch(() => {});
      if (signal?.aborted) await poll(async () => ((await this.status(model.id))?.value ?? "unloaded") === "unloaded", 60_000, "llama.cpp").catch(() => {});
      this.placed.delete(model.id);
      this.writePreset();
      throw e;
    }
  }

  async unload(model: TextModel): Promise<void> {
    await this.post("/models/unload", { model: model.id });
    await poll(async () => (await this.status(model.id))?.value !== "loaded", 60_000, "llama.cpp");
    this.placed.delete(model.id);
    this.writePreset();
  }

  url(): string {
    return this.o.url;
  }

  async reset(): Promise<void> {
    let failed = 0;
    await Promise.all([...this.placed.values()].map(({ model }) => this.unload(model).catch(() => failed++)));
    // What the router still holds that host-api didn't place: models loaded before host-api last restarted.
    await Promise.all((await this.held().catch(() => [])).map((id) => this.post("/models/unload", { model: id })
      .then(() => poll(async () => (await this.status(id))?.value !== "loaded", 60_000, "llama.cpp"))
      .catch(() => failed++)));
    if (failed) throw new HostError(503, "model_unavailable", `llama.cpp couldn't unload ${failed} model${failed > 1 ? "s" : ""}.`);
  }
}

export interface VllmOptions {
  /** Base URL with a {port} placeholder, e.g. http://vllm:{port} */
  url: string;
  serving: string;
  models: ModelsAt;
  basePort?: number;
  loadTimeoutMs?: number;
  /** The supervisor's report of the servers it runs and those that exited. */
  statusPath?: string;
  /** The server, as its messages name it, and its file in the serving folder: vLLM (vllm), Maya (maya) or Strata (strata). */
  name?: string;
  engine?: "vllm" | "maya" | "strata";
  /** The machine's memory; tests set it. */
  memoryBytes?: number;
  /** Memory free now; tests set it. */
  freeBytes?: () => number;
  /** The host's System RAM allowance now, in bytes: what llama.cpp's models may keep there. */
  allowance?: () => number;
}

/**
 * vLLM: each model is its own server process, started by
 * host/vllm/supervisor.py on the GPUs of its placement with its memory
 * share, so one GPU can hold several. Project Maya (the engine `maya`) runs the
 * same way, from its own file, for the GGUFs it serves (`engine: "maya"`), and so does Strata (`strata`).
 */
export class Vllm implements Backend {
  private readonly o: Required<VllmOptions>;
  private readonly placed = new Map<string, { model: TextModel; at: Option; settings: ModelSettings; port: number; attempt: string; cacheRam: number }>();
  private generation = 0;
  private readonly templates: Templates;

  constructor(o: VllmOptions) {
    const engine = o.engine ?? "vllm";
    this.o = { basePort: 8000, loadTimeoutMs: 30 * 60_000, statusPath: `/${engine}-status/${engine}.json`, name: { vllm: "vLLM", maya: "Maya", strata: "Strata" }[engine], engine, memoryBytes: totalmem(), freeBytes: freemem, allowance: () => 0, ...o };
    this.templates = new Templates(o.serving, engine);
    this.write();
  }

  get statePath(): string {
    return join(this.o.serving, `${this.o.engine}.json`);
  }

  private freePort(): number {
    const used = new Set([...this.placed.values()].map((p) => p.port));
    let port = this.o.basePort;
    while (used.has(port)) port++;
    return port;
  }

  /**
   * GiB of host memory for the prompts a chat model's GPUs have no more room for, so threads taking turns don't each
   * re-read their whole conversation. vLLM takes all of it as it starts, so its models share one budget the size of a
   * llama.cpp model's: what the others left, and at most half of what is free now.
   */
  private cacheRam(model: TextModel): number {
    if (model.kind !== "chat" || this.o.engine !== "vllm") return 0;
    const taken = [...this.placed.values()].reduce((n, p) => n + (p.model.id === model.id ? 0 : p.cacheRam), 0);
    // The allowance's limit leaves room for one prompt cache, llama.cpp's: this one takes from what the allowance leaves.
    const left = ramMost(this.o.memoryBytes) - this.o.allowance();
    const budget = Math.min(CACHE_RAM_MOST / 1024, this.o.memoryBytes / 8 / 2 ** 30, left / 2 ** 30) - taken;
    return Math.max(0, Math.floor(Math.min(budget, this.o.freeBytes() / 2 / 2 ** 30)));
  }

  private write(placed: typeof this.placed = this.placed): void {
    const servers: Record<string, unknown> = {};
    this.templates.begin();
    for (const { model: m, at, settings: s, port, attempt, cacheRam } of placed.values()) {
      servers[m.id] = {
        model: modelAt(this.o.models, m.id), name: m.id, attempt, port, gpus: at.gpus, embedding: m.kind === "embedding",
        // Maya picks its engine by it (deepseek41: maya-ds4; glm-dsa: maya; nemochonk: maya-nemochonk).
        architecture: m.architecture ?? null,
        ...(m.engine === "maya" && m.mayaSampling ? { sampling: { temperature: m.mayaSampling.temperature, top_p: m.mayaSampling.topP } } : {}),
        ...(m.engine === "maya" && m.mayaParts?.dspark ? { dspark: s.dspark ?? "auto" } : {}),
        ...(m.engine === "maya" && m.mayaParts?.vision ? { vision: usesVision(m, s) } : {}),
        ...(m.engine === "maya" && m.mayaParts?.direction ? { refusalDirection: modelAt(this.o.models, m.mayaParts.direction) } : {}),
        ...(hasMayaMtp(m) && s.mtp !== undefined ? { mtp: s.mtp } : {}),
        ...(m.engine !== "maya" && m.mtp && usesMtp(m, s) ? { draft: { model: modelAt(this.o.models, m.mtp), tokens: m.draftTokens } } : {}),
        ...(m.engine !== "maya" && m.builtInMtp ? { mtpLayers: usesMtp(m, s) } : {}),
        ...(m.engine === "strata" ? {
          kvType: kvCacheOf(m, s) === "f16" ? "fp16" : kvCacheOf(m, s),
          ...(m.mmproj && usesVision(m, s) ? { mmproj: modelAt(this.o.models, m.mmproj), visionDevice: s.visionDevice ?? "cpu" } : {}),
        } : {}),
        toolCallParser: m.kind === "chat" ? m.toolCallParser ?? null : null,
        reasoningParser: m.kind === "chat" ? m.reasoningParser ?? null : null,
        tensorParallel: at.parallel === "tensor" ? at.gpus.length : 1,
        pipelineParallel: at.parallel === "pipeline" ? at.gpus.length : 1,
        ...(cacheRam ? { cacheRam } : {}),
        memoryShare: at.share, maxModelLen: contextOf(m, s),
        maxNumSeqs: concurrentOf(m, s) ?? s.maxSeqs ?? null, maxNumBatchedTokens: batchOf(m, s), dtype: s.dtype ?? null,
        chatTemplate: s.chatTemplate ? this.templates.write(s.chatTemplate) : null,
        // The supervisor merges these into the model's own RoPE settings.
        ropeOverride: s.stretch ? { factor: s.stretch.factor, originalContext: s.stretch.originalContext } : null,
      };
    }
    writeAtomic(this.statePath, JSON.stringify({ generation: this.generation, servers }, null, 2));
    this.templates.done();
  }

  calibration(id: string): Calibration | undefined {
    try {
      const file = this.o.statusPath + "." + createHash("sha256").update(id).digest("hex");
      const r = JSON.parse(readFileSync(file, "utf8"));
      if (r.state === "complete" && typeof r.enabled === "boolean" && Number.isFinite(r.withDraft) && Number.isFinite(r.withoutDraft))
        return { state: "complete", enabled: r.enabled, withDraft: r.withDraft, withoutDraft: r.withoutDraft };
      if (r.state === "failed" || (r.state === "calibrating" && r.attempt === this.placed.get(id)?.attempt)) return { state: r.state };
    } catch { /* No measurement yet. */ }
    return undefined;
  }

  private base(port: number): string {
    return this.o.url.replace("{port}", String(port));
  }

  async load(model: TextModel, at: Option, settings: ModelSettings, _progress?: LoadProgress, signal?: AbortSignal): Promise<void> {
    if (model.remoteCode) throw new HostError(403, "refused", "This model needs trust_remote_code, which the host never allows.");
    const port = this.freePort();
    const attempt = randomUUID();
    this.placed.set(model.id, { model, at, settings, port, attempt, cacheRam: this.cacheRam(model) });
    this.write();
    try {
      await poll(async () => {
        // Unload while it starts: taking it out of the file stops it.
        if (signal?.aborted) throw loadCancelled();
        // A server that exited while starting won't come up: stop waiting.
        const failed = this.failed(model.id, attempt);
        if (failed) {
          // The cause vLLM printed, when the supervisor caught one; else the likeliest causes.
          throw new HostError(503, "model_unavailable", failed.error
            ? `${this.o.name} couldn't start ${model.id}: ${failed.error}`
            : `${this.o.name} couldn't start ${model.id} with these settings; try a lower context length${this.o.engine === "strata" ? "" : " or a larger memory share"}.`);
        }
        const res = await fetch(`${this.base(port)}/v1/models`, answersSoon());
        const body = (await res.json()) as { data: { id: string; status?: { value: string }; context_length?: number; meta?: { n_ctx?: number } }[] };
        const found = body.data.find((m) => m.id === model.id);
        if (!found) return false;
        if (this.o.engine !== "vllm") {
          // Maya and Strata report the running engine's window here. Lyrica budgets the prompt against the requested one.
          if (found.status?.value === "unloaded") return false;
          const actual = found.context_length ?? found.meta?.n_ctx;
          const requested = contextOf(model, settings);
          if (actual === undefined || !Number.isSafeInteger(actual) || actual <= 0)
            throw new HostError(503, "model_unavailable", `${this.o.name} did not report a valid context length for ${model.id}. The host requested ${requested} tokens.`);
          if (actual < requested)
            throw new HostError(503, "model_unavailable", `${this.o.name} reported a context of ${actual} tokens for ${model.id}. The host requested ${requested}. Free GPU memory or set a shorter Context length in Serving.`);
        }
        return true;
      }, this.o.loadTimeoutMs, this.o.name);
    } catch (e) {
      // Take it out of the supervisor's file, so it stops retrying.
      this.placed.delete(model.id);
      this.write();
      throw e;
    }
  }

  private status(): { failed?: Record<string, { attempt?: string; error?: string }>; running?: Record<string, string> } {
    try {
      return JSON.parse(readFileSync(this.o.statusPath, "utf8"));
    } catch {
      return {};
    }
  }

  /** The supervisor's report of this attempt's exit, with the exception vLLM printed if it caught one; null while it runs. */
  private failed(id: string, attempt: string): { error?: string } | null {
    const f = this.status().failed?.[id];
    return f?.attempt === attempt ? { ...(typeof f.error === "string" ? { error: f.error } : {}) } : null;
  }

  /** The attempts whose server process the supervisor hasn't stopped yet: a server closes its port before it lets go of its memory. */
  private running(): string[] {
    return Object.values(this.status().running ?? {});
  }

  async unload(model: TextModel): Promise<void> {
    const p = this.placed.get(model.id);
    if (!p) return;
    this.placed.delete(model.id);
    this.write();
    await poll(async () => !(await fetch(`${this.base(p.port)}/v1/models`).then(() => true, () => false)), 120_000, this.o.name);
    // The supervisor kills it after 30 s. A report that stays is one whose supervisor has gone, and its servers with it.
    await poll(async () => !this.running().includes(p.attempt), 40_000, this.o.name).catch(() => {});
  }

  url(model: TextModel): string {
    const p = this.placed.get(model.id);
    if (!p) throw unavailable(this.o.name);
    return this.base(p.port);
  }

  /**
   * Drops everything vLLM keeps of its requests, on the GPUs and in host memory (host/vllm/lyrica_forget.py). That needs
   * a moment with no request running, so a busy model (503) is asked until there was one or it is unloaded, which drops
   * it all too. Any other answer means this vLLM can't. Maya and Strata have no such call.
   */
  async eraseText(model: TextModel): Promise<number> {
    const p = this.placed.get(model.id);
    if (this.o.engine !== "vllm") return 0;
    while (p && this.placed.get(model.id) === p) {
      const res = await fetch(`${this.base(p.port)}/lyrica/forget`, { method: "POST", signal: AbortSignal.timeout(90_000) }).catch(() => null);
      if (res?.ok) return 0;
      if (res && res.status !== 503) return 1;
      await new Promise((r) => setTimeout(r, 1000));
    }
    return 0;
  }

  /** Stops every server, one from before host-api restarted too, and waits until each is gone. */
  async reset(): Promise<void> {
    const old = [...this.placed];
    const running = this.running();
    this.generation++;
    this.write(new Map());
    // Forget them only once each server is gone, so a failure stays counted.
    for (const [, p] of old) await poll(async () => !(await fetch(`${this.base(p.port)}/v1/models`).then(() => true, () => false)), 120_000, this.o.name);
    // As in unload.
    await poll(async () => !this.running().some((a) => running.includes(a)), 40_000, this.o.name).catch(() => {});
    // One loaded meanwhile (at start, requests don't wait for this) stays.
    for (const [id, p] of old) if (this.placed.get(id) === p) this.placed.delete(id);
  }
}
