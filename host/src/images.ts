// The image routes in API.md ("Image models"): parts, recipes, starters, and
// create, edit and upscale through ComfyUI, and videos from video recipes.
import type { EngineId } from "./engines.ts";
import { KOHARU_FILES, KOHARU_STARTER, koharuFileHere, koharuStarter } from "./koharu.ts";
import { createHash, randomInt } from "node:crypto";
import { createReadStream, mkdirSync, readdirSync, readlinkSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { basename, join } from "node:path";
import { pipeline } from "node:stream";
import { isDeepStrictEqual } from "node:util";
import { imageSize, mp4Seconds, mp4Sound, mp4Video, type ComfyGpus, type Sampling } from "./comfy.ts";
import type { Downloads } from "./downloads.ts";
import { FILE_FIELDS, HostError, invalid, notFound, onlyFields, readJob, readJson, sendJob, sendJson } from "./http.ts";
import type { JobProgress } from "./jobs.ts";
import type { TextModel } from "./library.ts";
import type { Logger } from "./log.ts";
import type { Part, Role } from "./parts.ts";
import { clipSpec, COLOR_MATCH, loraFits, present, RecipeBook, starterPath, type Recipe, type Starter } from "./recipes.ts";
import type { Runtime } from "./runtime.ts";
import { sdcppArgs, sdcppRuns, sdcppUnused, type SdCpp } from "./sdcpp.ts";
import { fill, JOB_SETTINGS, LONGEST_SECONDS, longestSeconds, unboundSettings, type Action, type Continuation, type Lora, type Template, type Values, type VideoSpec } from "./templates.ts";
import { checkTemplate, CUSTOM_ACTIONS, customAction, filesIn, importWorkflow, label, parseWorkflow, partSpecs, recipeParts, videoSpec, layoutOf, type NodeList, type Workflows } from "./workflows.ts";
import { checkDefault, DEFAULT_KEYS, hasEditLimit } from "./recipes.ts";
import { copyable, copyPath, exportRecipe, moveFiles, place, readBundle, type Placed } from "./recipe-copy.ts";

/**
 * How many reference images a workflow's blanks take: its highest `$reference<n>`. With `required`, how many it can't
 * run without: a built-in template, or a copy of one, leaves out the nodes of a reference it isn't given (`_if`).
 */
const referenceCount = (wf: Template["workflow"], required = false) =>
  Math.max(0, ...Object.values(wf).flatMap((n) => Object.values(n.inputs).map((v) => {
    const blank = typeof v === "string" ? /^\$(reference(\d))$/.exec(v) : null;
    return blank && !(required && [n._if].flat().includes(blank[1])) ? Number(blank[2]) : 0;
  })));

/** A custom workflow's request body: an export, with room for its long prompts and many nodes. */
const WORKFLOW_LIMIT = 2 * 1024 * 1024;

/** An input image's bytes, at most: ComfyUI takes 100 MB, and the pixel limits below are what bound its memory. */
const IMAGE_LIMIT = 64 * 1024 * 1024;
/** Its length in base64, as a JSON body carries it. */
export const IMAGE_BASE64 = Math.ceil(IMAGE_LIMIT / 3) * 4;
/** The answer's `sampling` (API.md, "Making images"): how long the samplers ran and their steps, when ComfyUI reported them. */
const samplingField = (s: Sampling | undefined) => (s ? { sampling: { seconds: Math.round(s.ms) / 1000, steps: s.steps } } : {});
/**
 * The answer's `unused` (API.md, "Making images"): those of the settings a job set that its workflow takes no input
 * for (a shift on SDXL, the steps where its sigmas are fixed), or sd.cpp doesn't use, so whoever asked doesn't say the job ran with them.
 */
function unusedField(t: Template, body: Record<string, unknown>, values: Values, sdcpp: boolean): { unused?: string[] } {
  const set: Values = Object.fromEntries(JOB_SETTINGS.filter((k) => body[k] !== undefined).map((k) => [k, body[k] as string | number]));
  const unused = sdcpp ? sdcppUnused(t.name, set) : unboundSettings(t, set, values);
  return unused.length ? { unused } : {};
}
/** Drops a job's files from its body once they are decoded, so no second copy waits out the queue and the run. */
function dropFiles(body: Record<string, unknown>): void {
  for (const name of FILE_FIELDS) delete body[name];
}
/** The most of a part's file one read gives, when a model is copied to another host. */
const PIECE = 32 * 1024 * 1024;
const MAX_SIDE = 8192;
const MAX_PIXELS = 36_000_000;
const MAX_RESOLUTION = 4096;
const BASE_DEFAULTS: Values = {
  negativePrompt: "", steps: 20, cfg: 1, sampler: "euler", scheduler: "simple", width: 1024, height: 1024, shift: 3, guidance: 3.5, scale: 2, maxSize: 4096, colorMatch: "lab",
  // Krea 2's second pass (host/workflows/krea2.json), which runs only when a recipe sets `refine`, its denoise.
  refineSteps: 8, refineSampler: "res_2s", refineScheduler: "bong_tangent", refineEta: 0.9,
  // Qwen-Image 2.1's APG and FreSca (host/workflows/qwen-image-2.1.json), which run only when a recipe sets `apg` or `fresca`.
  apgNormThreshold: 5, apgMomentum: 0, frescaLow: 1, frescaCutoff: 20,
};
/** The values a job starts from: the host's, then its template's, then its recipe's. */
const startValues = (t: Template, recipe: { defaults: Values }, extra: Values = {}): Values => ({ ...BASE_DEFAULTS, ...extra, ...t.defaults, ...recipe.defaults });
const IDLE_FREE_MS = 10 * 60_000;
/** How long one clip may take: a 14B model on a 24 GB card can take most of an hour. */
const VIDEO_TIMEOUT_MS = 2 * 60 * 60_000;
/** Sampling settings a job may set in place of its recipe's, checked as a recipe's defaults are (API.md, "Making images"). */
const JOB_SAMPLING = ["sampler", "scheduler", "shift", "guidance"];
const VIDEO_FIELDS = ["recipe", "prompt", "negativePrompt", "image", "drive", "extend", "tail", "source", "width", "height", "duration", "steps", "cfg", "seed", ...JOB_SAMPLING, "aspectRatio", "loras"];
/** A request names at most this many LoRA files of the host's for one job (API.md, "LoRAs for one job"): four LoRAs, each maybe a high and low noise pair. */
const MAX_REQUEST_LORAS = 8;
/**
 * A driving clip (`motion`), one to edit (`edit_video`) or one to upscale, at most: as JSON 64 MB; as a form's bytes
 * 1 GiB, as much as ComfyUI takes in one upload (API.md, "Sending files"). Only a driving clip's first seconds are used.
 */
const DRIVE_LIMIT = 64 * 1024 * 1024;
const FORM_CLIP_LIMIT = 1024 * 1024 * 1024;
/**
 * A clip to extend: the whole clip comes back with the new seconds joined on, and a minute at 1920×1088 passes
 * 64 MB. Its base64 (358 M characters) stays well under Node's longest string (536,870,888), as a JSON body holds it.
 */
const EXTEND_LIMIT = 256 * 1024 * 1024;
/** The longest clip a JSON answer carries: its base64, with the poster's, must fit one string of Node's. */
const ANSWER_LIMIT = 360 * 1024 * 1024;
/** The longest clip a form's answer carries, as bytes (API.md, "Sending files"): as much as ComfyUI takes in one upload. */
const FORM_ANSWER_LIMIT = 1024 * 1024 * 1024;
const MB = (n: number) => `${Math.round(n / 1024 / 1024)} MB`;
const CLIP_UPSCALE_FIELDS = ["recipe", "video", "scale", "maxSize", "colorMatch", "seed"];
/**
 * An upscaled clip's frames times its pixels, at most: ComfyUI holds every frame in system memory at 12 bytes a
 * pixel, so this is about 18 GB of frames (15 s at 24 fps from 720p to 1440p).
 */
const MAX_CLIP_UPSCALE_PIXELS = 1_500_000_000;
/**
 * The noise an edit starts from: the job's seed with the image. An image edited with the seed that made it would start
 * from its own noise, which hardens its contrast and texture and holds its pose.
 */
export const editSeed = (seed: number, image: Buffer) => createHash("sha256").update(`${seed}:`).update(image).digest().readUIntBE(0, 6);
/** SeedVR2 takes seeds up to 2^32 - 1. */
const UPSCALE_SEEDS = 2 ** 32;

const FIELDS: Record<"create" | "edit" | "upscale", string[]> = {
  create: ["recipe", "prompt", "negativePrompt", "width", "height", "aspectRatio", "count", "steps", "cfg", "seed", ...JOB_SAMPLING, "references", "loras"],
  edit: ["recipe", "prompt", "negativePrompt", "count", "steps", "cfg", "seed", ...JOB_SAMPLING, "references", "image", "mask", "replace", "loras"],
  upscale: ["recipe", "image", "scale", "maxSize", "colorMatch", "seed"],
};

/** A job's sampler, scheduler, shift and guidance, each in place of its recipe's for this job only. */
function jobSampling(body: Record<string, unknown>, values: Values): void {
  for (const k of JOB_SAMPLING) {
    if (body[k] === undefined) continue;
    checkDefault(k, body[k]);
    values[k] = body[k] as string | number;
  }
}

function int(body: Record<string, unknown>, key: string, min: number, max: number, step = 1): number | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max || v % step !== 0) {
    throw invalid(`${key} must be ${step > 1 ? `a multiple of ${step} ` : "a whole number "}from ${min} to ${max}.`);
  }
  return v;
}

/** `width:height`, from 1:4 to 4:1 for a clip, 1:8 to 8:1 for an image (as Lyrica's image tool takes). */
function aspectRatio(v: unknown, widest = 4): number | undefined {
  if (v === undefined) return undefined;
  const m = typeof v === "string" ? /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(v) : null;
  const r = m ? Number(m[1]) / Number(m[2]) : NaN;
  if (!Number.isFinite(r) || r < 1 / widest || r > widest) throw invalid(`aspectRatio must be width:height, from 1:${widest} to ${widest}:1.`);
  return r;
}

function num(body: Record<string, unknown>, key: string, min: number, max: number): number | undefined {
  const v = body[key];
  if (v === undefined) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) throw invalid(`${key} must be a number from ${min} to ${max}.`);
  return v;
}

/** A file field: a form's bytes, or base64 in JSON. */
function fileField(value: unknown, key: string, what: string): Buffer {
  if (Buffer.isBuffer(value)) return value;
  if (typeof value !== "string") throw invalid(`${key} must be ${what}.`);
  return Buffer.from(value, "base64");
}

/** An input image: a form's file or base64, at most 64 MB, and not too many pixels by its header. */
export function inputImage(value: unknown, key: string): Buffer {
  const data = fileField(value, key, "an image");
  if (data.length > IMAGE_LIMIT) throw invalid(`${key} is larger than ${IMAGE_LIMIT / 1024 / 1024} MB.`);
  const size = imageSize(data);
  if (!size) throw invalid(`${key} isn't a PNG, JPEG or WebP image.`);
  // A small file can claim a huge image; the header says how big it decodes.
  if (size.width < 1 || size.height < 1 || size.width > MAX_SIDE || size.height > MAX_SIDE || size.width * size.height > MAX_PIXELS) {
    throw invalid(`${key} may be at most ${MAX_SIDE} pixels a side and ${MAX_PIXELS / 1e6} megapixels.`);
  }
  return data;
}

/**
 * A clip's answer (API.md, "Making videos"): as a form, `video` and `poster` parts beside the json part, whose
 * `video` holds the clip's numbers; as JSON, the clip and poster in base64.
 */
async function sendClip(res: ServerResponse, form: boolean, video: Buffer, poster: Buffer | null, meta: Record<string, unknown>, rest: Record<string, unknown>): Promise<void> {
  const files = [{ name: "video", bytes: video, type: "video/mp4" }, ...(poster ? [{ name: "poster", bytes: poster, type: "image/png" }] : [])];
  await sendJob(res, form, { video: meta, ...rest }, files,
    () => ({ video: { mp4: video.toString("base64"), ...meta }, poster: poster ? poster.toString("base64") : null, ...rest }));
}

export class Images {
  readonly book: RecipeBook;
  parts: Part[] = [];
  /** Files being deleted with their recipe: a scan that still saw them proposes nothing from them. */
  private readonly removing = new Set<string>();
  private readonly runtime: Runtime;
  /** A ComfyUI per image GPU. */
  private readonly comfy: ComfyGpus;
  /** stable-diffusion.cpp, which makes the images in ComfyUI's place when it is set. */
  private readonly sdcpp: SdCpp | null;
  private readonly downloads: Downloads | null;
  /** The main models folder, where Headless Koharu's files are (its server reads only /models/lyrica/huggingface). */
  private readonly modelsDir: string;
  private readonly seedvr2Dir: string;
  /** The GPUs images and videos run on: each ComfyUI's, or stable-diffusion.cpp's one. */
  private readonly gpus: number[];
  /** Jobs given to each GPU and not yet done. */
  private readonly jobsOn = new Map<number, number>();
  private readonly log: Logger;
  private readonly idleTimer: NodeJS.Timeout;
  /** Each SeedVR2 part's link name in its folder. */
  private seedvr2Names = new Map<string, string>();

  /** Custom workflows; absent, the host keeps none. */
  private readonly workflows: Workflows | null;

  /** Headless Koharu runs here (NVIDIA hosts): its starter is listed with the image starters. */
  private readonly koharu: boolean;

  /** Whether this host has an engine for images; without one, its image starters aren't listed. */
  private readonly installed: boolean;
  private readonly installable: (id: EngineId) => boolean;

  constructor(o: { book: RecipeBook; workflows?: Workflows | null; runtime: Runtime; comfy: ComfyGpus; sdcpp?: SdCpp | null; downloads: Downloads | null; modelsDir: string; serving: string; log: Logger; koharu?: boolean; installed?: boolean; installable?: (id: EngineId) => boolean }) {
    this.book = o.book;
    this.koharu = !!o.koharu;
    this.installed = o.installed ?? true;
    this.installable = o.installable ?? (() => false);
    this.workflows = o.workflows ?? null;
    this.runtime = o.runtime;
    this.comfy = o.comfy;
    this.sdcpp = o.sdcpp ?? null;
    this.downloads = o.downloads;
    this.modelsDir = o.modelsDir;
    this.seedvr2Dir = join(o.serving, "seedvr2");
    this.gpus = this.sdcpp ? this.comfy.gpus.slice(0, 1) : this.comfy.gpus;
    this.log = o.log;
    mkdirSync(this.seedvr2Dir, { recursive: true });
    // ComfyUI keeps parts in memory after a job; free them once it has been idle a while.
    this.idleTimer = setInterval(() => void this.runtime.scheduler.unloadIdle("image", IDLE_FREE_MS), 60_000);
    this.idleTimer.unref();
  }

  close(): void {
    clearInterval(this.idleTimer);
  }

  /** A loaded image model's recipe name, from its scheduler id (`recipe:<id>` or `recipe:<id>@gpu<n>`); null for any other model. */
  recipeName(modelId: string): string | null {
    const id = /^recipe:([^@]+)/.exec(modelId)?.[1];
    return id ? (this.book.all().find((r) => r.id === id)?.name ?? null) : null;
  }

  /** The recipes in use, by scheduler id and name. */
  recipeModels(): { id: string; name: string }[] {
    return this.book.all().filter((r) => r.state === "confirmed").map((r) => ({ id: `recipe:${r.id}`, name: r.name }));
  }

  /** Apply side effects only for the snapshot accepted by the runtime. */
  publish(parts: Part[]): { parts: number; proposals: number } {
    const names = this.linkSeedvr2(parts);
    const before = this.book.all().length;
    try {
      const proposals = this.book.propose(parts.filter((p) => !this.removing.has(p.file)));
      this.parts = parts;
      this.seedvr2Names = names;
      return { parts: parts.length, proposals };
    } catch (error) {
      this.book.all().length = before;
      this.linkSeedvr2(this.parts);
      throw error;
    }
  }

  private files(): Set<string> {
    return new Set(this.parts.map((p) => p.file));
  }

  /**
   * SeedVR2's loaders find files by name in their own folder, so its parts
   * are linked into one (on the serving volume, read-only for ComfyUI). Two
   * parts with the same file name get links prefixed with a hash of their path.
   */
  /** A part's path as ComfyUI sees it: /models for the main folder, an extra folder's own mount otherwise (folders.ts). */
  private comfyPath(file: string): string {
    const f = this.runtime.folders.folderOf(file);
    return f === this.runtime.folders.main ? join("/models", file) : join(f.dir, file);
  }

  private linkSeedvr2(parts: Part[]): Map<string, string> {
    const files = parts.filter((p) => p.arch === "seedvr2").map((p) => p.file);
    const count = new Map<string, number>();
    for (const f of files) count.set(basename(f), (count.get(basename(f)) ?? 0) + 1);
    const names = new Map(files.map((f) => [f, count.get(basename(f))! > 1 ? `${createHash("sha256").update(f).digest("hex").slice(0, 8)}-${basename(f)}` : basename(f)]));
    const want = new Map([...names].map(([f, name]) => [name, this.comfyPath(f)]));
    for (const name of readdirSync(this.seedvr2Dir)) {
      let target: string | null = null;
      try {
        target = readlinkSync(join(this.seedvr2Dir, name));
      } catch {}
      if (want.get(name) !== target) unlinkSync(join(this.seedvr2Dir, name));
    }
    for (const [name, target] of want) {
      try {
        symlinkSync(target, join(this.seedvr2Dir, name));
      } catch {}
    }
    return names;
  }

  /**
   * A recipe as the API lists it. With stable-diffusion.cpp, it does only
   * what sd.cpp can run here. One too big for every image GPU does nothing.
   * Either way it says why when that's nothing.
   */
  private describe(r: Recipe, files: Set<string>) {
    const book = this.book.describe(r, files, !!this.sdcpp);
    // A recipe that does nothing takes no LoRA either.
    if ("unsupported" in book) return { ...book, takesLoras: [] };
    const t = this.book.templates.get(r.template)!;
    const unready = t.custom && this.workflows?.nodes ? this.workflowProblem(t, this.workflows.nodes) : null;
    if (unready) return { ...book, does: [], takesLoras: [], unsupported: unready };
    const d = { ...book, takesLoras: this.sdcpp ? [] : this.takesLoras(r).map((p) => p.file) };
    const reasons = r.parts.every((p) => p.file) ? this.gpus.map((gpu) => this.runtime.scheduler.neverFits({ model: this.asModel(r, gpu), gpu })) : [];
    const tooBig = reasons.length && reasons.every((x) => x) ? reasons[0]! : null;
    if (tooBig) return { ...d, does: [], unsupported: tooBig };
    if (!this.sdcpp) return d;
    try {
      sdcppArgs(r, (id) => this.runtime.folders.resolve(id));
    } catch (e) {
      return { ...d, does: [], unsupported: (e as Error).message };
    }
    return { ...d, does: r.does.filter((a) => a === "create") };
  }

  /** The built-in template a copied workflow came from, whose own nodes it may keep. */
  private baseOf(t: Template): Template | undefined {
    return t.custom?.base ? this.book.templates.get(t.custom.base) : undefined;
  }

  /** Why a custom workflow can't run against ComfyUI's node list, or null when it can. */
  private workflowProblem(t: Template, nodes: NodeList): string | null {
    const check = checkTemplate(t, nodes, this.baseOf(t));
    if (check.missingNodes?.length) return `Its workflow needs ComfyUI nodes this host doesn't have: ${check.missingNodes.join(", ")}.`;
    return check.problems.length ? `Its workflow can't run here: ${check.problems[0]}` : null;
  }

  /**
   * Checked again as a custom workflow's job starts, after ComfyUI has started and reported its nodes:
   * one saved before the host knew them may hold a node that writes files.
   */
  private checkBeforeRun(t: Template): void {
    if (!t.custom) return;
    const nodes = this.workflows?.nodes;
    const problem = nodes ? this.workflowProblem(t, nodes) : "ComfyUI hasn't reported its nodes yet.";
    if (problem) throw new HostError(503, "model_unavailable", problem);
  }

  /**
   * The LoRAs on this host a request may add to a recipe for one job: those whose architecture fits it,
   * other than the ones its template loads itself. A template that loads its own parts takes none.
   */
  private takesLoras(r: Recipe): Part[] {
    const t = this.book.templates.get(r.template);
    if (!t || t.loaders === "template") return [];
    const own = new Set(r.parts.map((p) => p.file));
    return this.parts.filter((p) => p.role === "lora" && loraFits(r.arch, p.arch) && !own.has(p.file));
  }

  /**
   * The LoRAs one job applies: the recipe's own, then `asked` (a request's `loras`), whose strength
   * replaces the recipe's for a LoRA it already has. Each with its part's slot, so an expert's LoRA goes onto that expert.
   */
  private jobLoras(r: Recipe, asked: unknown): Lora[] {
    const slotOf = (file: string) => this.parts.find((p) => p.file === file)?.slot ?? null;
    const out: Lora[] = r.loras.map((l) => ({ ...l, slot: slotOf(l.file) }));
    if (asked === undefined) return out;
    if (!Array.isArray(asked) || asked.length > MAX_REQUEST_LORAS) throw invalid(`loras must be a list of at most ${MAX_REQUEST_LORAS}.`);
    if (asked.length && this.sdcpp) throw invalid("This host makes images with stable-diffusion.cpp, which takes no LoRAs here.");
    const takes = new Set(this.takesLoras(r).map((p) => p.file));
    const seen = new Set<string>();
    for (const l of asked as { file?: unknown; strength?: unknown }[]) {
      if (!l || typeof l !== "object" || typeof l.file !== "string") throw invalid("Each of loras needs a file.");
      if (typeof l.strength !== "number" || !Number.isFinite(l.strength) || l.strength < -4 || l.strength > 4) throw invalid("A LoRA's strength must be a number from -4 to 4.");
      if (seen.has(l.file)) throw invalid("loras names a LoRA twice.");
      seen.add(l.file);
      const built = out.find((o) => o.file === l.file);
      if (built) built.strength = l.strength;
      else if (takes.has(l.file)) out.push({ file: l.file, strength: l.strength, slot: slotOf(l.file) });
      else throw invalid(`${basename(l.file)} isn't a LoRA on this host that this recipe takes.`);
    }
    return out;
  }

  private usedBy(file: string): string[] {
    return this.book.all().filter((r) => r.parts.some((p) => p.file === file) || r.loras.some((l) => l.file === file)).map((r) => r.id);
  }

  async route(req: IncomingMessage, res: ServerResponse, url: URL, method: string): Promise<boolean> {
    const path = url.pathname;
    const files = this.files();
    const record = this.runtime.record;

    if (path === "/host/v1/parts" && method === "GET") {
      sendJson(res, 200, { parts: this.parts.map((p) => ({ ...p, downloaded: record.has(p.file), usedBy: this.usedBy(p.file), vram: null })) });
      return true;
    }
    if (path === "/host/v1/recipes" && method === "GET") {
      const state = url.searchParams.get("state");
      sendJson(res, 200, { recipes: this.book.all().filter((r) => !state || r.state === state).map((r) => this.describe(r, files)) });
      return true;
    }
    if (path === "/host/v1/starters" && method === "GET") {
      sendJson(res, 200, {
        starters: [...this.starters().map((s) => ({ ...s, does: this.book.templates.get(s.template)?.does ?? [], parts: s.parts.map((p) => ({ ...p, present: this.have(p) !== null })) })),
          ...this.koharu ? [koharuStarter(this.modelsDir)] : this.installable("koharu") ? [{ ...koharuStarter(this.modelsDir), missing: "koharu" as const }] : []],
      });
      return true;
    }
    const install = path.match(/^\/host\/v1\/starters\/([\w.-]+)\/install$/);
    if (path === `/host/v1/starters/${KOHARU_STARTER}` && method === "DELETE" && (this.koharu || this.installable("koharu"))) return sendJson(res, 200, await this.removeKoharu()), true;
    if (install && method === "POST" && (this.koharu || this.installable("koharu")) && install[1] === KOHARU_STARTER) {
      sendJson(res, 200, { downloads: await this.downloadKoharu(req) });
      return true;
    }
    if (install && method === "POST") {
      const starter = this.starters().find((s) => s.id === install[1]);
      if (!starter) throw notFound("No such starter.");
      const body = await readJson(req);
      onlyFields(body, ["folder"]);
      // Its recipe is made once its downloads are accepted, so a refusal (no token, no room) leaves the starter to install.
      const first = this.book.all().some((r) => r.starter === starter.id) ? null
        : await this.download(starter.parts.filter((p) => !this.have(p) && !this.downloading(p)), req, body.folder);
      // Installing a starter again returns its recipe, and downloads only what's still missing.
      const { recipe, toDownload } = this.book.fromStarter(starter, (p) => this.have(p), (p) => this.downloading(p));
      const downloads = first ?? await this.download(toDownload, req, body.folder);
      sendJson(res, 200, { recipe: this.describe(recipe, files), downloads });
      return true;
    }
    const bulk = path.match(/^\/host\/v1\/recipes\/(confirm|ignore)$/);
    if (bulk && method === "POST") {
      const body = await readJson(req);
      onlyFields(body, ["ids"]);
      if (!Array.isArray(body.ids) || !body.ids.every((i) => typeof i === "string")) throw invalid("ids must be a list.");
      const { done, failed } = this.book.setState(body.ids as string[], bulk[1] === "confirm" ? "confirmed" : "ignored");
      sendJson(res, 200, { recipes: done.map((r) => this.describe(r, files)), failed });
      return true;
    }
    if (path === "/host/v1/recipes/import" && method === "POST") return this.importRecipe(req, res, files);
    if (path === "/host/v1/parts/content" && method === "GET") return this.partContent(url, res);
    const one = path.match(/^\/host\/v1\/recipes\/([0-9a-f-]{36})(?:\/(confirm|ignore|copy|download-parts|workflow|export))?$/);
    if (one) {
      const [, id, action] = one;
      if (action === "workflow") return this.recipeWorkflowRoute(req, res, method, id!);
      if (action === "export" && method === "GET") {
        const r = this.book.get(id!);
        const t = this.book.templates.get(r.template);
        if (!t) throw notFound(`This host has no template ${r.template}.`);
        return sendJson(res, 200, exportRecipe(r, t, this.parts, record)), true;
      }
      if (!action && method === "GET") return sendJson(res, 200, this.describe(this.book.get(id!), files)), true;
      if (!action && method === "PATCH") {
        const body = await readJson(req);
        return sendJson(res, 200, this.describe(this.book.patch(id!, body, this.parts), files)), true;
      }
      if (!action && method === "DELETE") return sendJson(res, 200, await this.remove(id!)), true;
      if (action === "confirm" || action === "ignore") {
        if (method !== "POST") return false;
        const { done, failed } = this.book.setState([id!], action === "confirm" ? "confirmed" : "ignored");
        if (failed[0]) throw failed[0].message === "No such recipe." ? notFound(failed[0].message) : invalid(failed[0].message);
        return sendJson(res, 200, this.describe(done[0]!, files)), true;
      }
      if (action === "copy" && method === "POST") {
        const body = await readJson(req);
        onlyFields(body, ["name"]);
        return sendJson(res, 200, this.describe(this.book.copy(id!, body.name), files)), true;
      }
      if (action === "download-parts" && method === "POST") {
        const r = this.book.get(id!);
        const missing = r.parts.filter((p) => !p.file && p.missing);
        const wanted = missing.map((p) => ({ role: p.role, slot: p.slot ?? undefined, ...p.missing!, sha256: p.missing!.sha256 ?? "" }));
        const downloads = await this.download(wanted, req);
        for (const p of missing) {
          p.file = starterPath(p.missing!);
          delete p.missing;
        }
        this.book.save();
        return sendJson(res, 200, { recipe: this.describe(r, files), downloads }), true;
      }
    }
    if (path === "/host/v1/workflows" || path.startsWith("/host/v1/workflows/")) return this.workflowRoute(req, res, path, method, files);
    const make = path.match(/^\/host\/v1\/images\/(create|edit|upscale)$/);
    if (make && method === "POST") {
      // A tagged job is readable from the start, so its client sees it queued while the request is read.
      await this.runtime.jobs.track(this.runtime.jobs.token(req), (job) => this.make(make[1] as "create" | "edit" | "upscale", req, res, job));
      return true;
    }
    if (path === "/host/v1/videos/create" && method === "POST") {
      await this.runtime.jobs.track(this.runtime.jobs.token(req), (job) => this.video(req, res, job));
      return true;
    }
    if (path === "/host/v1/videos/upscale" && method === "POST") {
      await this.runtime.jobs.track(this.runtime.jobs.token(req), (job) => this.upscaleClip(req, res, job));
      return true;
    }
    const job = path.match(/^\/host\/v1\/jobs\/([A-Za-z0-9_-]{16,64})$/);
    if (job && method === "GET") {
      const state = this.runtime.jobs.get(job[1]!);
      if (!state) throw notFound("No such job running.");
      return sendJson(res, 200, state), true;
    }
    return false;
  }

  /** A custom workflow as the API lists it; `full` adds its nodes, its check and the node types' inputs it uses. */
  private workflowInfo(t: Template, full = false) {
    const nodes = this.workflows?.nodes ?? null;
    const base = this.baseOf(t);
    const info = {
      name: t.name, label: t.custom!.name, from: t.custom!.from, base: t.custom!.base ?? null, made: t.custom!.made,
      revision: t.custom!.revision ?? 1, saved: t.custom!.saved ?? t.custom!.made, by: t.custom!.by ?? "app", does: t.does, arch: t.arch,
      loaders: t.loaders ?? null, video: t.video ?? null, references: t.references, files: t.files ?? [], layout: t.custom!.layout ?? null,
      recipes: this.book.all().filter((r) => r.template === t.name).map((r) => ({ id: r.id, name: r.name })), nodesChecked: !!nodes,
    };
    if (!full) return info;
    const used = new Set(Object.values(t.workflow).map((n) => n.class_type));
    return { ...info, workflow: t.workflow, ...checkTemplate(t, nodes, base), nodes: nodes ? Object.fromEntries([...used].filter((c) => nodes[c]).map((c) => [c, nodes[c]!.inputs])) : null };
  }

  /** The recipe parts of a workflow that loads its own files: those of them on this host, for sizing and "used by". */
  private ownFileParts(files: string[]) {
    return files.flatMap((f) => {
      const p = this.parts.find((x) => x.file === f);
      return p ? [{ role: p.role, slot: null, file: f, added: false }] : [];
    });
  }

  /** The custom workflow routes (API.md, "Custom workflows"). */
  private async workflowRoute(req: IncomingMessage, res: ServerResponse, path: string, method: string, files: Set<string>): Promise<boolean> {
    const store = this.workflows;
    if (!store) throw notFound("This host keeps no custom workflows.");
    if (this.sdcpp) throw invalid("This host makes images with stable-diffusion.cpp, which runs no ComfyUI workflows.");
    const templates = this.book.templates;
    const nodes = store.nodes;
    if (path === "/host/v1/workflows" && method === "GET") {
      return sendJson(res, 200, { workflows: [...templates.values()].filter((t) => t.custom).map((t) => this.workflowInfo(t)), nodesChecked: !!nodes }), true;
    }
    if (path === "/host/v1/workflows/nodes" && method === "GET") return sendJson(res, 200, { nodes }), true;
    if (path === "/host/v1/workflows/import" && method === "POST") {
      const body = await readJson(req, WORKFLOW_LIMIT);
      onlyFields(body, ["workflow", "name", "does"]);
      const draft = importWorkflow(body.workflow, label(body.name), customAction(body.does), this.parts);
      const check = checkTemplate({ workflow: draft.workflow, does: [draft.does], loaders: draft.loaders ?? undefined, parts: partSpecs(draft.parts), video: draft.video ?? undefined }, nodes);
      return sendJson(res, 200, { draft, ...check }), true;
    }
    if (path === "/host/v1/workflows" && method === "POST") {
      const body = await readJson(req, WORKFLOW_LIMIT);
      onlyFields(body, ["name", "does", "arch", "workflow", "loaders", "clipType", "video", "parts", "loras", "defaults", "layout"]);
      const name = label(body.name);
      const does = customAction(body.does);
      const workflow = parseWorkflow(body.workflow);
      if (body.loaders !== null && body.loaders !== undefined && body.loaders !== "template") throw invalid("loaders must be \"template\" or null.");
      const own = body.loaders === "template";
      if (body.clipType !== null && body.clipType !== undefined && (typeof body.clipType !== "string" || !/^[a-z0-9_]{1,32}$/.test(body.clipType))) throw invalid("clipType must be a ComfyUI CLIP type or null.");
      if (typeof body.arch !== "string" || !/^[\w.-]{1,40}$/.test(body.arch)) throw invalid("arch must be a short name.");
      const fileList = filesIn(workflow);
      const parts = own ? this.ownFileParts(fileList) : recipeParts(body.parts, this.parts);
      if (!own && !parts.some((p) => p.role === "checkpoint" || p.role === "diffusion")) throw invalid("parts must include the model: a checkpoint or a diffusion model.");
      const loras = own ? [] : this.customLoras(body.loras);
      const defaults = this.customDefaults(body.defaults);
      const video = does === "video" || does === "animate" ? videoSpec(body.video) : undefined;
      const references = referenceCount(workflow);
      const t: Template = {
        name: store.newName(templates), arch: body.arch, does: [does], checkpoint: parts.some((p) => p.role === "checkpoint"), clipType: (body.clipType as string | null) ?? null,
        ...(own ? { loaders: "template" as const } : {}), parts: own ? [] : partSpecs(parts), references, mask: false, ...(video ? { video } : {}), workflow,
        custom: { name, from: "import", made: new Date().toISOString(), ...withLayout(layoutOf(body.layout, workflow)) }, files: fileList,
      };
      const check = checkTemplate(t, nodes);
      if (check.problems.length) throw invalid(check.problems.join(" "));
      templates.set(t.name, store.save(t));
      const recipe = this.book.add({ name, state: "confirmed", arch: t.arch, template: t.name, does: [does], useFor: "both", parts, loras, defaults, base: null, starter: null });
      return sendJson(res, 200, { workflow: this.workflowInfo(t, true), recipe: this.describe(recipe, files) }), true;
    }
    if (path === "/host/v1/workflows/copy" && method === "POST") {
      const body = await readJson(req, WORKFLOW_LIMIT);
      onlyFields(body, ["recipe", "name", "workflow", "video", "layout"]);
      const name = label(body.name);
      const from = this.book.get(String(body.recipe ?? ""));
      const source = templates.get(from.template);
      if (!source) throw notFound(`This host has no template ${from.template}.`);
      if (!source.does.some((a) => CUSTOM_ACTIONS.includes(a))) throw invalid("Only workflows that make, edit or animate can be copied.");
      const baseName = source.custom ? source.custom.base : source.name;
      const t: Template = { ...structuredClone(source), name: store.newName(templates), custom: { name, from: "copy", made: new Date().toISOString(), ...(baseName ? { base: baseName } : {}) } };
      t.files = filesIn(t.workflow);
      const { recipe: _r, name: _n, ...edits } = body;
      const saved = this.updateWorkflow(t, edits, undefined, true);
      const recipe = this.book.copy(from.id, name);
      recipe.template = saved.name;
      this.book.save();
      return sendJson(res, 200, { workflow: this.workflowInfo(saved, true), recipe: this.describe(recipe, files) }), true;
    }
    const one = path.match(/^\/host\/v1\/workflows\/(custom-[0-9a-f]{8})(?:\/revisions(?:\/(\d{1,6})(\/restore)?)?)?$/);
    if (!one) return false;
    const t = templates.get(one[1]!);
    if (!t?.custom) throw notFound("No such workflow.");
    const revisionsPath = path.endsWith("/revisions");
    if (revisionsPath && method === "GET") {
      const list = [...store.revisions(t.name), t].map((r) => ({ revision: r.custom?.revision ?? 1, saved: r.custom?.saved ?? r.custom?.made ?? null, by: r.custom?.by ?? "app", name: r.custom?.name ?? "" }));
      return sendJson(res, 200, { current: t.custom.revision ?? 1, revisions: list.reverse() }), true;
    }
    if (one[2]) {
      const n = Number(one[2]);
      const old = n === (t.custom.revision ?? 1) ? t : store.revisions(t.name).find((r) => (r.custom?.revision ?? 1) === n);
      if (!old) throw notFound("No such revision.");
      if (!one[3] && method === "GET") return sendJson(res, 200, { revision: n, workflow: old.workflow, video: old.video ?? null, name: old.custom?.name ?? "", layout: old.custom?.layout ?? null }), true;
      if (one[3] && method === "POST") {
        const body = await readJson(req);
        onlyFields(body, ["by"]);
        const restored = this.updateWorkflow(t, { workflow: old.workflow, ...(old.video ? { video: old.video } : {}), name: old.custom?.name ?? t.custom.name, layout: old.custom?.layout ?? null }, body.by);
        return sendJson(res, 200, this.workflowInfo(restored, true)), true;
      }
      return false;
    }
    if (revisionsPath) return false;
    if (method === "GET") return sendJson(res, 200, this.workflowInfo(t, true)), true;
    if (method === "PUT") {
      const body = await readJson(req, WORKFLOW_LIMIT);
      onlyFields(body, ["name", "workflow", "video", "by", "layout"]);
      return sendJson(res, 200, this.workflowInfo(this.updateWorkflow(t, body, body.by), true)), true;
    }
    return false;
  }

  /**
   * A model's workflow (API.md, "Custom workflows"): the built-in template it runs on, or its own custom workflow.
   * GET reads it; PUT saves it, giving a model on a built-in template a workflow of its own first (the built-in stays
   * as shipped, for the other models on it and for updates); DELETE puts such a model back on the built-in.
   */
  private async recipeWorkflowRoute(req: IncomingMessage, res: ServerResponse, method: string, id: string): Promise<boolean> {
    const store = this.workflows;
    if (!store) throw notFound("This host keeps no custom workflows.");
    if (this.sdcpp) throw invalid("This host makes images with stable-diffusion.cpp, which runs no ComfyUI workflows.");
    const templates = this.book.templates;
    const r = this.book.get(id);
    const t = templates.get(r.template);
    if (!t) throw notFound(`This host has no template ${r.template}.`);
    if (method === "GET") return sendJson(res, 200, this.recipeWorkflowInfo(r, t)), true;
    if (method === "PUT") {
      const body = await readJson(req, WORKFLOW_LIMIT);
      onlyFields(body, ["workflow", "video", "by", "layout", "name"]);
      // `name` renames the model (its ID stays, so its calls, LoRAs and copies on other hosts are untouched); a custom
      // workflow's label follows it. On its own it changes nothing else: no revision, and a built-in stays a built-in.
      // It is checked first and saved last, so a save the workflow check refuses renames nothing.
      const name = body.name === undefined ? undefined : label(body.name);
      const rename = () => {
        if (name === undefined) return;
        r.name = name;
        this.book.save();
      };
      const nameOnly = Object.keys(body).every((k) => k === "name" || k === "by");
      if (t.custom) {
        if (nameOnly) {
          rename();
          const relabelled = store.relabel(t, r.name);
          templates.set(t.name, relabelled);
          return sendJson(res, 200, this.recipeWorkflowInfo(r, relabelled)), true;
        }
        const saved = this.updateWorkflow(t, body, body.by);
        rename();
        return sendJson(res, 200, this.recipeWorkflowInfo(r, saved)), true;
      }
      if (nameOnly) return rename(), sendJson(res, 200, this.recipeWorkflowInfo(r, t)), true;
      if (r.state !== "confirmed") throw invalid("Confirm the model first.");
      if (!t.does.some((a) => CUSTOM_ACTIONS.includes(a))) throw invalid("Only workflows that make, edit or animate can be edited.");
      // The model's own revision of the built-in: its name, the built-in as its base (whose blanks and nodes it may keep).
      const own: Template = { ...structuredClone(t), name: store.newName(templates), custom: { name: name ?? r.name, from: "copy", made: new Date().toISOString(), base: t.name } };
      own.files = filesIn(own.workflow);
      const { name: _n, ...edits } = body;
      const saved = this.updateWorkflow(own, edits, body.by, true);
      r.template = saved.name;
      if (name !== undefined) r.name = name;
      this.book.save();
      return sendJson(res, 200, this.recipeWorkflowInfo(r, saved)), true;
    }
    if (method === "DELETE") {
      const base = t.custom?.base ? templates.get(t.custom.base) : undefined;
      if (!t.custom || !base) throw invalid(t.custom ? "This workflow was imported: it has no template to go back to." : "This model is on its template already.");
      r.template = base.name;
      this.book.save();
      if (!this.book.all().some((o) => o.template === t.name)) {
        templates.delete(t.name);
        store.remove(t.name);
      }
      return sendJson(res, 200, this.recipeWorkflowInfo(r, base)), true;
    }
    return false;
  }

  /** A model's workflow as GET …/recipes/<id>/workflow gives it: a custom one in full, or the built-in template as it ships. */
  private recipeWorkflowInfo(r: Recipe, t: Template) {
    if (t.custom) return { ...this.workflowInfo(t, true), builtIn: false };
    const nodes = this.workflows?.nodes ?? null;
    const used = new Set(Object.values(t.workflow).map((n) => n.class_type));
    return {
      name: t.name, label: r.name, from: "template", base: t.name, made: null, revision: 0, saved: null, by: "app", does: t.does, arch: t.arch,
      loaders: t.loaders ?? null, video: t.video ?? null, references: t.references, files: [], layout: null, recipes: [{ id: r.id, name: r.name }], nodesChecked: !!nodes,
      workflow: t.workflow, problems: [], missingNodes: nodes ? [...used].filter((c) => !nodes[c]) : null,
      nodes: nodes ? Object.fromEntries([...used].filter((c) => nodes[c]).map((c) => [c, nodes[c]!.inputs])) : null, builtIn: true,
    };
  }

  /**
   * A new version of a custom workflow: its nodes, clip settings or name changed, checked as any save, the version it
   * replaces kept as a revision. `by` "lyrica" marks a change Lyrica made at the user's word. `first`: the workflow's
   * first save (a model's own revision of a built-in, or a copy), revision 1 with nothing to keep.
   */
  private updateWorkflow(t: Template, body: Record<string, unknown>, by: unknown, first = false): Template {
    const store = this.workflows!;
    const templates = this.book.templates;
    const base = t.custom!.base ? templates.get(t.custom!.base) : undefined;
    const workflow = body.workflow === undefined ? t.workflow : parseWorkflow(body.workflow);
    const video = body.video === undefined ? t.video : videoSpec(body.video);
    if (video && !t.video) throw invalid("This workflow doesn't make videos.");
    // A layout not sent keeps the nodes that are still there where they were.
    const { layout: _old, ...custom } = t.custom!;
    const layout = layoutOf(body.layout === undefined ? t.custom!.layout : body.layout, workflow);
    const next: Template = { ...t, workflow, ...(video ? { video } : {}), files: filesIn(workflow), custom: { ...custom, ...(body.name !== undefined ? { name: label(body.name) } : {}), ...withLayout(layout) } };
    next.references = referenceCount(workflow);
    keepChain(next, base);
    const check = checkTemplate(next, store.nodes, base);
    if (check.problems.length) throw invalid(check.problems.join(" "));
    const saved = store.save(next, first ? undefined : t, by === "lyrica" ? "lyrica" : "app");
    templates.set(t.name, saved);
    // A workflow that loads its own files: its recipes' parts follow the files it now names.
    if (saved.loaders === "template" && t.custom!.from === "import") {
      for (const r of this.book.all().filter((r) => r.template === t.name)) r.parts = this.ownFileParts(saved.files ?? []);
      this.book.save();
    }
    return saved;
  }

  private customLoras(v: unknown): { file: string; strength: number }[] {
    if (v === undefined) return [];
    if (!Array.isArray(v) || v.length > 8) throw invalid("loras must be a list of at most 8.");
    return v.map((l: Record<string, unknown>) => {
      const p = this.parts.find((x) => x.file === l?.file && x.role === "lora");
      if (!p) throw invalid(`${String(l?.file)} isn't a LoRA on this host.`);
      if (typeof l.strength !== "number" || l.strength < -4 || l.strength > 4) throw invalid("A LoRA's strength must be a number from -4 to 4.");
      return { file: p.file, strength: l.strength };
    });
  }

  private customDefaults(v: unknown): Record<string, string | number> {
    if (v === undefined) return {};
    if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid("defaults must be an object.");
    for (const [k, x] of Object.entries(v)) {
      if (!DEFAULT_KEYS.includes(k)) throw invalid(`Unknown default: ${k}.`);
      checkDefault(k, x);
    }
    return { ...(v as Record<string, string | number>) };
  }

  /**
   * The starters this host can run: a starter for one backend only shows on hosts using it, and an sd.cpp host
   * lists none whose template sd.cpp can't run (Qwen-Image-Edit, SeedVR2). A host with neither lists those of the
   * one it could install, each naming it as `missing`, or none.
   */
  private starters(): (Starter & { missing?: EngineId })[] {
    const backend = this.sdcpp || (!this.installed && this.installable("sdcpp")) ? "sdcpp" : "comfyui";
    if (!this.installed && !this.installable(backend)) return [];
    return this.book.starters.filter((s) => (!s.backend || s.backend === backend) && (backend !== "sdcpp" || sdcppRuns(s.template)))
      .map((s) => (this.installed ? s : { ...s, missing: backend }));
  }

  /** Whether a starter part is already queued or downloading. */
  private downloading(p: Starter["parts"][number]): boolean {
    const dest = starterPath(p);
    return !!this.downloads?.inFlight.has(dest);
  }

  /** A starter part already here: at its download path, or a downloaded file with its checksum. */
  private have(p: Starter["parts"][number]): string | null {
    const dest = starterPath(p);
    if (this.parts.some((x) => x.file === dest)) return dest;
    for (const r of this.runtime.record.values()) if (p.sha256 && r.sha256 === p.sha256 && this.runtime.folders.recorded(r)) return r.path;
    return null;
  }

  /** Starts downloads for parts, grouped by repository, after checking each against its known-good checksum. */
  /**
   * Headless Koharu's files not here yet, each at its pinned commit and checked against the hub's SHA-256 before it
   * starts; the download checks every byte against it. The server reads them as they are.
   */
  private async downloadKoharu(req: IncomingMessage): Promise<unknown[]> {
    if (!this.downloads) throw new HostError(503, "unavailable", "The download service isn't running.");
    const token = typeof req.headers["x-hub-token"] === "string" && req.headers["x-hub-token"] ? req.headers["x-hub-token"] : undefined;
    const missing = KOHARU_FILES.filter((f) => !koharuFileHere(this.modelsDir, f));
    const made: unknown[] = [];
    for (const repo of new Set(missing.map((f) => `${f.repo}@${f.revision}`))) {
      const group = missing.filter((f) => `${f.repo}@${f.revision}` === repo), { repo: name, revision } = group[0]!;
      const listing = await this.downloads.list("huggingface", name, revision, token);
      for (const f of group) {
        const there = listing.files.find((x: { path: string }) => x.path === f.file) as { sha256?: string } | undefined;
        if (!there) throw new HostError(404, "not_found", `${f.file} isn't in ${name} at ${revision.slice(0, 7)} any more.`);
        if (there.sha256 && there.sha256 !== f.sha256) throw new HostError(403, "refused", `${name}/${f.file} on the hub isn't the known-good file.`);
      }
      // Headless Koharu reads only the main folder's lyrica/huggingface (its Dockerfile's KOHARU_MODELS).
      made.push(...(await this.downloads.request({ source: "huggingface", repo: name, revision, files: group.map((f) => f.file), folder: this.runtime.folders.main.name }, token)).downloads);
    }
    return made;
  }

  /** Downloads parts into the models folder named, or the one with the most free space (docs/briefs/models-folders.md). */
  private async download(parts: { source: string; repo: string; path: string; sha256: string }[], req: IncomingMessage, folder?: unknown): Promise<unknown[]> {
    if (!parts.length) return [];
    if (!this.downloads) throw new HostError(503, "unavailable", "The download service isn't running.");
    // Hugging Face's or ModelScope's token, and Civitai's apart: each goes only to its own hub's parts.
    const header = (name: string) => (typeof req.headers[name] === "string" && req.headers[name] ? (req.headers[name] as string) : undefined);
    const tokenFor = (source: string) => (source === "civitai" ? header("x-civitai-token") : source === "url" ? undefined : header("x-hub-token"));
    const groups = new Map<string, typeof parts>();
    for (const p of parts) groups.set(`${p.source} ${p.repo}`, [...(groups.get(`${p.source} ${p.repo}`) ?? []), p]);
    const made: unknown[] = [];
    for (const group of groups.values()) {
      const { source, repo } = group[0]!;
      const token = tokenFor(source);
      if (source === "huggingface" || source === "modelscope" || source === "civitai") {
        const listing = await this.downloads.list(source, repo, undefined, token);
        for (const p of group) {
          const f = listing.files.find((x: { path: string }) => x.path === p.path);
          if (!f) throw new HostError(404, "not_found", `${p.path} isn't in ${repo} any more.`);
          if (p.sha256 && f.sha256 && f.sha256 !== p.sha256) throw new HostError(403, "refused", `${p.path} on the hub isn't the known-good file.`);
        }
      }
      const res = await this.downloads.request({ source, repo, files: group.map((p) => p.path), ...(folder === undefined ? {} : { folder }) }, token);
      made.push(...res.downloads);
    }
    return made;
  }

  /**
   * A model copied from another host (API.md, "Copying a model to another host"): its recipe, and its custom
   * workflow if it has one, made here as confirmed, each file placed (here already, downloaded from its hub, or
   * copied from the other host by lyricad). `check` only plans. Copying the same model again gives back the same
   * one, fetching only what is still missing.
   */
  private async importRecipe(req: IncomingMessage, res: ServerResponse, files: Set<string>): Promise<boolean> {
    const body = await readJson(req, WORKFLOW_LIMIT);
    onlyFields(body, ["recipe", "workflow", "files", "check", "folder"]);
    const b = readBundle(body);
    const templates = this.book.templates;
    const w = b.workflow;
    if (w && (!this.workflows || this.sdcpp)) throw invalid("This host runs no custom ComfyUI workflows, and this model has one.");
    // The built-in it runs on here: its own, or the one its custom workflow was made from. An import has none.
    const baseName = w ? (w.from === "copy" ? w.base : null) : b.recipe.template;
    const base = baseName ? templates.get(baseName) : undefined;
    if (baseName && (!base || base.custom)) throw invalid(`This host has no template ${baseName}. Update it, then copy again.`);
    // Its defaults within the limits of the template it runs on here (a copy of a template keeps its maxSide). A starter
    // may also fill a blank of its template no request sets (P-H3-Image's sigmas and editMegapixels): a copy keeps those.
    const blanks = base ? JSON.stringify(base.workflow) : "";
    for (const [k, v] of Object.entries(b.recipe.defaults)) {
      // Only old custom Qwen copies still use the encoder's resolution.
      if (k === "resolution" && baseName === "qwen-image-2.1") {
        if (!w) delete b.recipe.defaults[k];
        else if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_RESOLUTION) throw invalid("Invalid encoder resolution.");
      } else if (DEFAULT_KEYS.includes(k) || (k === "editMegapixels" && base && hasEditLimit(base))) checkDefault(k, v, base?.maxSide);
      else if (!blanks.includes(`"$${k}"`)) throw invalid(`Unknown default: ${k}.`);
      else if (!(typeof v === "number" && Number.isFinite(v)) && !(typeof v === "string" && v.length <= 4096)) throw invalid(`${k} must be a number or text.`);
    }
    const existing = this.book.all().find((r) => r.copiedFrom === b.recipe.id);
    // The files other models wait for keep their paths; this model's own are where the first copy put them.
    const filesOf = (r: Recipe) => [...r.parts.flatMap((p) => (p.file ? [p.file] : [])), ...r.loras.map((l) => l.file), ...(templates.get(r.template)?.files ?? [])];
    const known = existing ? new Set(filesOf(existing)) : null;
    const coming = new Map<string, number | null>(this.book.all().filter((r) => r !== existing).flatMap(filesOf).map((f) => [f, null]));
    for (const [path, { size }] of this.downloads?.inFlight ?? []) coming.set(path, size);
    for (const f of known ?? []) coming.delete(f);
    const placed = place(b, this.parts, this.runtime.record, coming);
    const t = w ? this.copiedTemplate(b, placed, base) : base!;
    const check = w ? checkTemplate(t, this.workflows!.nodes, base) : { problems: [], missingNodes: null };
    if (body.check === true) {
      return sendJson(res, 200, { placed, ...check, existing: existing ? this.describe(existing, files) : null }), true;
    }
    if (check.problems.length) throw invalid(check.problems.join(" "));
    // Downloads first: a file its hub won't give (gone, changed or gated) is copied instead.
    const taken = new Set(this.parts.map((p) => p.file));
    const switchToCopy = (p: Placed) => {
      if (!p.size || !copyable(p.file)) Object.assign(p, { how: "unavailable", to: p.file, reason: "Its hub didn't give it, and it can't be copied." });
      else Object.assign(p, { how: "copy", to: copyPath(p.file, p.size, taken, coming) });
    };
    // Copying again keeps the places the first copy chose.
    if (known) for (const p of placed) if (p.how === "download" && !known.has(p.to)) switchToCopy(p);
    const downloads: unknown[] = [];
    const groups = new Map<string, Placed[]>();
    for (const p of placed.filter((x) => x.how === "download" && !this.downloads?.inFlight.has(x.to))) {
      const key = `${p.origin!.source} ${p.origin!.repo}`;
      groups.set(key, [...(groups.get(key) ?? []), p]);
    }
    for (const group of groups.values()) {
      try {
        downloads.push(...(await this.download(group.map((p) => ({ ...p.origin!, sha256: p.sha256 ?? "" })), req, body.folder)));
      } catch {
        for (const p of group) switchToCopy(p);
      }
    }
    let recipe = existing;
    if (!recipe) {
      const to = new Map(placed.map((p) => [p.file, p.to]));
      const made = w ? this.copiedTemplate(b, placed, base) : base!;
      if (w) templates.set(made.name, this.workflows!.save(made));
      const parts = b.recipe.parts.map((p) => ({ role: p.role, slot: p.slot, file: p.file ? to.get(p.file) ?? p.file : null, added: p.added, ...(p.file === null && p.missing ? { missing: p.missing } : {}) }));
      const starter = !w && b.recipe.starter && !this.book.all().some((r) => r.starter === b.recipe.starter) ? b.recipe.starter : null;
      recipe = this.book.add({
        name: b.recipe.name, state: "confirmed", arch: made.arch, template: made.name, does: made.does, useFor: b.recipe.useFor, parts,
        loras: b.recipe.loras.map((l) => ({ file: to.get(l.file) ?? l.file, strength: l.strength })), defaults: b.recipe.defaults, base: null, starter, copiedFrom: b.recipe.id,
        ...(b.recipe.longestSeconds ? { longestSeconds: b.recipe.longestSeconds } : {}),
      });
    }
    const copies = placed.filter((p) => p.how === "copy" && !files.has(p.to)).map((p) => ({ file: p.file, name: basename(p.to), size: p.size, to: p.to }));
    this.log("recipe copied here", { files: placed.length, copies: copies.length });
    return sendJson(res, 200, { recipe: this.describe(recipe, files), placed, downloads, copies, missingNodes: check.missingNodes }), true;
  }

  /** A copied model's custom workflow as this host will keep it: its files where they are here. Not saved. */
  private copiedTemplate(b: ReturnType<typeof readBundle>, placed: Placed[], base: Template | undefined): Template {
    const w = b.workflow!;
    const workflow = moveFiles(parseWorkflow(w.workflow), new Map(placed.map((p) => [p.file, p.to])));
    const name = this.workflows!.newName(this.book.templates);
    const made = new Date().toISOString();
    const layout = withLayout(layoutOf(w.layout, workflow));
    if (base) {
      const video = base.video && w.video ? videoSpec(w.video) : base.video;
      const copy: Template = { ...structuredClone(base), name, workflow, references: referenceCount(workflow), ...(video ? { video } : {}), files: filesIn(workflow), custom: { name: label(w.label), from: "copy", made, base: base.name, ...layout } };
      return keepChain(copy, base), copy;
    }
    const does = customAction(w.does);
    if (!/^[\w.-]{1,40}$/.test(w.arch)) throw invalid("arch must be a short name.");
    if (w.clipType !== null && !/^[a-z0-9_]{1,32}$/.test(w.clipType)) throw invalid("clipType must be a ComfyUI CLIP type or null.");
    const own = w.loaders === "template";
    const parts = b.recipe.parts.map((p) => ({ ...p, file: p.file }));
    const video = does === "video" || does === "animate" ? videoSpec(w.video) : undefined;
    return {
      name, arch: w.arch, does: [does], checkpoint: parts.some((p) => p.role === "checkpoint"), clipType: w.clipType, ...(own ? { loaders: "template" as const } : {}),
      parts: own ? [] : partSpecs(parts), references: referenceCount(workflow), mask: false, ...(video ? { video } : {}), workflow,
      custom: { name: label(w.label), from: "import", made, ...layout }, files: filesIn(workflow),
    };
  }

  /**
   * Up to 32 MiB of one part's file from `offset`, as bytes: how lyricad carries a file to another host when a model
   * is copied there. Only image parts this host found in its models folder.
   */
  private partContent(url: URL, res: ServerResponse): boolean {
    const part = this.parts.find((p) => p.file === url.searchParams.get("file"));
    if (!part) throw notFound("No such part on this host.");
    const full = this.runtime.folders.resolve(part.file);
    const size = statSync(full).size;
    const offset = Number(url.searchParams.get("offset") ?? 0);
    const length = Number(url.searchParams.get("length") ?? PIECE);
    if (!Number.isSafeInteger(offset) || offset < 0 || offset > size) throw invalid("offset must be a byte count within the file.");
    if (!Number.isSafeInteger(length) || length < 1 || length > PIECE) throw invalid(`length must be from 1 to ${PIECE} bytes.`);
    const n = Math.min(length, size - offset);
    res.writeHead(200, { "content-type": "application/octet-stream", "content-length": String(n), "cache-control": "no-store", "x-file-size": String(size) });
    if (!n) return res.end(), true;
    // Closes the file when the reader goes away, and the answer when the file can't be read.
    pipeline(createReadStream(full, { start: offset, end: offset + n - 1 }), res, () => {});
    return true;
  }

  /** Headless Koharu's files, those the host downloaded (the agent deletes only what it downloaded); the rest are kept, with why. */
  private async removeKoharu() {
    const deleted: string[] = [], kept: { file: string; reason: string }[] = [];
    for (const f of KOHARU_FILES) {
      const file = `lyrica/huggingface/${f.repo}/${f.file}`;
      if (!koharuFileHere(this.modelsDir, f)) continue;
      if (!this.runtime.record.has(file)) { kept.push({ file, reason: "Not downloaded by the host." }); continue; }
      try {
        await this.downloads!.remove(file);
        this.parts = this.parts.filter((p) => p.file !== file);
        deleted.push(file);
      } catch (e) {
        kept.push({ file, reason: e instanceof HostError ? e.message : "File not deleted." });
      }
    }
    if (deleted.length) await this.downloads!.afterRemoval();
    return { deleted, kept };
  }

  private async remove(id: string) {
    const template = this.book.get(id).template;
    const { candidates, kept } = this.book.remove(id);
    // A custom workflow goes with its last recipe, revisions and all.
    if (this.book.templates.get(template)?.custom && !this.book.all().some((r) => r.template === template)) {
      this.book.templates.delete(template);
      this.workflows?.remove(template);
    }
    const deleted: string[] = [];
    for (const file of candidates) this.removing.add(file);
    try {
      for (const file of candidates) {
        if (this.runtime.models.some((m) => m.id === file)) {
          kept.push({ file, reason: "Also a chat model." });
          continue;
        }
        try {
          await this.downloads!.remove(file);
          this.parts = this.parts.filter((p) => p.file !== file);
          deleted.push(file);
        } catch (e) {
          kept.push({ file, reason: e instanceof HostError ? e.message : "File not deleted." });
        }
      }
    } finally {
      for (const file of candidates) this.removing.delete(file);
    }
    if (deleted.length) await this.downloads!.afterRemoval();
    return { deleted, kept };
  }

  private async make(action: "create" | "edit" | "upscale", req: IncomingMessage, res: ServerResponse, job: JobProgress): Promise<void> {
    const { body, form } = await readJob(req, 4 * IMAGE_BASE64 + 1024 * 1024);
    onlyFields(body, FIELDS[action]);
    if (typeof body.recipe !== "string") throw invalid("recipe is missing.");
    const recipe = this.book.all().find((r) => r.id === body.recipe && r.state === "confirmed");
    if (!recipe || !this.book.ready(recipe, this.files())) throw notFound("No confirmed, ready recipe with that ID.");
    if (!recipe.does.includes(action)) throw invalid(`That recipe doesn't ${action} images.`);
    if (this.sdcpp && action !== "create") throw invalid(`This host makes images with stable-diffusion.cpp, which can't ${action} images here.`);
    const sdArgs = this.sdcpp ? sdcppArgs(recipe, (id) => this.runtime.folders.resolve(id), this.sdcpp.card(), (file) => statSync(this.runtime.folders.resolve(file)).size) : null;
    const template = this.book.templates.get(recipe.template)!;
    const loras = this.jobLoras(recipe, body.loras);

    const values = startValues(template, recipe);
    const uploads: Record<string, Buffer> = {};
    if (action !== "upscale") {
      if (typeof body.prompt !== "string" || !body.prompt) throw invalid("prompt is missing.");
      values.prompt = body.prompt;
      if (body.negativePrompt !== undefined) {
        if (typeof body.negativePrompt !== "string") throw invalid("negativePrompt must be text.");
        values.negativePrompt = body.negativePrompt;
      }
      values.count = int(body, "count", 1, 16) ?? 1;
      // A template that makes one image a job (P-H3-Image's latent can't be batched) says so rather than making fewer.
      if (Number(values.count) > 1 && !JSON.stringify(template.workflow).includes('"$count"')) throw invalid("This recipe makes one image at a time: ask for one.");
      values.steps = int(body, "steps", 1, 150) ?? values.steps!;
      values.cfg = num(body, "cfg", 0, 30) ?? values.cfg!;
    jobSampling(body, values);
      if (action === "create") {
        const max = template.maxSide ?? 2048;
        const ratio = aspectRatio(body.aspectRatio, 8);
        if (ratio !== undefined && (body.width !== undefined || body.height !== undefined)) throw invalid("Give a size or an aspect ratio, not both.");
        if (ratio !== undefined) {
          // The recipe's area in that shape: both sides scaled by one factor to fit the template's limit (or
          // reach 256), so the shape holds, then put on a 16-pixel grid.
          const area = Number(values.width) * Number(values.height);
          let w = Math.sqrt(area * ratio), h = Math.sqrt(area / ratio);
          const fit = Math.min(1, max / Math.max(w, h));
          w *= fit; h *= fit;
          const grow = Math.max(1, 256 / Math.min(w, h));
          w *= grow; h *= grow;
          const snap = (n: number) => Math.min(max, Math.max(256, Math.round(n / 16) * 16));
          values.width = snap(w);
          values.height = snap(h);
        }
        values.width = int(body, "width", 256, max, 16) ?? values.width!;
        values.height = int(body, "height", 256, max, 16) ?? values.height!;
        const mp = template.maxMegapixels;
        if (mp && Number(values.width) * Number(values.height) > mp * 1e6) throw invalid(`This recipe makes at most ${mp} megapixels: ask for a smaller size.`);
      }
      const refs = body.references;
      if (refs !== undefined) {
        if (!Array.isArray(refs) || refs.length > template.references) {
          throw invalid(template.references ? `At most ${template.references} references.` : "This recipe doesn't take reference images.");
        }
        refs.forEach((r, i) => (uploads[`reference${i + 1}`] = inputImage(r, "references")));
      }
      const needed = referenceCount(template.workflow, true);
      if ((Array.isArray(refs) ? refs.length : 0) < needed) {
        throw invalid(`This recipe's workflow takes ${needed} reference image${needed > 1 ? "s" : ""}.`);
      }
    }
    if (action === "edit" || action === "upscale") uploads.image = inputImage(body.image, "image");
    if (action === "edit" && body.mask !== undefined) {
      if (!template.mask) throw invalid("This recipe doesn't take a mask.");
      uploads.mask = inputImage(body.mask, "mask");
    }
    if (body.replace !== undefined && (typeof body.replace !== "boolean" || (body.replace && !uploads.mask))) throw invalid("replace must be true or false, and true only with a mask.");
    // The text encoder sees the edited image, except where a masked part is replaced: then only the prompt
    // and references guide it, so the model draws the new thing rather than reshaping what was there.
    if (action === "edit" && !body.replace) values.seen = 1;
    // A photo is edited at its own size, from one megapixel to the recipe's most: smaller loses its skin and fabric texture.
    if (action === "edit" && values.editMegapixels !== undefined) {
      const size = imageSize(uploads.image!)!;
      values.editSize = Math.min(Number(values.editMegapixels), Math.max(1, (size.width * size.height) / 1024 ** 2));
    }
    if (action === "upscale") {
      const scale = num(body, "scale", 1, 4) ?? Number(values.scale);
      values.maxSize = int(body, "maxSize", 256, 8192) ?? values.maxSize!;
      if (body.colorMatch !== undefined && !COLOR_MATCH.includes(body.colorMatch as string)) throw invalid(`colorMatch must be one of ${COLOR_MATCH.join(", ")}.`);
      values.colorMatch = (body.colorMatch as string) ?? values.colorMatch!;
      const size = imageSize(uploads.image!)!;
      values.resolution = Math.min(MAX_RESOLUTION, Math.round(Math.min(size.width, size.height) * scale));
      for (const p of recipe.parts) if (p.file) values[`${p.role}Name`] = this.seedvr2Names.get(p.file) ?? basename(p.file);
    }
    values.seed = action === "upscale" ? int(body, "seed", 0, UPSCALE_SEEDS - 1) ?? randomInt(UPSCALE_SEEDS) : int(body, "seed", 0, 2 ** 48) ?? randomInt(2 ** 47);

    dropFiles(body);
    const started = Date.now();
    const gpu = this.pick(recipe);
    const model = this.asModel(recipe, gpu);
    const comfy = this.comfy.byGpu.get(gpu)!;
    // A client that goes away cancels its job, queued or running.
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const scheduler = this.runtime.scheduler;
    const sdcpp = this.sdcpp;
    if (sdcpp && sdArgs) sdcpp.prepare(model.id, sdArgs);
    // stable-diffusion.cpp reports no steps: its job only says it runs.
    const { pngs, sampling } = await this.on(gpu, () => scheduler.run(model, "image", () => {
      job.running();
      return this.measure(template, model, async (): Promise<{ pngs: Buffer[]; sampling?: Sampling }> =>
        sdcpp ? { pngs: await sdcpp.create(model.id, recipe.template, values, abort.signal) } : comfy.run(uploads, (names) => {
          this.checkBeforeRun(template);
          const parts = recipe.parts.filter((p): p is typeof p & { file: string } => !!p.file);
          return fill(template, parts, loras, { ...values, ...names, ...(action === "edit" ? { seed: editSeed(Number(values.seed), uploads.image!) } : {}) });
        }, abort.signal, job.progress));
    }, gpu, abort.signal, job.queue));
    if (!pngs.length) throw new HostError(503, "model_unavailable", `${sdcpp ? "stable-diffusion.cpp" : "ComfyUI"} returned no image.`);
    const seconds = (Date.now() - started) / 1000;
    this.runtime.count(recipe.id, { requests: 1, images: pngs.length, seconds });
    this.log("image", { recipe: recipe.id, action, images: pngs.length });
    const images = pngs.map((png, i) => {
      const size = imageSize(png);
      // sd.cpp makes each image of a batch from the next seed, so each is reproducible alone; ComfyUI's share one.
      const seed = sdcpp ? Number(values.seed) + i : values.seed;
      return { width: size?.width ?? null, height: size?.height ?? null, seed };
    });
    const answer = { images, ...appliedLoras(loras), seconds, ...samplingField(sampling), ...unusedField(template, body, values, !!sdcpp) };
    // As a form, each image is an `images` part, in the order `images` lists them.
    await sendJob(res, form, answer, pngs.map((png) => ({ name: "images", bytes: png, type: "image/png" })),
      () => ({ ...answer, images: images.map((m, i) => ({ png: pngs[i]!.toString("base64"), ...m })) }));
  }

  /**
   * One clip from a video recipe: from the prompt alone (`video`), from a
   * first frame (`animate`), or from an image moved as a driving clip moves
   * (`motion`), or a clip edited as the prompt says (`edit_video`, from `source`). The template times it: the duration becomes the model's frame
   * count, and width and height multiples of its size step. Past its longest
   * clip, or with `extend` (a clip to add to), a template with a continuation
   * chains clips into one (clipPlan).
   */
  private async video(req: IncomingMessage, res: ServerResponse, job: JobProgress): Promise<void> {
    // An image and a driving clip, or a clip to extend alone.
    const { body, form } = await readJob(req, Math.max(2 * IMAGE_BASE64 + Math.ceil(DRIVE_LIMIT / 3) * 4, Math.ceil(EXTEND_LIMIT / 3) * 4) + 1024 * 1024,
      2 * IMAGE_LIMIT + FORM_CLIP_LIMIT + 1024 * 1024);
    onlyFields(body, VIDEO_FIELDS);
    const clipLimit = form ? FORM_CLIP_LIMIT : DRIVE_LIMIT;
    const answerLimit = form ? FORM_ANSWER_LIMIT : ANSWER_LIMIT;
    if (typeof body.recipe !== "string") throw invalid("recipe is missing.");
    const recipe = this.book.all().find((r) => r.id === body.recipe && r.state === "confirmed");
    if (!recipe || !this.book.ready(recipe, this.files())) throw notFound("No confirmed, ready recipe with that ID.");
    const extending = body.extend !== undefined;
    // `extend` is only the clip's end, and the answer only the new seconds: the caller joins them on, so a clip of any length extends.
    if (body.tail !== undefined && (typeof body.tail !== "boolean" || !extending)) throw invalid("tail is true or false, with extend.");
    const tail = body.tail === true;
    if (extending && (body.image !== undefined || body.drive !== undefined)) throw invalid("extend takes no image or driving clip: the clip's own last frames start the next.");
    if (body.source !== undefined && (extending || body.image !== undefined || body.drive !== undefined)) throw invalid("source takes no image, driving clip or clip to extend: the edit is of that clip alone.");
    const action: Action = body.source !== undefined ? "edit_video" : body.drive !== undefined ? "motion" : body.image === undefined ? "video" : "animate";
    if (!extending && !recipe.does.includes(action)) {
      throw invalid(action === "motion" ? (recipe.does.some((a) => a === "video" || a === "animate") ? "That recipe doesn't move an image as a clip does." : "That recipe doesn't make videos.")
        : action === "edit_video" ? "That recipe doesn't edit clips."
        : recipe.does.includes("edit_video") ? "That recipe edits a clip: give it source."
        : recipe.does.includes("motion") ? "That recipe moves an image as a clip does: give it both."
        : recipe.does.includes("animate") ? "That recipe animates an image: give it one." : recipe.does.includes("video") ? "That recipe doesn't animate images." : "That recipe doesn't make videos.");
    }
    if (action === "motion" && body.image === undefined) throw invalid("image is missing: the one whose subject moves.");
    if (this.sdcpp) throw invalid("This host makes images with stable-diffusion.cpp, which can't make videos.");
    const template = this.book.templates.get(recipe.template)!;
    const spec = template.video;
    if (!spec) throw new HostError(500, "internal", `Template ${template.name} has no video settings.`);
    const chain = template.continuation;
    const loras = this.jobLoras(recipe, body.loras);
    if (extending && !(chain && !recipe.longestSeconds && recipe.does.some((a) => a === "video" || a === "animate"))) throw invalid("That recipe can't extend a clip.");

    const values = startValues(template, recipe, { duration: 5 });
    if (typeof body.prompt !== "string" || !body.prompt) throw invalid("prompt is missing.");
    values.prompt = body.prompt;
    if (body.negativePrompt !== undefined) {
      if (typeof body.negativePrompt !== "string") throw invalid("negativePrompt must be text.");
      values.negativePrompt = body.negativePrompt;
    }
    values.steps = int(body, "steps", 1, 150) ?? values.steps!;
    values.cfg = num(body, "cfg", 0, 30) ?? values.cfg!;
    jobSampling(body, values);
    const uploads: Record<string, Buffer> = {};
    if (action === "animate" || action === "motion") uploads.image = inputImage(body.image, "image");
    let driveSeconds = Infinity;
    if (action === "motion") {
      uploads.drive = fileField(body.drive, "drive", "an MP4");
      if (uploads.drive.length > clipLimit) throw invalid(`drive is larger than ${MB(clipLimit)}.`);
      const seconds = mp4Seconds(uploads.drive);
      if (seconds === null) throw invalid("drive isn't an MP4 or QuickTime clip whose length can be read.");
      driveSeconds = seconds;
    }
    // A clip to edit: its own shape and length, at most the recipe's longest clip.
    let source: { width: number; height: number; frames: number; fps: number } | null = null;
    if (action === "edit_video") {
      uploads.source = fileField(body.source, "source", "an MP4");
      if (uploads.source.length > clipLimit) throw invalid(`source is larger than ${MB(clipLimit)}.`);
      source = mp4Video(uploads.source);
      if (!source || !source.fps) throw invalid("source isn't an MP4 clip whose video track can be read.");
      if (Math.floor(source.frames * spec.fps / source.fps) < spec.frameStep + spec.frameOffset) throw invalid(`That clip is too short to edit: it needs at least ${Math.ceil((spec.frameStep + spec.frameOffset) / spec.fps * 10) / 10} s.`);
    }
    let previous: Buffer | null = null;
    let previousFrames = 0;
    const width = int(body, "width", 256, 2048);
    const height = int(body, "height", 256, 2048);
    const ratio = aspectRatio(body.aspectRatio);
    if (ratio !== undefined && (width !== undefined || height !== undefined)) throw invalid("Give a size or an aspect ratio, not both.");
    if (source && (width !== undefined || height !== undefined || ratio !== undefined)) throw invalid("An edited clip keeps its own shape.");
    if (extending) {
      // The next clip continues this one: its size and frame rate must be the recipe's own.
      if (width !== undefined || height !== undefined || ratio !== undefined) throw invalid("An extended clip keeps its own size.");
      previous = fileField(body.extend, "extend", "an MP4");
      if (previous.length > EXTEND_LIMIT) throw invalid(`That clip is ${MB(previous.length)}; a clip to extend is at most ${MB(EXTEND_LIMIT)}.`);
      const clip = mp4Video(previous);
      if (!clip) throw invalid("extend isn't an MP4 clip whose video track can be read.");
      const fps = clipSpec(spec, present(recipe, this.files())).fps;
      if (Math.abs(clip.fps - fps) > 0.01) throw invalid(`That clip is ${Math.round(clip.fps * 100) / 100} fps; this recipe continues ${fps} fps clips.`);
      if (![clip.width, clip.height].every((n) => n >= 256 && n <= 2048 && n % spec.sizeStep === 0)) throw invalid(`That clip is ${clip.width}×${clip.height}; this recipe makes sizes in steps of ${spec.sizeStep} from 256 to 2048.`);
      previousFrames = clip.frames;
      values.width = clip.width;
      values.height = clip.height;
    } else {
      // Sizes are snapped to the template's size step. Without them the recipe's area is used, in the shape
      // `aspectRatio` gives, or when animating the image's.
      const snap = (n: number) => Math.min(2048, Math.max(256, Math.round(n / spec.sizeStep) * spec.sizeStep));
      const frame = uploads.image ? imageSize(uploads.image)! : null;
      const area = Number(values.width) * Number(values.height);
      const shape = ratio ?? (source ? source.width / source.height : frame && width === undefined && height === undefined ? frame.width / frame.height : Number(values.width) / Number(values.height));
      let w = width ?? (height !== undefined ? height * shape : Math.sqrt(area * shape));
      let h = height ?? (width !== undefined ? width / shape : Math.sqrt(area / shape));
      if (width === undefined && height === undefined) {
        // Both sides scaled by one factor to fit 2048 (or reach 256), so a wide shape holds at a large area.
        const fit = Math.min(1, 2048 / Math.max(w, h));
        w *= fit; h *= fit;
        const grow = Math.max(1, 256 / Math.min(w, h));
        w *= grow; h *= grow;
      }
      values.width = snap(w);
      values.height = snap(h);
    }
    // A driving clip can't give more moves than it has. Extending, the duration is what's added.
    const longest = extending ? LONGEST_SECONDS : longestSeconds(template, recipe.longestSeconds);
    let duration = Math.min(num(body, "duration", 1, longest) ?? Math.min(Number(values.duration), longest), driveSeconds);
    if (source) {
      // The whole clip unless fewer seconds are asked for, in the model's frame counts, never past the clip's own frames.
      const have = Math.min(Math.floor(source.frames * spec.fps / source.fps), Number(videoValues(spec, spec.maxSeconds, 0, 0, 1).frames));
      const fit = Math.floor((have - spec.frameOffset) / spec.frameStep) * spec.frameStep + spec.frameOffset;
      const asked = body.duration === undefined ? fit : Math.min(fit, Number(videoValues(spec, duration, 0, 0, 1).frames));
      // Just under the count, so videoValues rounds back to it whatever the float error.
      duration = (asked - 0.5) / spec.fps;
    }
    const parts = present(recipe, this.files());
    const multiplier = parts.some((p) => p.role === "interpolator") ? spec.interpolate ?? 1 : 1;
    const plan = source ? [duration] : clipPlan(spec, chain, duration, extending);
    const clips = plan.map((seconds) => videoValues(spec, seconds, Number(values.width), Number(values.height), Number(values.steps), multiplier));
    values.seed = int(body, "seed", 0, 2 ** 48) ?? randomInt(2 ** 47);
    if (extending) {
      // The new seconds come out about as large per frame as the clip so far, from the same encoder: refused before the
      // GPU runs when the whole clip would pass what an answer carries, with the seconds that still fit.
      const had = previousFrames, perFrame = previous!.length / Math.max(1, had);
      const adds = clips.reduce((n, c) => n + Number(c.frames) - chain!.overlap, 0);
      const kept = tail ? 0 : previous!.length;
      if (kept + adds * perFrame > answerLimit) {
        const fit = Math.floor((answerLimit - kept) / perFrame / spec.fps);
        throw invalid(`That clip is ${MB(previous!.length)} for ${(had / spec.fps).toFixed(1)} s, so ${Math.round(duration)} s more would make it about ${MB(kept + adds * perFrame)}, past the ${MB(answerLimit)} a clip can be.`
          + (fit >= 1 ? ` Add at most ${fit} s.` : " It can't be extended."));
      }
    }

    dropFiles(body);
    const started = Date.now();
    // Every clip of a chain runs on one GPU.
    const gpu = this.pick(recipe);
    const model = this.asModel(recipe, gpu);
    const comfy = this.comfy.byGpu.get(gpu)!;
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const scheduler = this.runtime.scheduler;
    // One hold on the GPU for every clip, and one progress, each clip weighted by its frames.
    const total = clips.reduce((n, c) => n + Number(c.frames), 0);
    const { video, poster, sampling } = await this.on(gpu, () => scheduler.run(model, "image", () => {
      job.running();
      return this.measure(template, model, async () => {
        let video = previous;
        previous = null; // held by the chain alone from here
        let poster: Buffer | null = null;
        let done = 0;
        let sampling: Sampling | undefined;
        for (const [i, clip] of clips.entries()) {
          const first = i === 0 && !extending;
          // An animated still stays every later clip's reference: the clip so far may have lost a face the still shows.
          const ref = first ? undefined : uploads.image && chain!.reference;
          const t = first ? template : { ...template, workflow: { ...chain!.workflow, ...ref?.workflow } };
          // `keep` 0: the join gives only the new frames, on an extend's first clip when the caller joins them on.
          const step = { ...values, ...clip, seed: Number(values.seed) + i, ...(first ? {} : { overlap: chain!.overlap, keep: tail && i === 0 ? 0 : 1, prompt: `${ref?.promptPrefix ?? ""}${chain!.promptPrefix ?? ""}${values.prompt}` }) };
          const made = await comfy.runVideo(first ? uploads : { previous: video!, ...(ref ? { reference: uploads.image! } : {}) }, (names) => (this.checkBeforeRun(template), fill(t, parts, loras, { ...step, ...names })),
            VIDEO_TIMEOUT_MS, abort.signal, (f, stage) => job.progress((done + f * Number(clip.frames)) / total, stage));
          video = made.video;
          poster = made.poster ?? poster;
          done += Number(clip.frames);
          // A chain's clips sample one after another: the clip's time is their sum.
          if (made.sampling) sampling = { ms: (sampling?.ms ?? 0) + made.sampling.ms, steps: (sampling?.steps ?? 0) + made.sampling.steps };
        }
        return { video: video!, poster, sampling };
      });
    }, gpu, abort.signal, job.queue));
    const seconds = (Date.now() - started) / 1000;
    this.runtime.count(recipe.id, { requests: 1, seconds });
    this.log("video", { recipe: recipe.id, action: extending ? "extend" : action, clips: clips.length, frames: total });
    const size = poster ? imageSize(poster) : null;
    // A chained clip's length is read from the clip itself, or else counted: each continuation drops its overlap.
    const counted = (tail ? 0 : extending ? previousFrames : Number(clips[0]!.clipFrames))
      + clips.slice(extending ? 0 : 1).reduce((n, c) => n + Number(c.frames) - chain!.overlap, 0);
    const frames = clips.length > 1 || extending ? mp4Video(video)?.frames ?? counted : counted;
    const fps = Number(clips[0]!.fps);
    if (video.length > answerLimit) throw new HostError(500, "too_large", `The clip came out at ${MB(video.length)}, past the ${MB(answerLimit)} an answer carries.`);
    const meta = { width: size?.width ?? values.width, height: size?.height ?? values.height, frames, fps, duration: frames / fps, audio: spec.audio, seed: values.seed };
    await sendClip(res, form, video, poster, meta, { ...appliedLoras(loras), seconds, ...samplingField(sampling), ...unusedField(template, body, values, false) });
  }

  /**
   * A whole clip through an upscaler whose template has a clip workflow (SeedVR2's): its frames in batches, at
   * `scale` times the shorter side as for images, keeping its frame rate and sound.
   */
  private async upscaleClip(req: IncomingMessage, res: ServerResponse, job: JobProgress): Promise<void> {
    const { body, form } = await readJob(req, Math.ceil(DRIVE_LIMIT / 3) * 4 + 1024 * 1024, FORM_CLIP_LIMIT + 1024 * 1024);
    onlyFields(body, CLIP_UPSCALE_FIELDS);
    if (typeof body.recipe !== "string") throw invalid("recipe is missing.");
    const recipe = this.book.all().find((r) => r.id === body.recipe && r.state === "confirmed");
    if (!recipe || !this.book.ready(recipe, this.files())) throw notFound("No confirmed, ready recipe with that ID.");
    const template = this.book.templates.get(recipe.template)!;
    if (!recipe.does.includes("upscale") || !template.clipWorkflow) throw invalid("That recipe doesn't upscale clips.");
    if (this.sdcpp) throw invalid("This host makes images with stable-diffusion.cpp, which can't upscale clips.");
    const clip = fileField(body.video, "video", "an MP4");
    if (clip.length > (form ? FORM_CLIP_LIMIT : DRIVE_LIMIT)) throw invalid(`video is larger than ${MB(form ? FORM_CLIP_LIMIT : DRIVE_LIMIT)}.`);
    const source = mp4Video(clip);
    if (!source) throw invalid("video isn't an MP4 clip whose video track can be read.");

    const values = startValues(template, recipe, { batchSize: 33, temporalOverlap: 3 });
    const scale = num(body, "scale", 1, 4) ?? Number(values.scale);
    values.maxSize = int(body, "maxSize", 256, 8192) ?? values.maxSize!;
    if (body.colorMatch !== undefined && !COLOR_MATCH.includes(body.colorMatch as string)) throw invalid(`colorMatch must be one of ${COLOR_MATCH.join(", ")}.`);
    values.colorMatch = (body.colorMatch as string) ?? values.colorMatch!;
    const short = Math.min(source.width, source.height), long = Math.max(source.width, source.height);
    values.resolution = Math.min(MAX_RESOLUTION, Math.round(short * scale));
    // The upscaler scales the shorter side to `resolution`, then both down again if the longer passes maxSize.
    const k = Math.min(Number(values.resolution) / short, Number(values.maxSize) / long);
    const width = Math.round(source.width * k), height = Math.round(source.height * k);
    if (width * height * source.frames > MAX_CLIP_UPSCALE_PIXELS) {
      const most = Math.floor(MAX_CLIP_UPSCALE_PIXELS / (width * height));
      throw invalid(`At ${width}×${height} a clip upscales at most ${most} frames (${(most / source.fps).toFixed(1)} s); this one has ${source.frames}. Use a smaller scale or a shorter clip.`);
    }
    for (const p of recipe.parts) if (p.file) values[`${p.role}Name`] = this.seedvr2Names.get(p.file) ?? basename(p.file);
    values.seed = int(body, "seed", 0, UPSCALE_SEEDS - 1) ?? randomInt(UPSCALE_SEEDS);

    dropFiles(body);
    const started = Date.now();
    const gpu = this.pick(recipe);
    const model = this.asModel(recipe, gpu);
    const comfy = this.comfy.byGpu.get(gpu)!;
    const abort = new AbortController();
    res.on("close", () => {
      if (!res.writableFinished) abort.abort();
    });
    const scheduler = this.runtime.scheduler;
    const parts = present(recipe, this.files());
    const { video, poster, sampling } = await this.on(gpu, () => scheduler.run(model, "image", () => {
      job.running();
      return this.measure(template, model, () => comfy.runVideo({ source: clip }, (names) => fill({ ...template, workflow: template.clipWorkflow! }, parts, [], { ...values, ...names }),
        VIDEO_TIMEOUT_MS, abort.signal, job.progress));
    }, gpu, abort.signal, job.queue));
    const seconds = (Date.now() - started) / 1000;
    this.runtime.count(recipe.id, { requests: 1, seconds });
    this.log("video", { recipe: recipe.id, action: "upscale", frames: source.frames });
    const made = mp4Video(video);
    const size = poster ? imageSize(poster) : null;
    const frames = made?.frames ?? source.frames, fps = made?.fps ?? source.fps;
    if (!form && video.length > ANSWER_LIMIT) throw new HostError(500, "too_large", `The clip came out at ${MB(video.length)}, past the ${MB(ANSWER_LIMIT)} an answer carries.`);
    const meta = { width: size?.width ?? made?.width ?? width, height: size?.height ?? made?.height ?? height, frames, fps, duration: frames / fps, audio: mp4Sound(video), seed: values.seed };
    await sendClip(res, form, video, poster, meta, { seconds, ...samplingField(sampling) });
  }

  /** What stops images being made on this host, for the status. */
  get problems(): string[] {
    if (this.sdcpp) return this.sdcpp.problem ? [`Images: ${this.sdcpp.problem}`] : [];
    const several = this.gpus.length > 1;
    return this.comfy.problems.map(({ gpu, problem }) => `Images${several ? ` on GPU ${gpu}` : ""}: ${problem}`);
  }

  /**
   * The GPU for a job of this recipe: the one with the fewest jobs; on a tie,
   * one that has the recipe loaded, then the first listed. Only GPUs whose
   * ComfyUI can run and that it fits, while there are any.
   */
  private pick(r: Recipe): number {
    const runs = this.sdcpp ? this.gpus : this.gpus.filter((gpu) => !this.comfy.byGpu.get(gpu)!.problem);
    const fits = (runs.length ? runs : this.gpus).filter((gpu) => !this.runtime.scheduler.neverFits({ model: this.asModel(r, gpu), gpu }));
    const ranked = (fits.length ? fits : runs.length ? runs : this.gpus).map((gpu, i) => ({
      gpu, i, jobs: this.jobsOn.get(gpu) ?? 0, loaded: this.runtime.scheduler.placement(this.asModel(r, gpu).id) ? 0 : 1,
    }));
    ranked.sort((a, b) => a.jobs - b.jobs || a.loaded - b.loaded || a.i - b.i);
    return ranked[0]!.gpu;
  }

  /** Runs a job counted against its GPU. */
  private async on<T>(gpu: number, fn: () => Promise<T>): Promise<T> {
    this.jobsOn.set(gpu, (this.jobsOn.get(gpu) ?? 0) + 1);
    try {
      return await fn();
    } finally {
      this.jobsOn.set(gpu, this.jobsOn.get(gpu)! - 1);
    }
  }

  /** A recipe as the scheduler sees it, on one GPU: with several image GPUs, each GPU's copy is its own model. */
  /**
   * A job measured for the scheduler, except on a template whose workflow loads its own parts (SeedVR2): its
   * node frees them after each job, so the reading after would be the CUDA context alone, and the scheduler
   * would then place the recipe next to anything. Its estimate (recipeSize) stands.
   */
  private measure<T>(template: Pick<Template, "loaders">, model: TextModel, fn: () => Promise<T>): Promise<T> {
    return template.loaders === "template" ? fn() : this.runtime.scheduler.measuring(model, fn);
  }

  private asModel(r: Recipe, gpu: number): TextModel {
    const size = recipeSize(r, this.parts);
    return {
      id: this.gpus.length > 1 ? `recipe:${r.id}@gpu${gpu}` : `recipe:${r.id}`, kind: "image", server: "comfyui", format: "safetensors", size,
      identity: { basename: r.name, sizeLabel: null, finetune: null, baseModels: [] },
      capabilities: { tools: false, vision: false, embedding: false, reasoning: null },
      contextLength: null, kvPerToken: null, mmproj: null, remoteCode: false,
    };
  }
}

/** A job's answer names the LoRAs it applied (the recipe's own, then the request's), so the chat can say so. */
function appliedLoras(loras: Lora[]): { loras?: { file: string; strength: number }[] } {
  return loras.length ? { loras: loras.map(({ file, strength }) => ({ file, strength })) } : {};
}

/**
 * ComfyUI's memory for a recipe at its peak. It runs the text encoders, then
 * the diffusion model with its LoRAs, then an upscaler, freeing one stage's
 * models when the next needs the room, so the peak is the largest stage plus
 * the VAEs, not every part at once. A video model's two experts run one after
 * the other, each with its own LoRAs. A CLIP vision model and a segmenter count with the VAEs.
 */
export function recipeSize(r: Pick<Recipe, "parts" | "loras">, parts: Pick<Part, "file" | "size">[]): number {
  const sizeOf = (f: string | null) => parts.find((p) => p.file === f)?.size ?? 0;
  const stage = (roles: Role[]) => r.parts.filter((p) => roles.includes(p.role)).reduce((n, p) => n + sizeOf(p.file), 0);
  const loras = r.loras.reduce((n, l) => n + sizeOf(l.file), 0);
  // Each expert's slot, or one group for a model without experts; a LoRA joins its expert's group, or the model's.
  const experts = new Set(r.parts.filter((p) => p.role === "diffusion" && p.slot).map((p) => p.slot));
  const groups = new Map<string, number>();
  for (const p of r.parts.filter((p) => ["checkpoint", "diffusion", "lora", "unknown"].includes(p.role))) {
    const group = p.slot && experts.has(p.slot) ? p.slot : "";
    groups.set(group, (groups.get(group) ?? 0) + sizeOf(p.file));
  }
  // A LoRA not made for one expert goes onto both.
  const model = Math.max(0, ...[...groups].map(([, n]) => n + loras), loras);
  return Math.max(stage(["text_encoder"]), model, stage(["upscaler"])) + stage(["vae", "latent_upscaler", "interpolator", "clip_vision", "segmenter"]);
}

/**
 * A clip's frames and the values a video template reads besides the request's own. With an interpolator
 * (`multiplier` above 1) the model makes `frames` and each gap between two gains frames: `clipFrames` at `fps`.
 */
export function videoValues(spec: VideoSpec, duration: number, width: number, height: number, steps: number, multiplier = 1): Values {
  const k = Math.max(1, Math.ceil((duration * spec.fps - spec.frameOffset) / spec.frameStep));
  const frames = k * spec.frameStep + spec.frameOffset;
  return {
    frames, clipFrames: (frames - 1) * multiplier + 1, fps: spec.fps * multiplier, multiplier,
    // LTX-2 samples at half size and then upscales; Wan's experts split the steps.
    halfWidth: width / 2, halfHeight: height / 2, halfSteps: Math.max(1, Math.floor(steps / 2)),
  };
}

/**
 * The clips that make `seconds` of video, each as the seconds videoValues takes: near-equal clips, the first from the
 * request (unless `extending` a clip), each next one a continuation whose first `overlap` frames repeat the clip so far.
 * Without a continuation it is one clip. A chain's clips are at most `clipSeconds` long.
 */
export function clipPlan(spec: VideoSpec, chain: Continuation | undefined, seconds: number, extending = false): number[] {
  if (!chain) return [seconds];
  const most = Number(videoValues(spec, Math.min(spec.maxSeconds, chain.clipSeconds), 0, 0, 1).frames);
  const want = Math.ceil(seconds * spec.fps);
  if (!extending && want <= most) return [seconds];
  // Each clip adds at most `most - overlap` new frames; the first adds all of its own, which leaves slack.
  const n = Math.ceil(want / (most - chain.overlap));
  const share = want / n;
  const frames = (f: number) => Number(videoValues(spec, f / spec.fps, 0, 0, 1).frames);
  const made = Array.from({ length: n }, (_, i) => Math.min(most, frames(i === 0 && !extending ? share : share + chain.overlap)));
  // Each clip rounds up to the model's frame step, so together they can overshoot by a step per clip: take whole
  // steps back off the longest clips while the new frames still cover what was asked.
  const added = () => made.reduce((sum, f, i) => sum + f - (i === 0 && !extending ? 0 : chain.overlap), 0);
  for (;;) {
    const i = made.indexOf(Math.max(...made));
    if (added() - spec.frameStep < want || made[i]! - spec.frameStep <= chain.overlap) break;
    made[i]! -= spec.frameStep;
  }
  // Just under each count, so videoValues rounds back to it whatever the float error.
  return made.map((f) => (f - 0.5) / spec.fps);
}

/**
 * A copy chains clips only while its nodes are its built-in's: the continuation is the built-in's own, so after an
 * edited first clip the next ones would run without the edit. An edited copy makes one clip and extends none.
 */
function keepChain(t: Template, base: Template | undefined): void {
  if (base?.continuation && isDeepStrictEqual(t.workflow, parseWorkflow(base.workflow))) t.continuation = base.continuation;
  else delete t.continuation;
}

const withLayout = (layout: Record<string, [number, number]> | undefined) => (layout ? { layout } : {});
