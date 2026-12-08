// Principle 2: image calls share the router's cloud boundary. No disk or logging.
import { hostError, HostIdentityChanged, HostRefused } from "./host.ts";
import { validateLoras, type LoraAsk } from "./loras.ts";
import { withProgress, type JobProgress } from "./progress.ts";
import { FILES, postJob, readAnswer, type JobAnswer, type JobFiles } from "./job-files.ts";

export interface ImageInput { bytes: Uint8Array; type: "image/png" | "image/jpeg" | "image/webp" }
const QUALITY = { fast: "low", quality: "high" } as const;
/**
 * `loras`: LoRAs asked for by name, which only a host recipe that takes each one serves (loras.ts).
 * `JobSettings` replace the recipe's for this job only; only a model host takes them.
 */
type Common = { count?: number; references?: ImageInput[]; loras?: LoraAsk[] } & JobSettings;
/**
 * A create, edit or clip's own settings in place of its recipe's (host/API.md, "Making images"): `steps` 1 to 150,
 * `cfg` 0 to 30, `seed` 0 to MAX_SEED, `sampler` and `scheduler` ComfyUI names, `shift` 0 to 20, `guidance` 0 to 30,
 * and `negativePrompt`, what to keep out.
 */
export interface JobSettings { steps?: number; cfg?: number; seed?: number; sampler?: string; scheduler?: string; shift?: number; guidance?: number; negativePrompt?: string }
export const JOB_SETTINGS = ["steps", "cfg", "seed", "sampler", "scheduler", "shift", "guidance", "negativePrompt"] as const;
/** ComfyUI's colour matching for an upscale (host/API.md, "Making images"). */
export const COLOR_MATCH = ["lab", "wavelet", "wavelet_adaptive", "hsv", "adain", "none"] as const;
/** An upscale's largest seed: SeedVR2's. */
export const MAX_UPSCALE_SEED = 2 ** 32 - 1;
export type ImageRequest =
  | (Common & { action: "create"; prompt: string; tier: "fast" | "quality"; size?: { width: number; height: number }; aspectRatio?: string })
  | (Common & { action: "edit"; prompt: string; image: ImageInput; mask?: ImageInput; replace?: boolean })
  | { action: "upscale"; image: ImageInput; scale?: number; maxSize?: number; colorMatch?: typeof COLOR_MATCH[number]; seed?: number };
/** A line of text in a picture and what it becomes, for an exact replacement edit (Models.translateImage). */
export interface TranslateLine { from: string; to: string }
/** The most lines one translation job takes; more go in later passes, each from the last result. */
export const TRANSLATE_LINES = 8;
const LINE_CHARS = 500;
/**
 * The edit instruction for a translation: every line and its replacement, the longest line first, so a short line
 * that sits inside a longer one isn't replaced first. `write`, for one bubble already cleared of its text: its
 * translation lettered level in the empty bubble (Qwen-Image copies the layout of text it replaces, so vertical
 * Japanese comes back as sideways English; into an empty bubble it letters level lines). `erase`, for text over
 * art: the text taken out, the picture kept. Throws when the lines can't go in one job.
 */
export function translatePrompt(lines: readonly TranslateLine[], mode: "replace" | "write" | "erase" = "replace"): string {
  if (!Array.isArray(lines) || !lines.length || lines.length > TRANSLATE_LINES) throw new HostRefused("invalid", `a translation takes 1 to ${TRANSLATE_LINES} lines; translate the rest from its result`);
  for (const l of lines) {
    if (typeof l?.from !== "string" || typeof l.to !== "string" || !l.from.trim() || !l.to.trim()) throw new HostRefused("invalid", "each line has its text (from) and its translation (to)");
    if (l.from.length > LINE_CHARS || l.to.length > LINE_CHARS) throw new HostRefused("invalid", `a line is at most ${LINE_CHARS} characters`);
    if (/[\r\n]/.test(l.from + l.to)) throw new HostRefused("invalid", "a line has no line breaks: give each line of the picture as its own pair");
  }
  if (mode !== "replace" && lines.length !== 1) throw new HostRefused("invalid", "a bubble is lettered on its own");
  if (mode === "erase") return "Remove all the text, keeping the picture behind it as it is.";
  if (mode === "write") return `Write "${lines[0]!.to.trim()}" in black hand-lettered comic text, in short horizontal lines centred in the empty speech bubble.`;
  const pairs = [...lines].sort((a, b) => b.from.trim().length - a.from.trim().length).map((l) => `"${l.from.trim()}" -> "${l.to.trim()}"`);
  return `Replace the text exactly as follows, keeping each line's font style, colour, size and position: ${pairs.join("; ")}`;
}
export interface GeneratedImage { bytes: Uint8Array; type: "image/png"; width: number; height: number; seed?: number }
/** A batch made one image at a time stopped partway: `made` keeps the images already paid for; the code and message are why it stopped. */
export class ImagesCut extends HostRefused {
  constructor(readonly made: GeneratedImage[], cause: HostRefused) { super(cause.code, cause.message); }
}
/** A LoRA a host job applied, as its answer names it: the recipe's own, then the request's. */
export interface AppliedLora { file: string; strength: number }
/** How long a host's samplers ran for a job and the steps they took, as the host measured it (host/API.md, "Making images"). */
export interface Sampling { ms: number; steps: number }
/** The host's `sampling`, when it reported one; anything else is left out. */
export function samplingOf(out: unknown): Sampling | undefined {
  const s = (out as { sampling?: { seconds?: unknown; steps?: unknown } } | null)?.sampling;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n > 0;
  return s && ok(s.seconds) && ok(s.steps) ? { ms: Math.round(s.seconds * 1000), steps: Math.round(s.steps) } : undefined;
}
export interface Target {
  fetch: typeof fetch; baseUrl: string; host: boolean; modelId: string; apiKey?: string; api?: string;
  /** For a host recipe: the files of the LoRAs the request names, from those it takes. */
  loras?: { file: string; strength: number }[];
  /** For a ChatGPT plan: the user's Codex, which makes its images (codex.ts). */
  codex?: (r: ImageRequest, signal?: AbortSignal) => Promise<GeneratedImage[]>;
}

/** The most bytes an input image to a cloud image model may have (OpenAI's edits refuse large uploads); a model host takes more. */
export const CLOUD_IMAGE_BYTES = 20 * 1024 * 1024;

/** The most images one create or edit call makes (the owner, 2026-12-08). A model host makes them as one batch; Codex makes them one at a time. */
export const MAX_IMAGE_COUNT = 16;

export function validateImageRequest(r: ImageRequest): void {
  if (r.action !== "upscale") {
    if (!r.prompt.trim()) throw new HostRefused("invalid", "an image needs a prompt");
    if (r.count !== undefined && (!Number.isInteger(r.count) || r.count < 1 || r.count > MAX_IMAGE_COUNT)) throw new HostRefused("invalid", `image count is 1 to ${MAX_IMAGE_COUNT}`);
    const loras = validateLoras(r.loras);
    if (loras) throw new HostRefused("invalid", loras);
    const sampling = validateSampling(r);
    if (sampling) throw new HostRefused("invalid", sampling);
  }
  if (r.action === "create") {
    if (!["fast", "quality"].includes(r.tier)) throw new HostRefused("invalid", "image tier is fast or quality");
    if (r.size && ![r.size.width, r.size.height].every(n => Number.isInteger(n) && n >= 256 && n <= 4096 && n % 16 === 0)) throw new HostRefused("invalid", "image size is multiples of 16 from 256 to 4096 (most models stop at 2048; the host says)");
    if (r.size && r.aspectRatio !== undefined) throw new HostRefused("invalid", "give a size or an aspect ratio, not both");
    if (r.aspectRatio !== undefined) ratioSize(r.aspectRatio);
  }
  if (r.action === "upscale") {
    if (r.scale !== undefined && !(r.scale >= 1 && r.scale <= 4)) throw new HostRefused("invalid", "image scale is 1 to 4");
    if (r.maxSize !== undefined && (!Number.isInteger(r.maxSize) || r.maxSize < 256 || r.maxSize > 8192)) throw new HostRefused("invalid", "maximum image size is 256 to 8192");
    if (r.colorMatch !== undefined && !COLOR_MATCH.includes(r.colorMatch)) throw new HostRefused("invalid", `colour matching is ${COLOR_MATCH.join(", ")}`);
    if (r.seed !== undefined && !(Number.isInteger(r.seed) && inRange(r.seed, 0, MAX_UPSCALE_SEED))) throw new HostRefused("invalid", `an upscale's seed is a whole number from 0 to ${MAX_UPSCALE_SEED}`);
  }
}

/** A job's largest seed (host/API.md, "Making images"). */
export const MAX_SEED = 2 ** 48;
const inRange = (v: number, min: number, max: number) => Number.isFinite(v) && v >= min && v <= max;
const comfyName = (v: string) => /^[a-z0-9_]{1,64}$/.test(v);
/** Why a job's own settings are out of the host's ranges (host/API.md, "Making images"), if they are. */
export function validateSampling(r: JobSettings): string | undefined {
  if (r.steps !== undefined && !(Number.isInteger(r.steps) && inRange(r.steps, 1, 150))) return "steps are 1 to 150";
  if (r.cfg !== undefined && !inRange(r.cfg, 0, 30)) return "CFG is 0 to 30";
  if (r.seed !== undefined && !(Number.isInteger(r.seed) && inRange(r.seed, 0, MAX_SEED))) return `a seed is a whole number from 0 to ${MAX_SEED}`;
  if (r.sampler !== undefined && !comfyName(r.sampler)) return "a sampler is a ComfyUI sampler name, such as euler or res_multistep";
  if (r.scheduler !== undefined && !comfyName(r.scheduler)) return "a scheduler is a ComfyUI scheduler name, such as simple or beta";
  if (r.shift !== undefined && !inRange(r.shift, 0, 20)) return "shift is 0 to 20";
  if (r.guidance !== undefined && !inRange(r.guidance, 0, 30)) return "guidance is 0 to 30";
  if (r.negativePrompt !== undefined && r.negativePrompt.length > 4096) return "a negative prompt is at most 4096 characters";
  return undefined;
}

/** Whether a request sets any of its own settings, which only a model host takes. */
export const setsJob = (r: JobSettings) => JOB_SETTINGS.some((k) => r[k] !== undefined);

/** A job's own settings, for a host's request body. */
export const samplingFields = (r: JobSettings) => Object.fromEntries(JOB_SETTINGS.filter((k) => r[k] !== undefined).map((k) => [k, r[k]]));

/** Keep only PNG rendering chunks: no text, EXIF, profiles or other metadata. */
export function cleanPng(bytes: Uint8Array): GeneratedImage {
  const b = Buffer.from(bytes);
  if (b.length < 33 || !b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) throw new HostRefused("invalid", "image provider didn't return PNG");
  const chunks = [b.subarray(0, 8)];
  let width = 0, height = 0, ended = false;
  for (let at = 8; at + 12 <= b.length;) {
    const size = b.readUInt32BE(at), end = at + 12 + size;
    if (end > b.length) throw new HostRefused("invalid", "image provider returned truncated PNG");
    const tag = b.toString("ascii", at + 4, at + 8);
    if (at === 8 && (tag !== "IHDR" || size !== 13)) throw new HostRefused("invalid", "image provider returned invalid PNG");
    if (tag === "IHDR") { width = b.readUInt32BE(at + 8); height = b.readUInt32BE(at + 12); }
    if (["IHDR", "PLTE", "IDAT", "IEND", "tRNS"].includes(tag)) chunks.push(b.subarray(at, end));
    at = end;
    if (tag === "IEND") { ended = true; break; }
  }
  if (!ended || !width || !height) throw new HostRefused("invalid", "image provider returned invalid PNG");
  return { bytes: Buffer.concat(chunks), type: "image/png", width, height };
}

async function answer(t: Target, path: string, body: string | FormData, headers: Record<string, string>, signal?: AbortSignal): Promise<any> {
  let res: Response;
  try { res = await t.fetch(`${t.baseUrl}${path}`, { method: "POST", body, headers, redirect: "error",
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1_800_000)]) : AbortSignal.timeout(1_800_000) });
  } catch (e) {
    signal?.throwIfAborted();
    if (e instanceof HostRefused) throw e;
    // Identity changes must stop rather than trying another host address.
    if (e instanceof HostIdentityChanged) throw e;
    throw new HostRefused("unavailable", "The image endpoint could not be reached.");
  }
  if (!res.ok) {
    // A host's message is its own fixed text, so it is passed on whole (a 507 is a recipe that doesn't fit its GPU).
    // Never echo a cloud provider's message: it may include the prompt. Its code, type and parameter are named instead.
    const err = t.host ? await hostError(res) : undefined;
    const cloud: any = !t.host ? await res.json().catch(() => ({})) : undefined;
    if (isRefusal(cloud?.error?.code) || isRefusal(cloud?.error?.type)) throw imageRefusal();
    const said = err ? `: ${err.message}` : cloudFields(cloud?.error);
    throw new HostRefused(err?.code ?? (res.status >= 500 || res.status === 429 ? "unavailable" : "invalid"), `image endpoint answered ${res.status}${said}`);
  }
  let out: any;
  try { out = await readAnswer(res); }
  catch { throw new HostRefused("invalid", "The image endpoint returned an invalid response."); }
  if (isRefusal(out?.error?.code) || isRefusal(out?.error?.type)) throw imageRefusal();
  return out;
}
/** A cloud error's short identifiers, never its prose: " (code x, type y, parameter z)", or nothing. */
function cloudFields(e: any): string {
  const id = (v: unknown) => typeof v === "string" && /^[\w.\[\]-]{1,64}$/.test(v) ? v : undefined;
  const parts = [["code", id(e?.code)], ["type", id(e?.type)], ["parameter", id(e?.param)]].filter(([, v]) => v).map(([k, v]) => `${k} ${v}`);
  return parts.length ? ` (${parts.join(", ")})` : "";
}


/** Around one megapixel in a `width:height` shape (1:8 to 8:1), on a 16-pixel grid, 2048 at most a side: a cloud model's size for an aspect ratio. A model host keeps its recipe's own area instead. */
export function ratioSize(ratio: string): { width: number; height: number } {
  const match = /^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/.exec(ratio);
  const r = match ? Number(match[1]) / Number(match[2]) : NaN;
  if (!Number.isFinite(r) || r < 1 / 8 || r > 8) throw new HostRefused("invalid", "aspect ratio is width:height, between 1:8 and 8:1");
  let width = 1024 * Math.sqrt(r), height = 1024 / Math.sqrt(r);
  const shrink = Math.min(1, 2048 / Math.max(width, height));
  width *= shrink; height *= shrink;
  return { width: Math.round(width / 16) * 16, height: Math.round(height / 16) * 16 };
}

/** The three canvases every GPT Image model takes: the nearest aspect ratio. */
function canvas(size: { width: number; height: number }): string {
  const ratio = size.width / size.height;
  return ratio > 1.2 ? "1536x1024" : ratio < 1 / 1.2 ? "1024x1536" : "1024x1024";
}

async function openai(t: Target, r: ImageRequest, signal?: AbortSignal): Promise<GeneratedImage[]> {
  if (!t.apiKey) throw new HostRefused("invalid", "a cloud image endpoint needs an API key");
  if (r.action === "upscale") throw new HostRefused("invalid", "OpenAI images doesn't upscale");
  const fields: Record<string, string> = { model: t.modelId, prompt: r.prompt, output_format: "png", ...(r.count === undefined ? {} : { n: String(r.count) }) };
  if (r.action === "create") {
    fields.quality = QUALITY[r.tier];
    if (r.size) {
      fields.size = t.modelId.startsWith("gpt-image-1") ? canvas(r.size) : `${r.size.width}x${r.size.height}`;
    }
  }
  const inputs = [...(r.action === "edit" ? [r.image] : []), ...(r.references ?? [])];
  let body: string | FormData, path: string, headers: Record<string, string> = { authorization: `Bearer ${t.apiKey}` };
  if (inputs.length) {
    const form = new FormData();
    for (const [k, v] of Object.entries(fields)) form.append(k, v);
    inputs.forEach((i, n) => form.append("image[]", new Blob([Uint8Array.from(i.bytes)], { type: i.type }), `image-${n}.${i.type.split("/")[1]}`));
    if (r.action === "edit" && r.mask) form.append("mask", new Blob([Uint8Array.from(r.mask.bytes)], { type: r.mask.type }), "mask.png");
    body = form; path = "/images/edits";
  } else { body = JSON.stringify({ ...fields, ...(r.count === undefined ? {} : { n: r.count }) }); path = "/images/generations"; headers["content-type"] = "application/json"; }
  const out = await answer(t, path, body, headers, signal);
  if (!Array.isArray(out.data) || !out.data.length) throw new HostRefused("invalid", "image endpoint returned no images");
  return out.data.map((i: { b64_json?: string }) => {
    if (typeof i.b64_json !== "string") throw new HostRefused("invalid", "image endpoint returned no image bytes");
    return cleanPng(Buffer.from(i.b64_json, "base64"));
  });
}

/** A fixed code and message: provider prose can contain the prompt. */
const isRefusal = (code: unknown) => ["content_policy_violation", "content_filter", "moderation_blocked", "image_refusal"].includes(String(code));
const imageRefusal = () => new HostRefused("image_refusal", "Image generation was refused (image_refusal).");


/** A ChatGPT plan's one image model, made by the user's own Codex, which picks its image model (docs/models.md, "Image canvases"). */
export const PLAN_IMAGE_MODEL = "chatgpt-images";
export const PLAN_IMAGE: { modelId: string; recipe: string; image: true; edit: true; vision: true } = { modelId: PLAN_IMAGE_MODEL, recipe: "ChatGPT Images", image: true, edit: true, vision: true };


export interface CloudImageProvider {
  run: (t: Target, r: ImageRequest, signal?: AbortSignal) => Promise<GeneratedImage[]>;
  create: boolean; edit: boolean; mask: boolean; references: boolean; sizes: boolean;
  /** The most images one call asks for; more is refused before anything is sent. */
  count: number;
  quality: { fast: "low"; quality: "high" };
}
/** Selected by endpoint API, never by the model's name. */
export const CLOUD_IMAGE_PROVIDERS: Readonly<Record<string, CloudImageProvider>> = {
  "openai-compatible": { run: openai, create: true, edit: true, mask: true, references: true, sizes: true, count: 10, quality: QUALITY },
  chatgpt: { run: (t, r, signal) => t.codex ? t.codex(r, signal) : Promise.reject(new HostRefused("unavailable", "Codex isn't set up on this server.")), create: true, edit: true, mask: false, references: true, sizes: true, count: MAX_IMAGE_COUNT, quality: QUALITY },
};

/** `loras`: those a host job applied, when it applied any. */
/** `stopped`: why a batch made one image at a time ended short of its count (ImagesCut), with the images it made. */
export async function imageAt(t: Target, r: ImageRequest, signal?: AbortSignal, onProgress?: (p: JobProgress) => void): Promise<{ images: GeneratedImage[]; sampling?: Sampling; loras?: AppliedLora[]; unused?: string[]; stopped?: string }> {
  if (!t.host) {
    const provider = CLOUD_IMAGE_PROVIDERS[t.api ?? "openai-compatible"];
    if (!provider) throw new HostRefused("unsupported", "This endpoint has no image provider.");
    const inputs = r.action === "upscale" ? [r.image] : [...(r.action === "edit" ? [r.image, ...(r.mask ? [r.mask] : [])] : []), ...(r.references ?? [])];
    if (r.action !== "upscale" && (r.count ?? 1) > provider.count) throw new HostRefused("invalid", `this image endpoint makes at most ${provider.count} images a call`);
    if (inputs.some((i) => i.bytes.length > CLOUD_IMAGE_BYTES)) throw new HostRefused("invalid", "a cloud image model takes input images of at most 20 MB");
    // A cloud model has no recipe area to keep: an aspect ratio becomes about one megapixel.
    const req: ImageRequest = r.action === "create" && r.aspectRatio !== undefined ? { ...r, aspectRatio: undefined, size: ratioSize(r.aspectRatio) } : r;
    try { return { images: await provider.run(t, req, signal) }; }
    catch (e) {
      signal?.throwIfAborted();
      if (e instanceof ImagesCut) return { images: e.made, stopped: e.message };
      if (e instanceof HostRefused || e instanceof HostIdentityChanged) throw e;
      throw new HostRefused("invalid", "The image endpoint returned an invalid image response.");
    }
  }
  if (!t.modelId.startsWith("recipe/")) throw new HostRefused("invalid", "a host image model must be a confirmed recipe");
  // Explicit fields only: recipe defaults apply, and callers cannot name parts. LoRAs are only those the recipe takes.
  const fields: Record<string, unknown> = { recipe: t.modelId.slice(7), ...(t.loras?.length ? { loras: t.loras } : {}),
    ...(r.action === "upscale" ? { ...(r.scale === undefined ? {} : { scale: r.scale }), ...(r.maxSize === undefined ? {} : { maxSize: r.maxSize }),
      ...(r.colorMatch === undefined ? {} : { colorMatch: r.colorMatch }), ...(r.seed === undefined ? {} : { seed: r.seed }) } : {
      prompt: r.prompt, ...(r.count === undefined ? {} : { count: r.count }), ...samplingFields(r),
      ...(r.action === "create" ? { ...r.size, ...(r.aspectRatio === undefined ? {} : { aspectRatio: r.aspectRatio }) } : r.mask && r.replace ? { replace: true } : {}),
    }) };
  // The images go as bytes in a form (job-files.ts).
  const files: JobFiles = r.action === "upscale" ? { image: r.image.bytes }
    : { ...(r.references ? { references: r.references.map((i) => i.bytes) } : {}), ...(r.action === "edit" ? { image: r.image.bytes, mask: r.mask?.bytes } : {}) };
  const out = await withProgress(t, onProgress, (tag) => postJob(fields, files, (b, type) => answer(t, `/host/v1/images/${r.action}`, b, { ...type, ...tag }, signal)));
  if (!Array.isArray(out.images) || !out.images.length) throw new HostRefused("invalid", "image host returned no images");
  // The images are the answer's `images` parts, in the order its list names them.
  const pngs = (out as JobAnswer)[FILES]?.images ?? [];
  const images = out.images.map((i: { seed?: number }, n: number) => {
    const png = pngs[n];
    if (!png) throw new HostRefused("invalid", "image host returned no images");
    return { ...cleanPng(png), ...(i.seed === undefined ? {} : { seed: i.seed }) };
  });
  const sampling = samplingOf(out), loras = appliedLoras(out.loras), unused = unusedSettings(out.unused);
  return { images, ...(sampling ? { sampling } : {}), ...(loras ? { loras } : {}), ...(unused ? { unused } : {}) };
}

/**
 * The host answer's `unused`: those of the job's settings its workflow takes no input for (a shift on SDXL), so the
 * result doesn't say the job ran with them. Only names of `JobSettings`; undefined when there are none.
 */
export function unusedSettings(v: unknown): string[] | undefined {
  if (!Array.isArray(v)) return undefined;
  const out = v.filter((k): k is string => typeof k === "string" && (JOB_SETTINGS as readonly string[]).includes(k));
  return out.length ? out : undefined;
}

/** The `loras` a host job's answer names, or undefined when it names none or isn't a list of them. */
export function appliedLoras(v: unknown): AppliedLora[] | undefined {
  if (!Array.isArray(v) || !v.length) return undefined;
  const out = v.filter((l): l is AppliedLora => !!l && typeof l.file === "string" && typeof l.strength === "number" && Number.isFinite(l.strength))
    .map((l) => ({ file: l.file, strength: l.strength }));
  return out.length ? out : undefined;
}
