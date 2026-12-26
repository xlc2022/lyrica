// The text models and their routes: the OpenAI-compatible /v1, and the
// management calls in API.md ("Status and control").
import { Folders } from "./folders.ts";
import { randomInt } from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import type { RecordEntry } from "./downloads.ts";
import { HostError, invalid, notFound, onlyFields, readJson, refused, sendJson } from "./http.ts";
import { Scrubber } from "./api-access.ts";
import type { Adapter, Sampling, TextModel } from "./library.ts";
import { Scanner } from "./scanner.ts";
import type { Catalogue } from "./scan-worker.ts";
import { errorKind, type Logger } from "./log.ts";
import { SERVER_NAMES, SERVERS, concurrentOf, contextOf, maxContextOf, serverOf, tableBytes, hasMayaMtp, hasVision, usesVision, validate, type Server } from "./placement.ts";
import { PRIORITIES, type Priority, type Scheduler } from "./scheduler.ts";
import { Jobs } from "./jobs.ts";
import { IMAGE_BASE64, inputImage } from "./images.ts";
import { KOHARU_ID } from "./koharu.ts";
import { oneLine } from "./whispercpp.ts";
import { withStarterSampling } from "./text-starters.ts";

/** How long an API access request waits for one of its slots, as long as a chat request waits for the GPU. */
const CHAT_WAIT_MS = 120_000;
import { NO_USAGE, type StateFile, type Usage } from "./state.ts";

const BODY_LIMIT = 64 * 1024 * 1024;
/** The longest headers a model server's answer may have: Headless Koharu's letter reports up to 500 lines in one, near 90 bytes each. */
const MAX_HEADERS = 64 * 1024;
/** The speech server's audio: 16-bit mono PCM at 24 kHz. */
const SPEECH_RATE = 24000;
/** The longest tone a speech request may ask for, as the Qwen3-TTS server takes it. */
const MAX_INSTRUCT = 200;
const KIND_USE: Record<TextModel["kind"], string> = {
  chat: "chat", embedding: "embeddings", rerank: "reranking", image: "images", transcribe: "dictation", speak: "speech", translate: "translating pictures",
};

/** A WAV clip's length in seconds, from its header; 0 if it isn't one. `b` may be only the start of a clip of `length` bytes. */
export function wavSeconds(b: Buffer, length = b.length): number {
  if (b.length < 12 || b.toString("latin1", 0, 4) !== "RIFF" || b.toString("latin1", 8, 12) !== "WAVE") return 0;
  let at = 12;
  let byteRate = 0;
  while (at + 8 <= b.length) {
    const id = b.toString("latin1", at, at + 4);
    const size = b.readUInt32LE(at + 4);
    if (id === "fmt " && at + 16 <= b.length) byteRate = b.readUInt32LE(at + 16);
    if (id === "data") return byteRate ? Math.min(size, length - at - 8) / byteRate : 0;
    at += 8 + size + (size % 2);
  }
  return 0;
}

/** Finds the token counts in a response, streamed or not, without keeping its text. */
class UsageSniffer {
  private partial = "";
  private whole: Buffer[] | null;
  usage: { prompt_tokens?: number; completion_tokens?: number } | null = null;

  constructor(streaming: boolean) {
    this.whole = streaming ? null : [];
  }

  feed(chunk: Buffer): void {
    if (this.whole) {
      this.whole.push(chunk);
      return;
    }
    const lines = (this.partial + chunk.toString("utf8")).split("\n");
    this.partial = lines.pop() ?? "";
    for (const line of lines) this.line(line);
  }

  private line(line: string): void {
    if (!line.startsWith("data:") || !line.includes('"usage"')) return;
    try {
      const usage = JSON.parse(line.slice(5)).usage;
      if (usage) this.usage = usage;
    } catch {}
  }

  done(): void {
    if (this.whole) {
      try {
        this.usage = JSON.parse(Buffer.concat(this.whole).toString("utf8")).usage ?? null;
      } catch {}
      this.whole = null;
    } else this.line(this.partial);
  }
}

export async function readRaw(req: AsyncIterable<unknown>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    // 413, which Pi reads as a request too big for the model: it compacts the thread and tries again.
    if (size > BODY_LIMIT) throw new HostError(413, "too_large", "The request is larger than the model host takes (64 MiB).");
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/**
 * A template that reads `reasoning_effort` gets it as a template argument, in its own words (GLM-5.3's high is max).
 * One that also has an off (Qwen 4) is asked for none, and gets its switch turned off. Answers the body unchanged
 * (the same object) when there is nothing to map.
 */
export function withEffort<B extends { reasoning_effort?: unknown; chat_template_kwargs?: unknown }>(body: B, model: TextModel): B {
  const kwargs = body.chat_template_kwargs && typeof body.chat_template_kwargs === "object"
    ? body.chat_template_kwargs as Record<string, unknown> : {};
  if (model.effortToggle) {
    const level = body.reasoning_effort;
    const enabled = kwargs.enable_thinking;
    const off = level === "none" || enabled === false;
    const on = level === "low" || level === "medium" || level === "high" || enabled === true;
    if (!off && !on) return body;
    const { reasoning_effort: _, ...rest } = body;
    const { enable_thinking: _e, ...restKwargs } = kwargs;
    return { ...rest, chat_template_kwargs: { ...restKwargs, reasoning_effort: off ? model.effortToggle.off : model.effortToggle.on } } as B;
  }
  const efforts = model.capabilities.efforts;
  const level = body.reasoning_effort;
  const off = level === "none" && !!efforts && !!model.capabilities.reasoning?.includes("off");
  if (!efforts || !(off || level === "low" || level === "medium" || level === "high")) return body;
  const { reasoning_effort, ...rest } = body;
  const set = off ? { enable_thinking: false } : { reasoning_effort: efforts[reasoning_effort as "low" | "medium" | "high"] };
  return { ...rest, chat_template_kwargs: { ...kwargs, ...set } } as B;
}

const SAMPLING_FIELDS: Record<keyof Sampling, string> = {
  temperature: "temperature", topP: "top_p", topK: "top_k", minP: "min_p", repeatPenalty: "repetition_penalty", presencePenalty: "presence_penalty",
};

/**
 * A chat request to a starter's model gets the starter's published sampling for each setting it leaves out, which the
 * server would otherwise fill with its own default (llama.cpp's min-p is 0.05). Call it after withEffort: a request
 * that turns thinking off, by the template's switch or an effort of none, gets the values for that. Answers the body
 * unchanged (the same object) when there is nothing to add.
 */
export function withSampling<B extends { reasoning_effort?: unknown; chat_template_kwargs?: unknown }>(body: B, model: TextModel): B {
  const s = model.starterSampling;
  if (!s) return body;
  const { thinkingOff, ...on } = s;
  const kwargs = body.chat_template_kwargs as { enable_thinking?: unknown; reasoning_effort?: unknown } | null | undefined;
  const off = kwargs?.enable_thinking === false || body.reasoning_effort === "none"
    || (!!model.effortToggle && kwargs?.reasoning_effort === model.effortToggle.off);
  const add = Object.entries((off && thinkingOff) || on)
    .map(([k, v]) => [SAMPLING_FIELDS[k as keyof Sampling], v] as const)
    .filter(([field]) => (body as Record<string, unknown>)[field] == null);
  return add.length ? { ...body, ...Object.fromEntries(add) } : body;
}

/**
 * The body without `strata_resume`, for Maya and Strata: with it, Maya's server writes the answer to disk so its own
 * web page can reconnect to it (serve/server.py's StreamJob). Nothing of a conversation reaches the host's disk.
 * Strata's server is of the same family; the version pinned here doesn't read the field.
 */
export function withoutResume<B extends object>(body: B, model: TextModel): B {
  if (!model.engine || !("strata_resume" in body)) return body;
  const { strata_resume: _, ...rest } = body as B & { strata_resume?: unknown };
  return rest as B;
}

/** The body with a seed of its own for Strata when it names none: Strata gives every request without one the same seed (42), so a regenerated answer came out nearly the same. */
export function withSeed<B extends object>(body: B, model: TextModel): B {
  if (model.engine !== "strata" || (body as { seed?: unknown }).seed != null) return body;
  return { ...body, seed: randomInt(1, 2 ** 31) };
}

/** Most images Strata takes in one request, a whole conversation's: it refuses the request over more. */
const STRATA_IMAGES = 4;
/** In place of an image left out for Strata. */
const IMAGE_LEFT_OUT = "[An earlier image, left out of this request because this model takes up to four. Open its file again if you need to see it.]";

/**
 * The body with only its newest images for Strata, each older one replaced by a line saying so: every image of a
 * conversation rides along in each request, so its fifth would otherwise end it. Unchanged (the same object) for any
 * other model, and up to the limit.
 */
export function withinImageLimit<B extends object>(body: B, model: TextModel): B {
  const messages = (body as { messages?: unknown }).messages;
  if (model.engine !== "strata" || !Array.isArray(messages)) return body;
  const isImage = (part: unknown) => (part as { type?: unknown } | null)?.type === "image_url";
  const parts = (m: unknown): unknown[] => { const c = (m as { content?: unknown } | null)?.content; return Array.isArray(c) ? c : []; };
  let over = messages.flatMap(parts).filter(isImage).length - STRATA_IMAGES;
  if (over <= 0) return body;
  return { ...body, messages: messages.map((m) => (over > 0 && parts(m).some(isImage)
    ? { ...m, content: parts(m).map((p) => (isImage(p) && over-- > 0 ? { type: "text", text: IMAGE_LEFT_OUT } : p)) } : m)) };
}

export class Runtime {
  private listed: TextModel[] = [];
  /** The text models here, each as the host serves it now: a change to a GPU can move a Muse Glimmer file between Strata and llama.cpp. */
  get models(): TextModel[] {
    this.listed.forEach((m, i) => (this.listed[i] = this.scheduler.strataOrLlama(m)));
    return this.listed;
  }
  set models(models: TextModel[]) {
    this.listed = models;
  }
  /** Every vision projector in the models folder: what a model's projector may be picked from. */
  projectors: { path: string; size: number }[] = [];
  /** The LoRA adapters for text models in the models folder. */
  adapters: Adapter[] = [];
  /** The projector each model's name matches, which a pick in its settings replaces. */
  private matched = new Map<string, { path: string; size: number } | null>();
  /** The download record, by path, from the fetch service. */
  record = new Map<string, RecordEntry>();
  /** Scans image parts too (set when the host has ComfyUI). */
  afterScan: ((parts: Catalogue["parts"]) => { parts: number; proposals: number }) | null = null;
  private readonly scanner: Scanner;
  private scanned = false;
  private removing = new Set<string>();
  readonly scheduler: Scheduler;
  /** Jobs a client tagged with X-Lyrica-Job, text and image alike, for their progress. */
  readonly jobs = new Jobs();
  /** The models folders, read as one (folders.ts). */
  readonly folders: Folders;
  /** Paths found in more than one folder: the first folder's copy is used. */
  duplicates: { path: string; folders: string[] }[] = [];
  readonly state: StateFile;
  private readonly log: Logger;
  private readonly pending = new Map<string, Usage>();
  private readonly flusher: NodeJS.Timeout;

  constructor(o: { scheduler: Scheduler; modelsDir: string; folders?: Folders; state: StateFile; log: Logger }) {
    this.scheduler = o.scheduler;
    this.folders = o.folders ?? new Folders([{ name: "Main", dir: o.modelsDir, hostPath: o.modelsDir }]);
    this.state = o.state;
    this.log = o.log;
    this.scanner = new Scanner(this.folders, () => !!this.afterScan, (data) => this.publish(data), this.log);
    this.flusher = setInterval(() => this.flush(), 60_000);
    this.flusher.unref();
  }

  scan(res?: ServerResponse) {
    return this.scanner.scan(res);
  }

  /** Keep a new request from reloading a model between unload and unlink. */
  async removingModel<T>(id: string, remove: () => Promise<T>): Promise<T> {
    if (this.removing.has(id)) throw refused("This model is already being deleted.");
    this.removing.add(id);
    try {
      return await remove();
    } finally {
      this.removing.delete(id);
    }
  }

  /** Ignore results from before a download or deletion. A deleted model must
   * stay unavailable even if the next scan fails. */
  changed(deleted?: string): void {
    this.scanner.invalidate();
    if (!deleted) return;
    this.models = this.models.filter((m) => m.id !== deleted && !deleted.startsWith(m.id + "/"));
  }

  private publish(data: Catalogue) {
    const models = data.models.map((m) => this.scheduler.withEngine(withStarterSampling(m))).filter((m) => this.scheduler.serves(m));
    const matched = new Map<string, { path: string; size: number } | null>();
    for (const m of models) {
      const auto = m.mmproj ? { path: m.mmproj, size: m.mmprojSize ?? 0 } : null;
      matched.set(m.id, auto);
      const { mmproj, loras } = this.scheduler.settings(m);
      this.pickProjector(m, mmproj, data.projectors, auto);
      this.pickLoras(m, loras, data.adapters);
    }
    this.models = models;
    this.matched = matched;
    this.adapters = data.adapters;
    this.projectors = data.projectors;
    this.duplicates = data.duplicates;
    this.scanned = true;
    for (const s of data.skipped) this.log("model skipped", s);
    let images = { parts: 0, proposals: 0 };
    try {
      images = this.afterScan?.(data.parts) ?? images;
    } catch (e) {
      // The chat models are in either way; whoever asked hears that the image side isn't.
      this.log("image scan failed", { error: errorKind(e) });
      throw new HostError(503, "unavailable", `The text models are up to date, but the image models couldn't be updated (${errorKind(e)}).`);
    }
    this.log("scanned", { models: models.length, ...images });
    return { models: models.length, ...images };
  }

  async start(listen?: () => Promise<unknown>): Promise<void> {
    // A download that finished while offline can already have triggered the first scan.
    if (!this.scanned) await this.scan().catch((e) => {
      // An image problem must not keep the host, and its text models, from starting.
      if (!this.scanned) throw e;
    });
    // The dashboard must be available while pinned models are loading.
    await listen?.();
    await this.scheduler.start(this.models);
  }

  /** The projector and LoRAs its saved settings name. */
  private pick(m: TextModel): void {
    const { mmproj, loras } = this.scheduler.settings(m);
    this.pickProjector(m, mmproj);
    this.pickLoras(m, loras);
  }

  /**
   * The model's projector: the one picked in its settings while that file is
   * still here, else the one its name matches. Its sight follows.
   */
  private pickProjector(m: TextModel, picked: string | undefined, projectors = this.projectors, auto = this.matched.get(m.id)): void {
    if (m.engine === "maya" || m.server !== "llamacpp" || m.kind !== "chat") return;
    const p = (picked ? projectors.find((x) => x.path === picked) : undefined) ?? auto ?? null;
    m.mmproj = p?.path ?? null;
    if (p) m.mmprojSize = p.size;
    else delete m.mmprojSize;
    m.capabilities = { ...m.capabilities, vision: !!p };
  }

  /** The LoRAs a model loads: those its settings name that are here, for its architecture, in their order. */
  private pickLoras(m: TextModel, picked: { file: string; strength: number }[] | undefined, adapters = this.adapters): void {
    const here = (picked ?? []).flatMap((l) => {
      const a = adapters.find((x) => x.path === l.file && x.architecture === m.architecture);
      return a ? [{ ...l, size: a.size }] : [];
    });
    if (m.server !== "llamacpp" || m.kind !== "chat" || !here.length) {
      delete m.loras;
      delete m.loraBytes;
      return;
    }
    m.loras = here.map(({ file, strength }) => ({ file, strength }));
    m.loraBytes = here.reduce((n, l) => n + l.size, 0);
  }

  find(id: unknown): TextModel {
    if (typeof id !== "string" || !id) throw invalid("model is missing.");
    if (this.removing.has(id)) throw refused("This model is being deleted.");
    const model = this.models.find((m) => m.id === id);
    if (!model) throw notFound("No model with that ID on this host.");
    return model;
  }

  count(id: string, add: Partial<Usage>): void {
    const u = this.pending.get(id) ?? NO_USAGE();
    for (const k of Object.keys(add) as (keyof Usage)[]) u[k] += add[k] ?? 0;
    this.pending.set(id, u);
  }

  /** Saves the counts; they are kept for the next minute when the disk can't take them (full). */
  flush(): void {
    if (!this.pending.size) return;
    try {
      this.state.update((s) => {
        for (const [id, add] of this.pending) {
          const u = (s.usage[id] ??= NO_USAGE());
          for (const k of Object.keys(add) as (keyof Usage)[]) u[k] += add[k];
        }
      });
      this.pending.clear();
    } catch (e) {
      this.log("usage not saved", { error: (e as NodeJS.ErrnoException).code ?? "error" });
    }
  }

  close(): Promise<void> {
    clearInterval(this.flusher);
    this.flush();
    return this.scanner.close();
  }

  /** Handles /v1 and the management routes. Returns false for anything else. */
  async route(req: IncomingMessage, res: ServerResponse, pathname: string, method: string, client: string | null = null): Promise<boolean> {
    if (pathname === "/host/v1/forget" && method === "POST") {
      if (!client) throw refused("Only a paired client can forget its own work.");
      onlyFields(await readJson(req), []);
      sendJson(res, 202, {});
      this.forget(client).catch((err) => this.log("forget failed", { kind: err instanceof Error ? err.name : "unknown" }));
      return true;
    }
    if (pathname === "/v1/models" && method === "GET") {
      sendJson(res, 200, { object: "list", data: this.models.map((m) => ({ id: m.id, object: "model", created: 0, owned_by: "lyrica-host" })) });
      return true;
    }
    if ((pathname === "/v1/chat/completions" || pathname === "/v1/embeddings" || pathname === "/v1/completions") && method === "POST") {
      await this.proxy(req, res, pathname, client);
      return true;
    }
    if (pathname === "/v1/audio/transcriptions" && method === "POST") {
      await this.transcribe(req, res);
      return true;
    }
    if (pathname === "/v1/audio/speech" && method === "POST") {
      await this.speak(req, res);
      return true;
    }
    if (pathname === "/host/v1/koharu/read" && method === "POST") {
      await this.koharuRead(req, res, client);
      return true;
    }
    if (pathname === "/host/v1/koharu/letter" && method === "POST") {
      await this.koharuLetter(req, res);
      return true;
    }
    if (pathname === "/host/v1/models" && method === "GET") {
      sendJson(res, 200, { models: this.models.map((m) => this.describe(m)) });
      return true;
    }
    if (pathname === "/host/v1/scan" && method === "POST") {
      const counts = await this.scan(res);
      if (!res.destroyed) sendJson(res, 200, counts);
      return true;
    }
    if (pathname === "/host/v1/usage" && method === "GET") {
      this.flush();
      const s = this.state.get();
      sendJson(res, 200, { since: s.usageSince, models: Object.entries(s.usage).map(([id, u]) => ({ id, ...u, displayName: s.displayNames?.[id] })) });
      return true;
    }
    const s = this.scheduler;
    if (pathname === "/host/v1/models/display-name" && method === "PUT") {
      const body = await readJson(req);
      onlyFields(body, ["model", "displayName"]);
      const { id } = this.find(body.model);
      const value = body.displayName;
      if (value !== null && (typeof value !== "string" || /[\p{Cc}\p{Zl}\p{Zp}]/u.test(value) || value.trim().length > 120)) {
        throw invalid("Use a single line of up to 120 characters for the display name.");
      }
      const name = value?.trim();
      this.state.update((state) => {
        const names = state.displayNames ?? {};
        if (name && this.models.some((m) => m.id !== id && (m.id === name || names[m.id] === name))) {
          throw invalid("Another model on this host already uses that name.");
        }
        if (name && name !== id) state.displayNames = { ...names, [id]: name };
        else delete names[id];
      });
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (pathname === "/host/v1/models/settings" && method === "GET") {
      const model = this.find(new URL(req.url ?? "/", "http://host").searchParams.get("model"));
      sendJson(res, 200, this.servingEntry(model));
      return true;
    }
    if (pathname === "/host/v1/models/settings" && method === "PUT") {
      const body = await readJson(req);
      onlyFields(body, ["model", "settings", "anyway"]);
      const model = this.find(body.model);
      if (!body.settings || typeof body.settings !== "object") throw invalid("settings is needed.");
      const picked = (body.settings as Record<string, unknown>).mmproj;
      if (picked !== undefined && !this.projectors.some((p) => p.path === picked)) throw invalid("There's no projector at that path in the models folder.");
      // An adapter must be here, and made for the model's architecture (llama.cpp refuses another).
      const loras = (body.settings as Record<string, unknown>).loras;
      if (Array.isArray(loras)) {
        // One saved before and deleted since stays saved (left out at load), so the rest can still be changed.
        const before = s.settings(model).loras ?? [];
        for (const l of loras) {
          const file = (l as { file?: unknown })?.file;
          const a = this.adapters.find((x) => x.path === file);
          if (!a && before.some((x) => x.file === file)) continue;
          if (!a) throw invalid("There's no LoRA at that path in the models folder.");
          if (a.architecture !== model.architecture) throw invalid(`That LoRA is for ${a.architecture} models.`);
        }
      }
      // Checked with the projector and LoRAs it would have.
      const as = { ...model, capabilities: { ...model.capabilities } };
      this.pickProjector(as, picked as string | undefined);
      this.pickLoras(as, Array.isArray(loras) ? loras as { file: string; strength: number }[] : undefined);
      // Refused when saved if the placement can't work, with the reason. Applies at the next load, or on Reload.
      const saved = validate(as, body.settings as Record<string, unknown>, await s.validationGpus(model), (i) => s.gpuSettings(i), s.onCpu(model), s.ramAllowance);
      // A stretch past what the publisher documents was never tested by them: saved only when asked for anyway.
      const rec = this.state.get().recommended[model.id];
      if (saved.stretch && rec?.factor && saved.stretch.factor > rec.factor && body.anyway !== true) {
        throw new HostError(409, "above_recommended", `${rec.source.repo.split("/")[0]} documents ${rec.factor}.`);
      }
      // A rescan may have published while validation read the GPUs.
      const current = this.find(model.id);
      s.saveSettings(current, saved);
      this.pick(current);
      sendJson(res, 200, this.describe(current));
      return true;
    }
    // Look up is the download side's: it goes through fetch.
    if (method === "POST" && pathname.startsWith("/host/v1/models/") && pathname !== "/host/v1/models/lookup") {
      const body = await readJson(req);
      const action = pathname.slice("/host/v1/models/".length);
      if (action === "load") {
        onlyFields(body, ["model"]);
        await s.loadNow(this.find(body.model));
      } else if (action === "unload") {
        onlyFields(body, ["model"]);
        // An image recipe is in no model list: it unloads by the ID the GPU's status shows it under.
        if (typeof body.model === "string" && body.model.startsWith("recipe:")) {
          await s.unloadNow(body.model);
          sendJson(res, 200, { id: body.model, state: "unloaded", gpus: null });
          return true;
        }
        const model = this.find(body.model);
        if (this.state.get().apiAccess?.model === model.id) throw refused("API access serves this model. Turn it off first.");
        await s.unloadNow(model.id);
      } else if (action === "reload") {
        onlyFields(body, ["model"]);
        const model = this.find(body.model);
        // A reload that fails puts the settings it had back.
        // A scan may have replaced the model's entry while it loaded.
        await s.reload(model).finally(() => this.pick(this.models.find((m) => m.id === model.id) ?? model));
      } else if (action === "pin") {
        onlyFields(body, ["model", "pinned"]);
        if (typeof body.pinned !== "boolean") throw invalid("pinned is needed.");
        await s.pin(this.find(body.model), body.pinned);
      } else throw notFound();
      sendJson(res, 200, this.describe(this.find(body.model)));
      return true;
    }
    const gpu = pathname.match(/^\/host\/v1\/gpus\/(\d+)$/);
    if (gpu && method === "PUT") {
      const body = await readJson(req);
      onlyFields(body, ["servers", "keepFree", "excluded"]);
      const servers = body.servers ?? s.servers;
      if (!Array.isArray(servers) || servers.some((x) => !SERVERS.includes(x as Server))) throw invalid(`servers lists any of ${SERVERS.join(", ")}.`);
      const missing = (servers as Server[]).filter((x) => !s.servers.includes(x));
      if (missing.length) throw invalid(`This host doesn't run ${missing.join(" or ")}; it runs ${s.servers.join(", ")}.`);
      const keepFree = body.keepFree ?? 512 * 1024 * 1024;
      const total = s.knownGpus.find((g) => g.index === Number(gpu[1]))?.total ?? Infinity;
      if (typeof keepFree !== "number" || !Number.isFinite(keepFree) || keepFree < 0 || keepFree >= total) {
        throw invalid("keepFree is bytes, from 0 to less than the GPU's memory.");
      }
      if (body.excluded !== undefined && typeof body.excluded !== "boolean") throw invalid("excluded is true or false.");
      await s.setGpu(Number(gpu[1]), { servers: [...new Set(servers as Server[])], keepFree, excluded: body.excluded === true });
      sendJson(res, 200, { settings: s.gpuSettings(Number(gpu[1])) });
      return true;
    }
    if (pathname === "/host/v1/memory" && method === "PUT") {
      const body = await readJson(req);
      onlyFields(body, ["systemRam"]);
      if (typeof body.systemRam !== "number") throw invalid(`systemRam is bytes, from 0 to ${s.memory.most}.`);
      await s.setRamAllowance(body.systemRam);
      sendJson(res, 200, s.ramStatus());
      return true;
    }
    if (method === "POST" && ["/host/v1/pause", "/host/v1/resume", "/host/v1/restart"].includes(pathname)) {
      if (pathname.endsWith("pause")) await s.pause();
      else if (pathname.endsWith("resume")) await s.resume(this.models);
      else await s.restart(this.models);
      sendJson(res, 200, { state: s.runState });
      return true;
    }
    return false;
  }

  /**
   * A model's serving settings, with what they mean: the context it is
   * served with and its maximum, what it was trained for, the KV cache at
   * that context, and what its card recommends.
   */
  servingEntry(m: TextModel) {
    const settings = this.scheduler.settings(m);
    const served = this.scheduler.served(m);
    return {
      model: m.id,
      // Maya serves it in llama.cpp's place (the engine `maya`).
      ...(m.engine ? { engine: m.engine } : {}),
      ...(m.engine === "strata" ? { gpus: this.scheduler.gpusOf(m).map((g) => g.index), visionDefault: this.scheduler.visionByDefault(m) } : {}),
      settings,
      contextLength: contextOf(m, served),
      maxContextLength: maxContextOf(m, settings),
      trainedContextLength: m.contextLength,
      kvBytes: this.scheduler.cacheBytes(m, served),
      // What it would keep in the host's system RAM, not fitting the GPUs.
      ramBytes: this.scheduler.expectedRam(m),
      // A per-layer embedding table llama.cpp would read from the file as needed, with the input embeddings: what layerTable "ram" keeps in RAM.
      ...(tableBytes(m) ? { layerTableBytes: tableBytes(m) } : {}),
      recommended: this.state.get().recommended[m.id] ?? null,
      // vLLM 0.30 misreads the original context on Qwen3.5-style M-RoPE (vllm#58870).
      stretchUntested: m.server === "vllm",
      // What the Vision and MTP switches can turn off: a projector, and an MTP file, a DFlash draft or the model's own MTP layers.
      ...(m.engine === "maya" && m.mayaParts?.dspark ? { calibration: this.scheduler.calibration(m) } : {}),
      extras: {
        vision: hasVision(m),
        mtp: m.engine === "maya" ? (hasMayaMtp(m) ? "built-in" : null) : m.draftTokens ? "dflash" : m.mtp ? "file" : m.builtInMtp ? "built-in" : null,
        // The most a DFlash draft guesses at once, and what llama.cpp's `draftMax` is unless set.
        ...(m.draftTokens ? { draftTokens: m.draftTokens } : {}),
        ...(m.engine === "maya" && m.mayaParts?.dspark ? { dspark: true } : {}),
      },
      ...(m.server === "llamacpp" && m.kind === "chat" ? this.companionFacts(m) : {}),
    };
  }

  /**
   * A GGUF chat model's companion files: the projector it loads (picked or
   * matched by name), the projector its name matches, every projector here
   * (its own folders first) to pick from, and the repository it was
   * downloaded from, where a missing projector, MTP or DFlash file can be found.
   */
  private companionFacts(m: TextModel) {
    const dirs = (p: string) => p.split("/").slice(0, -1);
    const near = (p: string) => { const a = dirs(p), b = dirs(m.id); let n = 0; while (n < a.length && a[n] === b[n]) n++; return n; };
    const entry = this.record.get(m.id);
    return {
      projector: m.mmproj,
      matchedProjector: this.matched.get(m.id)?.path ?? null,
      projectors: [...this.projectors].sort((a, b) => near(b.path) - near(a.path) || a.path.localeCompare(b.path)),
      architecture: m.architecture ?? null,
      // The LoRAs here made for its architecture, to add.
      adapters: this.adapters.filter((a) => a.architecture === m.architecture),
      origin: entry?.repo && (entry.source === "huggingface" || entry.source === "modelscope") ? { source: entry.source, repo: entry.repo, revision: entry.revision } : null,
    };
  }

  describe(m: TextModel) {
    const at = this.scheduler.placement(m.id);
    // What it runs with: changes saved while it is loaded wait for its next load.
    const running = this.scheduler.asServed(m);
    const served = this.scheduler.served(m);
    const s = this.state.get();
    const entry = this.record.get(m.id);
    const folder = m.format !== "gguf" ? [...this.record.values()].find((r) => r.path.startsWith(`${m.id}/`)) : undefined;
    return {
      id: m.id,
      ...(s.displayNames?.[m.id] ? { displayName: s.displayNames[m.id] } : {}),
      kind: m.kind,
      server: m.server,
      // The models folder that holds it, by name (folders.ts).
      ...(m.folder ? { folder: m.folder } : {}),
      // Maya serves it in llama.cpp's place (the engine `maya`).
      ...(m.engine ? { engine: m.engine } : {}),
      format: m.format,
      size: m.size,
      sha256: entry?.sha256 ?? null,
      downloaded: !!(entry ?? folder),
      identity: { ...m.identity, card: (entry ?? folder)?.card ?? null },
      // A projector left out by its setting takes the model's sight with it.
      capabilities: { ...m.capabilities, vision: hasVision(running) ? usesVision(running, served) : running.capabilities.vision },
      // The context it is served with; maxContextLength is what it was trained for.
      contextLength: m.kind === "image" || m.kind === "speak" || m.kind === "translate" ? null : this.scheduler.contextFor(m),
      maxContextLength: m.contextLength,
      // Requests it serves at once, sharing that context.
      parallel: concurrentOf(m, served),
      // What its publisher recommends, which its server uses for a setting a request leaves out.
      sampling: m.sampling ?? null,
      kvBytes: this.scheduler.cacheBytes(m, served),
      stretch: served.stretch?.factor ?? null,
      // A client's forget erases all of its text from this server (API.md, "Forget").
      ...(m.kind === "chat" && m.server === "vllm" ? { forgets: true } : {}),
      state: at?.state ?? "unloaded",
      ...(at?.loading ? { loading: at.loading } : {}),
      ...(at?.calibrating ? { calibrating: true } : {}),
      gpus: at?.gpus ?? null,
      placement: this.scheduler.settings(m).placement,
      // The LoRAs it loads, in order, with their strengths: a request's `loras` can set others.
      ...(running.loras ? { loras: running.loras } : {}),
      pinned: s.pins.includes(m.id),
      ...(s.apiAccess?.model === m.id ? { apiAccess: true } : {}),
      vram: Object.fromEntries(Object.entries(s.vram).filter(([k]) => k.startsWith(`${m.id}@`)).map(([k, v]) => [k.slice(m.id.length + 1), v])),
    };
  }

  private priority(req: IncomingMessage): Priority {
    const header = req.headers["x-lyrica-priority"];
    return PRIORITIES.includes(header as Priority) ? (header as Priority) : "chat";
  }

  /** The model a /v1 request names, refused unless it is of the kind the route serves. */
  private modelFor(id: unknown, want: TextModel["kind"]): TextModel {
    const model = this.find(id);
    if (model.kind !== want) throw invalid(`That model is for ${KIND_USE[model.kind]}, not ${KIND_USE[want]}.`);
    return model;
  }

  /** What each paired client's work left in a server's memory, by its fingerprint: for its forget (API.md, "Forget"). */
  private readonly left = new Map<string, { models: Set<string>; scans: Set<string> }>();

  private leftBy(client: string) {
    let l = this.left.get(client);
    if (!l) this.left.set(client, (l = { models: new Set(), scans: new Set() }));
    return l;
  }

  /**
   * A client's forget: its Headless Koharu scans are dropped, and the prompt
   * slots of each llama.cpp model and the caches of each vLLM model that
   * served its chats are erased. Models stay loaded; what llama.cpp saved in
   * its RAM prompt cache stays until newer prompts push it out, and Maya's
   * prefix cache and Strata's conversation have no erase.
   */
  async forget(client: string): Promise<void> {
    const l = this.left.get(client);
    this.left.delete(client);
    if (!l) return;
    const koharu = this.models.find((m) => m.id === KOHARU_ID);
    const url = koharu && l.scans.size ? this.scheduler.urlIfLoaded(koharu) : null;
    if (url) {
      const body = JSON.stringify({ scans: [...l.scans] });
      await fetch(`${url}/drop`, { method: "POST", headers: { "content-type": "application/json" }, body }).catch(() => {});
    }
    // One that couldn't be erased is counted in the log, never passed over. All at once: a busy model can take minutes.
    const failed = (await Promise.all([...l.models].map((id) => this.scheduler.eraseText(id).catch(() => 1)))).reduce((n, f) => n + f, 0);
    this.log("forgot", { models: l.models.size, scans: l.scans.size, ...(failed ? { failed } : {}) });
  }

  private async proxy(req: IncomingMessage, res: ServerResponse, path: string, client: string | null = null): Promise<void> {
    const { model, streaming, send } = this.chatRequest(await readRaw(req), path);
    const started = Date.now();
    const sniffer = new UsageSniffer(streaming);
    // Embeddings are never cached; a chat or a completion may be.
    const note = () => { if (client && path !== "/v1/embeddings") this.leftBy(client).models.add(model.id); };
    note();
    try {
      await this.pass(req, res, model, path, send, "application/json", (chunk) => sniffer.feed(chunk));
    } finally {
      // Again: a forget while it waited for its model found nothing to erase yet.
      note();
    }
    sniffer.done();
    this.count(model.id, {
      requests: 1,
      promptTokens: sniffer.usage?.prompt_tokens ?? 0,
      completionTokens: sniffer.usage?.completion_tokens ?? 0,
      seconds: (Date.now() - started) / 1000,
    });
  }

  /** A /v1 request's model and what to send its server: read apart, so the parsed messages don't stay in memory beside it while it runs. */
  private chatRequest(raw: Buffer, path: string): { model: TextModel; streaming: boolean; send: Buffer | ((running: TextModel) => Buffer) } {
    let body: { model?: unknown; stream?: unknown; reasoning_effort?: unknown; chat_template_kwargs?: unknown; loras?: unknown };
    try {
      body = JSON.parse(raw.toString("utf8"));
    } catch {
      throw invalid("The body isn't valid JSON.");
    }
    // A raw prompt is a reranker's alone: a chat model is only ever sent messages.
    const model = this.modelFor(body.model, path === "/v1/embeddings" ? "embedding" : path === "/v1/completions" ? "rerank" : "chat");
    const mapped = withSeed(withinImageLimit(withoutResume(withSampling(withEffort(body, model), model), model), model), model);
    if (mapped !== body) raw = Buffer.from(JSON.stringify(mapped));
    // Checked now, but mapped once the model is loaded: llama.cpp knows a LoRA by its place among those it loaded with.
    if (body.loras !== undefined) withLoras(mapped, model);
    const send = body.loras === undefined ? raw : (running: TextModel) => Buffer.from(JSON.stringify(withLoras(mapped, running)));
    return { model, streaming: body.stream === true, send };
  }

  /**
   * Dictation: OpenAI's multipart form, passed to vLLM unchanged. Only the
   * model's name is read from it; the audio is never kept.
   */
  private async transcribe(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const type = req.headers["content-type"] ?? "";
    if (!type.startsWith("multipart/form-data")) throw invalid("Send the audio as multipart/form-data, with file and model.");
    const raw = await readRaw(req);
    const { model, audioSeconds } = await this.dictated(raw, type);
    const started = Date.now();
    await this.pass(req, res, model, "/v1/audio/transcriptions", raw, type, undefined, model.server === "whispercpp" ? { rewrite: oneLine() } : {});
    this.count(model.id, { requests: 1, seconds: (Date.now() - started) / 1000, audioSeconds });
  }

  /** What a dictation form names, read apart so the form's own copy of the audio goes before the request waits for a GPU. */
  private async dictated(raw: Buffer, type: string): Promise<{ model: TextModel; audioSeconds: number }> {
    let form: FormData;
    try {
      form = await new Response(raw, { headers: { "content-type": type } }).formData();
    } catch {
      throw invalid("The form couldn't be read.");
    }
    const file = form.get("file");
    if (!(file instanceof Blob) || !file.size) throw invalid("file is missing: the audio to transcribe.");
    const model = this.modelFor(form.get("model"), "transcribe");
    return { model, audioSeconds: wavSeconds(Buffer.from(await file.slice(0, 64 * 1024).arrayBuffer()), file.size) };
  }

  /** Read aloud: the speech server's audio, streamed back as it is made. */
  private async speak(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req, 128 * 1024);
    onlyFields(body, ["model", "input", "voice", "speed", "instruct", "response_format"]);
    const model = this.modelFor(body.model, "speak");
    if (typeof body.input !== "string" || !body.input.trim() || [...body.input].length > 4096) throw invalid("input is the text to read, 1 to 4096 characters.");
    const voices = model.capabilities.speak?.voices ?? [];
    if (typeof body.voice !== "string" || !voices.some((v) => v.id === body.voice)) {
      throw invalid(`voice is one of this model's voices: ${voices.map((v) => v.id).slice(0, 12).join(", ")}${voices.length > 12 ? " …" : ""}.`);
    }
    const speed = body.speed ?? 1;
    if (typeof speed !== "number" || !(speed >= 0.25 && speed <= 4)) throw invalid("speed is from 0.25 to 4.");
    if (body.response_format !== undefined && body.response_format !== "pcm") throw invalid("response_format is pcm: 16-bit mono at 24 kHz.");
    if (body.instruct !== undefined && (typeof body.instruct !== "string" || !body.instruct.trim() || [...body.instruct].length > MAX_INSTRUCT)) throw invalid(`instruct is how to speak, 1 to ${MAX_INSTRUCT} characters.`);
    // A model that takes no instruction (Kokoro, a Qwen3-TTS Base) reads as it always does.
    const instruct = model.capabilities.speak?.instruct && typeof body.instruct === "string" ? { instruct: body.instruct.trim() } : {};
    const raw = Buffer.from(JSON.stringify({ model: model.id, input: body.input, voice: body.voice, speed, ...instruct }));
    const started = Date.now();
    let bytes = 0;
    await this.pass(req, res, model, "/v1/audio/speech", raw, "application/json", (chunk) => (bytes += chunk.length));
    this.count(model.id, { requests: 1, seconds: (Date.now() - started) / 1000, audioSeconds: bytes / (SPEECH_RATE * 2) });
  }

  /**
   * Headless Koharu's read (API.md, "Headless Koharu"): the picture's lines, with a scan to letter. `as` says what the picture
   * is: a comic's page, whose lines Koharu's OCR reads, or any other picture, whose lines come back with their boxes for the
   * caller to read. The picture goes to the Headless Koharu server as bytes; its answer passes back as is and is never logged.
   */
  private async koharuRead(req: IncomingMessage, res: ServerResponse, client: string | null = null): Promise<void> {
    const body = await readJson(req, IMAGE_BASE64 + 4096);
    onlyFields(body, ["image", "as", "recognizer"]);
    const image = inputImage(body.image, "image");
    delete body.image; // its base64, while the bytes wait for a GPU
    if (body.as !== "comic" && body.as !== "picture") throw invalid("as is comic or picture.");
    if (body.recognizer !== undefined && body.recognizer !== "hayai-ocr" && body.recognizer !== "manga-ocr-ar") throw invalid("recognizer is hayai-ocr or manga-ocr-ar.");
    if (body.recognizer !== undefined && body.as !== "comic") throw invalid("recognizer reads comics only.");
    const model = this.modelFor(KOHARU_ID, "translate");
    const started = Date.now();
    // Style detection is the model's setting on this host (`styles`), off by default as in the desktop app.
    const query = new URLSearchParams({ as: body.as, ...(body.recognizer ? { recognizer: body.recognizer } : {}), ...(this.scheduler.settings(model).styles ? { style: "true" } : {}) }).toString();
    // The answer's scan id, for the client's forget: it opens the JSON, so the first chunk holds it.
    let head = "";
    await this.pass(req, res, model, `/read?${query}`, image, "application/octet-stream", (chunk) => {
      if (client && head.length < 256) head += chunk.subarray(0, 256 - head.length).toString("latin1");
    });
    const scan = /"scan":"([0-9a-f-]{36})"/.exec(head)?.[1];
    if (client && scan) {
      // Headless Koharu keeps at most 8 scans, so older ids name nothing left to drop.
      const scans = this.leftBy(client).scans;
      scans.add(scan);
      if (scans.size > 8) scans.delete(scans.values().next().value!);
    }
    this.count(model.id, { requests: 1, seconds: (Date.now() - started) / 1000 });
  }

  /**
   * Headless Koharu's letter: the caller's translations of a scan's lines, each with an optional size (pixels) and fit
   * (shrink or none), lettered in; the answer is the PNG, with each lettered line's size, fit and overflow in its
   * Koharu-Lettered header.
   */
  private async koharuLetter(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const body = await readJson(req, 1024 * 1024);
    onlyFields(body, ["scan", "lines", "language"]);
    if (typeof body.scan !== "string" || !/^[0-9a-f-]{36}$/.test(body.scan)) throw invalid("scan is the id a read answered.");
    const lines = body.lines;
    if (!Array.isArray(lines) || !lines.length || lines.length > 500) throw invalid("lines is 1 to 500 { line, to }.");
    for (const l of lines) {
      if (!l || typeof l !== "object" || Object.keys(l).some((k) => !["line", "to", "size", "fit"].includes(k))) throw invalid("Each line is { line, to, size?, fit? }.");
      if (!Number.isInteger(l.line) || l.line < 1) throw invalid("line is a line's number from the read, from 1.");
      if (typeof l.to !== "string" || !l.to.trim() || [...l.to].length > 2000) throw invalid("to is the line's translation, 1 to 2000 characters.");
      if (l.size !== undefined && (typeof l.size !== "number" || !Number.isFinite(l.size) || l.size < 4 || l.size > 400)) throw invalid("size is the line's size in pixels, 4 to 400.");
      if (l.fit !== undefined && l.fit !== "shrink" && l.fit !== "none") throw invalid("fit is shrink or none.");
    }
    if (body.language !== undefined && (typeof body.language !== "string" || !/^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8}){0,3}$/.test(body.language))) throw invalid("language is a BCP 47 tag, such as en.");
    const model = this.modelFor(KOHARU_ID, "translate");
    type Line = { line: number; to: string; size?: number; fit?: string };
    const raw = Buffer.from(JSON.stringify({ scan: body.scan, lines: lines.map((l: Line) => ({ line: l.line, to: l.to, ...(l.size !== undefined ? { size: l.size } : {}), ...(l.fit ? { fit: l.fit } : {}) })), ...(body.language ? { language: body.language } : {}) }));
    const started = Date.now();
    await this.pass(req, res, model, "/letter", raw, "application/json");
    this.count(model.id, { requests: 1, seconds: (Date.now() - started) / 1000 });
  }

  /** Endpoint requests running now, and those waiting for one of their slots (API access, "Sharing slots with Lyrica"). */
  private apiRunning = 0;
  private readonly apiWaiting: (() => void)[] = [];

  /** How many API access requests may run at once: one less than the model's Parallel, so Lyrica always has one. */
  private apiSlots(model: TextModel): number {
    return Math.max(1, (concurrentOf(model, this.scheduler.served(model)) ?? 1) - 1);
  }

  /**
   * An API access request (src/api-access.ts): its body rebuilt by `rebuild`, run at chat priority whatever its
   * headers say, at most apiSlots at once (others wait up to 120 s), and its answer scrubbed while the cache isn't
   * shared. Counted in the model's usage like any request. Answers the tokens it used.
   */
  async serveApiAccess(req: IncomingMessage, res: ServerResponse, model: TextModel, path: string, rebuild: (body: unknown) => Record<string, unknown>, scrub: boolean): Promise<number> {
    const { send, streaming } = this.apiRequest(await readRaw(req), model, rebuild);
    if (this.apiRunning >= this.apiSlots(model)) {
      const ok = await new Promise<boolean>((resolve) => {
        const end = (ok: boolean) => { clearTimeout(timer); res.off("close", leave); resolve(ok); };
        const go = () => end(true);
        // It waited too long, or its client has gone.
        const leave = () => {
          const i = this.apiWaiting.indexOf(go);
          if (i >= 0) this.apiWaiting.splice(i, 1);
          end(false);
        };
        const timer = setTimeout(leave, CHAT_WAIT_MS);
        res.on("close", leave);
        this.apiWaiting.push(go);
      });
      if (!ok) throw new HostError(503, "busy", "API access is busy: every slot it may use is taken.");
      // The finished request handed its slot over, still counted, so a new arrival can't take it first.
    } else this.apiRunning++;
    const started = Date.now();
    const scrubber = new Scrubber(streaming, scrub);
    try {
      await this.pass(req, res, model, path, send, "application/json", undefined, { external: true, rewrite: scrubber });
    } finally {
      const next = this.apiWaiting.shift();
      if (next) next();
      else this.apiRunning--;
    }
    const tokens = (scrubber.usage?.prompt_tokens ?? 0) + (scrubber.usage?.completion_tokens ?? 0);
    this.count(model.id, { requests: 1, promptTokens: scrubber.usage?.prompt_tokens ?? 0, completionTokens: scrubber.usage?.completion_tokens ?? 0, seconds: (Date.now() - started) / 1000 });
    return tokens;
  }

  /** An API access request as it goes to the model's server: read apart, as chatRequest. */
  private apiRequest(raw: Buffer, model: TextModel, rebuild: (body: unknown) => Record<string, unknown>): { send: Buffer; streaming: boolean } {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString("utf8"));
    } catch {
      throw invalid("The body isn't valid JSON.");
    }
    const body = withSeed(withSampling(withEffort(rebuild(parsed), model), model), model);
    return { send: Buffer.from(JSON.stringify(body)), streaming: body.stream === true };
  }

  /**
   * Passes one request to the server holding the model, loading it first,
   * and its answer back as it arrives. A client that goes away cancels the
   * request, queued or running; an answer the server cuts short is cut short
   * too. A server that doesn't answer is `unavailable`. A request tagged with
   * X-Lyrica-Job waits for the GPU up to 15 minutes, and its job
   * says what it waits for. An `external` request (API access) is never tagged and runs at chat priority, whatever
   * its headers say; `rewrite` changes its answer on the way back. A `body` that depends on what the model is loaded
   * with is made once it is.
   */
  private async pass(req: IncomingMessage, res: ServerResponse, model: TextModel, path: string, body: Buffer | ((running: TextModel) => Buffer), type: string, onChunk?: (chunk: Buffer) => void,
    o: { external?: boolean; rewrite?: { feed(chunk: Buffer): Buffer; end(): Buffer } } = {}): Promise<void> {
    const token = o.external ? undefined : this.jobs.token(req);
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    // It went away before this began to listen.
    if (res.destroyed) abort.abort();
    await this.jobs.track(token, (job) => this.scheduler.run(model, o.external ? "chat" : this.priority(req), async (base) => {
      job.running();
      const raw = typeof body === "function" ? body(this.scheduler.asServed(model)) : body;
      // http.request, not fetch: fetch gives up on headers after 300 seconds,
      // which a long answer that isn't streamed can take.
      const url = new URL(base + path);
      const upstream = await new Promise<IncomingMessage>((resolve, reject) => {
        const r = http.request(url, { method: "POST", headers: { "content-type": type, "content-length": raw.length }, signal: abort.signal, maxHeaderSize: MAX_HEADERS }, resolve);
        r.on("error", () => {
          // A speech server or whisper-server that is gone holds no model: the next request loads it again.
          if (serverOf(model) === "speech" && !abort.signal.aborted) this.scheduler.missing(model.id);
          reject(new HostError(503, "model_unavailable", `The ${SERVER_NAMES[serverOf(model)]} server didn't answer.`));
        });
        r.end(raw);
      });
      if (model.server === "llamacpp" && upstream.statusCode === 400) {
        const chunks: Buffer[] = [];
        for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
        const error = Buffer.concat(chunks);
        if (/model (?:is )?not loaded/i.test(error.toString("utf8"))) {
          this.scheduler.missing(model.id);
          throw new HostError(503, "model_unavailable", "llama.cpp no longer has this model loaded; try again.");
        }
        res.writeHead(400, { "content-type": upstream.headers["content-type"] ?? "application/json" });
        res.end(error);
        return;
      }
      // A Headless Koharu or speech server that restarted (a crash, or Docker restarting it) holds nothing: the host
      // forgets the model's placement, so the next request loads it again, and says so rather than keep answering 503.
      if ((model.server === "koharu" || model.server === "speech") && upstream.statusCode === 503) {
        const chunks: Buffer[] = [];
        for await (const chunk of upstream) chunks.push(Buffer.from(chunk));
        const error = Buffer.concat(chunks);
        if (error.toString("utf8").includes("isn't loaded")) {
          this.scheduler.missing(model.id);
          this.log("restarted", { model: model.id });
          throw new HostError(503, "model_unavailable", model.server === "koharu" ? "The Headless Koharu server restarted and lost its scans; try again." : "The speech server restarted; try again.");
        }
        res.writeHead(503, { "content-type": upstream.headers["content-type"] ?? "application/json" });
        res.end(error);
        return;
      }
      // Headless Koharu's letter says how each line fit in a header of numbers and fixed words.
      const lettered = model.server === "koharu" ? upstream.headers["koharu-lettered"] : undefined;
      res.writeHead(upstream.statusCode ?? 502, { "content-type": upstream.headers["content-type"] ?? "application/json", "cache-control": "no-store", ...(typeof lettered === "string" ? { "koharu-lettered": lettered } : {}) });
      // A server that dies half way through ends the answer: "close" always
      // comes, and an answer cut short isn't "complete".
      await new Promise<void>((resolve) => {
        upstream.on("data", (chunk: Buffer) => {
          onChunk?.(chunk);
          const out = o.rewrite ? o.rewrite.feed(chunk) : chunk;
          if (out.length) res.write(out);
        });
        upstream.on("error", () => {});
        upstream.on("close", () => {
          if (upstream.complete) res.end(o.rewrite ? o.rewrite.end() : undefined);
          else res.destroy();
          resolve();
        });
      });
    }, undefined, abort.signal, job.queue));
  }
}

/**
 * A request's LoRA strengths by file (`loras: [{ file, strength }]`) as
 * llama.cpp's `lora: [{ id, scale }]`, for every adapter the model loads:
 * one the request leaves out keeps the model's strength, where llama.cpp
 * would give it 0. A file the model no longer loads is left out, so a
 * chat's saved strengths outlive a change to the model's settings.
 */
export function withLoras(body: Record<string, unknown>, model: TextModel): Record<string, unknown> {
  const { loras, ...rest } = body;
  const list = loras as unknown;
  const ok = (x: unknown) => !!x && typeof x === "object" && typeof (x as { file?: unknown }).file === "string"
    && typeof (x as { strength?: unknown }).strength === "number" && (x as { strength: number }).strength >= 0 && (x as { strength: number }).strength <= 2;
  if (!Array.isArray(list) || !list.every(ok)) throw invalid("loras lists { file, strength }, each strength from 0 to 2.");
  const loaded = model.loras ?? [];
  if (!loaded.length) return rest;
  const asked = list as { file: string; strength: number }[];
  return { ...rest, lora: loaded.map((l, id) => ({ id, scale: asked.find((x) => x.file === l.file)?.strength ?? l.strength })) };
}
