// Where a model runs, and how (DESIGN, "The host manages each GPU's VRAM").
// Each model has a placement and serving settings; each GPU says which
// servers it allows, how much to keep free, or that it's left out. A
// placement that can't work is refused when saved, with the reason.
import { HostError, invalid } from "./http.ts";
import type { Gpu } from "./gpus.ts";
import type { TextModel } from "./library.ts";
import { KOHARU_BYTES } from "./koharu.ts";

export type Server = "llamacpp" | "vllm" | "images" | "speech";
export const SERVERS: Server[] = ["llamacpp", "vllm", "images", "speech"];
export const SERVER_NAMES: Record<Server, string> = { llamacpp: "llama.cpp", vllm: "vLLM", images: "images", speech: "speech" };

export type Placement =
  | { mode: "auto" }
  | { mode: "gpus"; gpus: number[]; split?: number[]; parallel?: "tensor" | "pipeline" };

export interface ModelSettings {
  placement: Placement;
  contextLength?: number;
  /** llama.cpp */
  kvCacheType?: KvCacheType;
  flashAttention?: "auto" | "on" | "off";
  /** Layers on the GPUs, set by hand; the rest, with their cache, stay in system RAM. All unless set. */
  gpuLayers?: number;
  /**
   * llama.cpp: the most of the model, in bytes, that may stay in the host's system RAM allowance, for a longer
   * automatic context or a model too big for its GPUs. Unset keeps it on its GPUs.
   */
  systemRam?: number;
  /**
   * llama.cpp: where a per-layer embedding table over 4 GiB lives, instead of its rows being read from the file as
   * needed: "ram" loads it into system RAM, "gpu" onto the model's first GPU.
   */
  layerTable?: "ram" | "gpu";
  parallel?: number;
  /** llama.cpp's batch size, or vLLM's batched tokens. */
  batchSize?: number;
  /** vLLM */
  memoryShare?: number;
  maxSeqs?: number;
  dtype?: "auto" | "bfloat16" | "float16";
  /** Headless Koharu: whether a read detects each line's lettering style (off: every line in CCWildWords). */
  styles?: boolean;
  /** A Jinja chat template used instead of the model's own. */
  chatTemplate?: string;
  /** YaRN: raises the context's limit to the trained length times the factor. Off unless set. */
  stretch?: Stretch;
  /** Maya: a missing dspark setting lets the speed calibration choose. */
  dspark?: "auto" | "on" | "off";
  /** False leaves the vision projector or tower out. On when the model has one. */
  vision?: boolean;
  /** Strata reads pictures on the model's GPU, not the processor. The host's own (Scheduler.served), never saved. */
  visionDevice?: "gpu";
  /** llama.cpp: a projector picked by hand, relative to the models folder, instead of the one its name matches. */
  mmproj?: string;
  /** False turns off drafting, with MTP (llama.cpp) or a DFlash draft (vLLM too). On when the model has a draft or its own MTP layers. */
  mtp?: boolean;
  /** llama.cpp: tokens drafted ahead: with MTP 1 to 6, 2 unless set; with a DFlash draft up to its block, all of it unless set. */
  draftMax?: number;
  /**
   * llama.cpp: LoRA adapters loaded with the model, in order (their ids in a request), each relative to the models
   * folder with its strength, 0 to 2. A request may set other strengths for itself.
   */
  loras?: { file: string; strength: number }[];
}

/** The most tokens MTP drafts ahead. */
export const MTP_TOKENS = 6;
/** Whether a model runs with its projector and with its draft (MTP or DFlash), under its settings. */
export const hasVision = (model: TextModel) => model.engine === "maya" ? !!model.mayaParts?.vision : !!model.mmproj;
export const hasMayaMtp = (model: TextModel) => model.engine === "maya" && model.architecture !== "deepseek41" && !!model.builtInMtp;
/** On unless turned off. Strata's is on by itself only where the GPU has room to read the pictures (`readsOnGpu`): the processor takes minutes for each. */
export const usesVision = (model: TextModel, s: ModelSettings) => hasVision(model) && (s.vision ?? model.engine !== "strata");
export const usesMtp = (model: TextModel, s: ModelSettings) => (!!model.mtp || !!model.builtInMtp) && s.mtp !== false;

export interface Stretch {
  type: "yarn";
  factor: number;
  /** The context the model was trained for, as the recipe names it. */
  originalContext: number;
}

export interface GpuSettings {
  servers: Server[];
  /** Bytes always left free on this GPU. */
  keepFree: number;
  excluded: boolean;
}

/**
 * The most of the machine's memory the system RAM allowance may give models:
 * all of it less llama.cpp's prompt cache (an eighth, from 8 to 64 GiB) and
 * 8 GiB for the system.
 */
export const ramMost = (total: number) => Math.max(0, total - Math.min(64 * 1024 ** 3, Math.max(8 * 1024 ** 3, total / 8)) - 8 * 1024 ** 3);

const GIB = 1024 ** 3;
export const DEFAULT_CONTEXT = 32768;
/** The floor for Maya's automatic context, up to the trained limit. */
export const MAYA_CONTEXT = 262144;
/** The settings Maya and llama.cpp share. */
const MAYA_KEYS: readonly string[] = ["parallel", "vision", "mtp"];
/** The most requests Maya serves at once: its --parallel takes 1 to 8. */
export const MAYA_PARALLEL = 8;
/**
 * Strata's numbers here are those of its V100 build on compute capability 7.0, the only one the host has. A build for
 * other cards measures its own.
 *
 * Its automatic context, by its cache: 200K at f16 and 256K at q4_1, the longest run on a 16 GB CMP 100-210. 256K at
 * f16 ran out of memory there, so f16 gets it only on a card with room.
 */
const STRATA_CONTEXT = 204_800;
const STRATA_LONGEST = 262_144;
/** What a layer with a sliding window keeps: its 2,048 tokens and one step of a prompt (--prefill-chunk). */
const STRATA_RING = 4096;
/**
 * GPU memory Strata takes besides the model and its cache, as nvidia-smi counts it: 15,906 MiB in use on a CMP
 * 100-210 at 200K, f16, less the 13.5 GiB of both.
 */
const STRATA_FIXED = 2 * GIB;
/** What reading pictures on the GPU takes there: "about 5 GB" (strata-v100's muse/README.md). Its projector alone expands to 3.6 GiB. */
const STRATA_VISION = 5 * GIB;
/** The llama.cpp settings Strata takes too. */
const STRATA_KEYS: readonly string[] = ["kvCacheType", "vision", "mmproj", "mtp"];
const STRATA_KV: readonly string[] = ["f16", "q8_0", "q4_1"];
const LLAMA_KV: readonly string[] = ["f16", "q8_0", "q4_0"];
/** The cache type a model is served with: F16 in place of one its engine can't use. */
export const kvCacheOf = (model: TextModel, s: ModelSettings): KvCacheType =>
  s.kvCacheType && (model.engine === "strata" ? STRATA_KV : LLAMA_KV).includes(s.kvCacheType) ? s.kvCacheType : "f16";

/**
 * Saved settings as the model's engine takes them. A Muse Glimmer file keeps the settings saved for it when it moves
 * between llama.cpp and Strata, so what the other engine can't use is left out here: llama.cpp's own settings, a cache
 * type, and a placement on several GPUs or on one Strata can't use (`gpus`: those it can).
 */
export function settingsFor(model: TextModel, saved: ModelSettings, gpus: Gpu[]): ModelSettings {
  const s = { ...saved };
  if (s.kvCacheType && kvCacheOf(model, s) !== s.kvCacheType) delete s.kvCacheType;
  if (model.engine !== "strata") return s;
  const p = s.placement;
  if (p.mode === "gpus" && (p.gpus.length !== 1 || (gpus.length && !gpus.some((g) => g.index === p.gpus[0])))) s.placement = { mode: "auto" };
  return Object.fromEntries(Object.entries(s).filter(([k]) => k === "placement" || k === "contextLength" || STRATA_KEYS.includes(k))) as unknown as ModelSettings;
}
/** Dictation's default: about 20 minutes of Voxtral's audio (12.5 tokens a second), so it fits a 16 GB card. */
export const TRANSCRIBE_CONTEXT = 16384;
const defaultContext = (model: TextModel) => {
  if (model.engine === "maya") return MAYA_CONTEXT;
  return model.kind === "transcribe" ? TRANSCRIBE_CONTEXT : DEFAULT_CONTEXT;
};
/** llama.cpp reads a per-layer embedding table larger than this from the file as needed, unless it is kept in RAM. */
export const LAZY_TABLE = 4 * GIB;

/**
 * What a model keeps in system RAM under its settings for its per-layer embedding table, in bytes; 0 when it doesn't.
 * Loaded without mmap, the input embeddings llama.cpp keeps on the CPU become resident with it.
 */
export const tableInRam = (model: TextModel, s: ModelSettings) => (s.layerTable === "ram" ? tableBytes(model) : 0);

/** What `layerTable: "gpu"` puts on the model's first GPU: the per-layer embedding table alone (the input embeddings stay on the CPU); 0 otherwise. */
export const tableOnGpu = (model: TextModel, s: ModelSettings) => (s.layerTable === "gpu" && tableBytes(model) ? model.layerTable! : 0);

/** What `layerTable: "ram"` would keep in system RAM: a per-layer embedding table over 4 GiB and the input embeddings; 0 for a model without one. */
export const tableBytes = (model: TextModel) =>
  model.server === "llamacpp" && (model.layerTable ?? 0) > LAZY_TABLE ? model.layerTable! + (model.inputBytes ?? 0) : 0;
/** Each GPU a model uses needs room for the server's own buffers; with a measurement of those, for the driver's context and workspace. */
export const OVERHEAD = GIB / 2;
/**
 * What a GPU needs besides the estimate's weights and cache, from llama.cpp's
 * own measurement: bytes at any context (its compute buffers, the driver's
 * allowance), and bytes for each token of context (cache the estimate leaves
 * out, such as Qwen 4's indexer keys). Without one, the flat allowance.
 */
export type Overhead = Record<number, { fixed: number; perToken: number }>;
export const overheadOn = (overhead: Overhead | undefined, g: number, context: number) => {
  const o = overhead?.[g];
  return o ? o.fixed + o.perToken * context : OVERHEAD;
};
/** `q4_1` is Strata's, in place of llama.cpp's `q4_0`. */
const KV_BYTES = { f16: 2, q8_0: 1.0625, q4_0: 0.5625, q4_1: 0.625 };
type KvCacheType = keyof typeof KV_BYTES;

export const defaultGpu = (): GpuSettings => ({ servers: [...SERVERS], keepFree: GIB / 2, excluded: false });

/** The GPU setting a model's server falls under: whisper.cpp's dictation is speech, and Headless Koharu's picture work is images. */
export function serverOf(model: TextModel): Server {
  return model.server === "comfyui" || model.server === "koharu" ? "images" : model.server === "whispercpp" ? "speech" : model.server;
}

/** The longest context a model may be served with: what it was trained for, times its stretch. */
export function maxContextOf(model: TextModel, s: ModelSettings): number | null {
  const base = model.contextLength ?? s.stretch?.originalContext ?? null;
  return base === null ? null : base * (s.stretch?.factor ?? 1);
}

/**
 * Maya's cache per token across all slots. DeepSeek's and Mistral 5 Nano's upper bounds count a copy on each GPU.
 * Nano: 9 layers with a cache (its MTP block's included) of 1,280 bytes, f16; the engine halves it past 512K.
 */
export function mayaKvPerToken(model: TextModel, s: ModelSettings, cards: number): number {
  const bytes = model.architecture === "glm-dsa" ? 64_352 : model.architecture === "deepseek41" ? 1126 * cards
    : model.architecture === "nemochonk" ? 11_520 * cards : 7427;
  return bytes * (concurrentOf(model, s) ?? 1);
}

/**
 * Maya places experts itself, so its GPU reservation is the same at every context.
 * Estimate cache space using the pinned maya.py and serve/glm_dsa_product.py.
 * Count each parallel conversation's full window. The running engine confirms
 * the chosen length on load.
 */
function mayaContext(model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings, max: number, availableRam: number) {
  const placement = gpuOptions(model, s, gpus, settings)[0];
  if (!placement) return MAYA_CONTEXT;
  const free = Object.values(placement.need);
  const vram = free.reduce((sum, bytes) => sum + bytes, 0);
  const perToken = mayaKvPerToken(model, s, free.length);
  let tokens: number;
  if (model.architecture === "glm-dsa") {
    // g53_contexts: all KV stays on the GPUs. Leave 10% for experts, the dense
    // weights, and each card's workspace and driver reserve.
    const dense = (model.mayaQuant ? 17 : 14.5) * GIB;
    const room = 0.9 * vram - dense - free.length * (0.8 * GIB + 700 * 1024 ** 2);
    tokens = room / perToken;
  } else if (model.architecture === "nemochonk") {
    // Past the floor, only the VRAM the weights leave: a longer cache would push experts out to RAM.
    tokens = (0.9 * vram - model.size) / perToken;
  } else {
    // Never count an integrated GPU's shared memory twice.
    const shared = gpus.some((g) => g.integrated && placement.gpus.includes(g.index));
    const ram = shared ? 0 : availableRam;
    if (model.architecture === "deepseek41") {
      // ds4_recommended_context counts each GPU's copy of the cache. Maya-S's
      // 154 GiB working set excludes the two Engram shards read from disk.
      const weights = model.mayaParts ? 154 * GIB : model.size;
      tokens = Math.min(vram + ram - weights, Math.min(...free) * free.length) / perToken;
    } else {
      // GLM Flash streams KV beyond the first 32K to RAM (GLM_FIT_KV_RESIDENT).
      tokens = Math.min((vram + ram - model.size) / perToken, 32_768 + ram / perToken);
    }
  }
  return Math.min(max, MAX_CONTEXT, Math.max(MAYA_CONTEXT, Math.floor(tokens / 1024) * 1024));
}

/**
 * The context for a chat model with no saved one: the largest that fits some
 * way it may run with its GPUs as given, in steps of 1024 from 4096 up to its
 * maximum. Maya starts at 256K and counts free system RAM in place of
 * llama.cpp's allowance. A llama.cpp model whose System RAM is on gets the largest that its
 * GPUs and that RAM hold together (`allowance`: what is left of the host's
 * allowance for it, within the model's own limit); it keeps nothing there
 * when its GPUs hold its maximum. An embedding table kept in RAM takes from
 * the allowance either way. When nothing fits, 32k (never past its maximum),
 * so the load fails with the usual reason. With no maximum, 32k for the
 * status only: the scheduler refuses to load it (context_unknown).
 */
export function autoContext(model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings, allowance = 0, overhead?: Overhead): number {
  const max = maxContextOf(model, s);
  const fallback = Math.min(defaultContext(model), max ?? Infinity);
  if (max === null || model.kind !== "chat") return fallback;
  if (model.engine === "maya") return max > MAYA_CONTEXT ? mayaContext(model, s, gpus, settings, max, allowance) : fallback;
  // `ram`: what the model may move to system RAM to fit; `held`: what it may keep there at all, which an
  // embedding table in RAM takes from even when nothing else moves.
  const largest = (ram: number, most: number, held = ram) => {
    const fits = (context: number) => {
      const at = { ...s, contextLength: context };
      return options(model, at, gpus, settings, ram, overhead).some((o) => !neverFits(model, at, o, gpus, settings, held));
    };
    if (fits(most)) return most;
    // Steps of 1024: lo fits, hi doesn't.
    let lo = 4, hi = Math.ceil(most / 1024);
    if (hi <= lo || !fits(lo * 1024)) return null;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (fits(mid * 1024)) lo = mid; else hi = mid;
    }
    return lo * 1024;
  };
  let cap = max;
  if (model.engine === "strata") {
    cap = Math.min(max, STRATA_LONGEST);
    if (kvCacheOf(model, s) === "f16" && largest(0, cap, allowance) !== cap) cap = Math.min(max, STRATA_CONTEXT);
  }
  const onGpus = largest(0, cap, allowance);
  const withRam = onGpus !== max && allowance > 0 && spills(model, s) ? largest(ramCap(s, allowance), max) : null;
  return Math.max(onGpus ?? 0, withRam ?? 0) || fallback;
}

/**
 * vLLM's batch for a model with a sliding-window cache, which holds two
 * batches besides the window: its setting, else 512 for dictation, which keeps
 * Voxtral's cache to about 2.3 GiB (2,048, vLLM's default on a 24 GB card,
 * takes 5.7 GiB), and 2,048 for a chat model (Muse), whose windows take about
 * 0.6 GiB with it. Null for other models: the server's default.
 */
export const WINDOW_BATCH = 512;
const CHAT_WINDOW_BATCH = 2048;
export const batchOf = (model: TextModel, s: ModelSettings): number | null =>
  s.batchSize ?? (model.kvWindows || (model.draftWindow && usesMtp(model, s)) ? (model.kind === "chat" ? CHAT_WINDOW_BATCH : WINDOW_BATCH) : null);

/** Whether Strata's GPU has room to read pictures beside the model, its drafter and the set context (200K when automatic). */
export const readsOnGpu = (model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings): boolean => {
  if (model.engine !== "strata" || !hasVision(model)) return false;
  const at: ModelSettings = { ...s, vision: true, visionDevice: "gpu", contextLength: s.contextLength ?? STRATA_CONTEXT };
  return options(model, at, gpus, settings).some((o) => !neverFits(model, at, o, gpus, settings));
};

/** The selected context or the engine's default, capped at the model's maximum. */
export function contextOf(model: TextModel, s: ModelSettings): number {
  return Math.min(s.contextLength ?? defaultContext(model), maxContextOf(model, s) ?? Infinity);
}

/** A reranker reads a message and one memory at a time, so it is served with at most this much context whatever its file allows. */
const RERANK_CONTEXT = 8192;
/** The context a model's server is started with. */
export function servedContext(model: TextModel, s: ModelSettings): number {
  return model.kind === "rerank" ? Math.min(contextOf(model, s), RERANK_CONTEXT) : contextOf(model, s);
}

/**
 * Requests a chat model serves at once, sharing one cache of its context:
 * its setting (llama.cpp's parallel, vLLM's maxSeqs), else by its context:
 * 1 below 200k, 2 from 200k, 4 from 500k, the host's own default when unset.
 * Mistral 5 Nano on Maya defaults to 1 when drafting, since more slots disable MTP.
 * Lyrica sends no more at once than this reports. Null for other models.
 */
export function concurrentOf(model: TextModel, s: ModelSettings): number | null {
  if (model.kind !== "chat") return null;
  // Strata's memory holds one conversation.
  if (model.engine === "strata") return 1;
  const set = model.server === "vllm" ? s.maxSeqs : s.parallel;
  if (set) return set;
  if (model.engine === "maya" && (s.mtp === true || (model.architecture === "nemochonk" && usesMtp(model, s)))) return 1;
  const context = contextOf(model, s);
  return context >= 500_000 ? 4 : context >= 200_000 ? 2 : 1;
}

/** Bytes for the weights, and for the KV cache at the model's context. */
export function sizes(model: TextModel, s: ModelSettings): { weights: number; kv: number } {
  // Headless Koharu: its four small models and libtorch's working memory, as measured.
  if (model.kind === "translate") return { weights: KOHARU_BYTES, kv: 0 };
  if (model.kind === "image" || model.kind === "speak") return { weights: Math.round(model.size * 1.1 + (model.buffers ?? 0)), kv: 0 };
  // whisper.cpp: its file, and about half a gigabyte of buffers for the audio.
  if (model.server === "whispercpp") return { weights: Math.round(model.size * 1.1) + GIB / 2, kv: 0 };
  const context = model.kind === "embedding" ? Math.min(contextOf(model, s), 8192) : servedContext(model, s);
  const bytes = KV_BYTES[kvCacheOf(model, s)];
  const perToken = model.kvPerToken !== null ? model.kvPerToken * bytes : (2 * GIB) / DEFAULT_CONTEXT;
  if (model.engine === "strata") {
    // All on one GPU but the input embeddings, and the projector where the processor reads pictures. The windows are never quantized.
    const rings = (model.kvWindows ?? []).reduce((sum, w) => sum + w.elements * KV_BYTES.f16 * Math.min(STRATA_RING, context), 0);
    return { weights: model.size - (model.inputBytes ?? 0) + (usesMtp(model, s) ? model.mtpSize ?? 0 : 0) + STRATA_FIXED + (s.visionDevice === "gpu" && usesVision(model, s) ? STRATA_VISION : 0), kv: Math.round(rings + perToken * context) };
  }
  const extras = (usesVision(model, s) ? model.mmprojSize ?? 0 : 0) + (usesMtp(model, s) ? model.mtpSize ?? 0 : 0) + (model.loraBytes ?? 0);
  // llama.cpp keeps a per-layer embedding table off the GPUs unless told otherwise (layerTable "gpu", counted by option()).
  const table = model.server === "llamacpp" ? model.layerTable ?? 0 : 0;
  const weights = Math.round((model.size - table + extras) * 1.05) + (model.buffers ?? 0);
  const windows = [...(model.kvWindows ?? []), ...(model.draftWindow && usesMtp(model, s) ? [model.draftWindow] : [])];
  // vLLM keeps each window plus the tokens in flight: two batches, with async scheduling. llama.cpp keeps a window for
  // each request it serves at once and one step of a prompt (ubatch-size, 2048 at most here).
  const held = (window: number) => model.server === "vllm" ? window - 1 + 2 * batchOf(model, s)! : window * (concurrentOf(model, s) ?? 1) + 2048;
  const sliding = windows.reduce((sum, w) => sum + w.elements * bytes * Math.min(held(w.window), context), 0);
  // A dictation model's windows are all its cache.
  return { weights, kv: Math.round(sliding + (model.kvWindows && model.kind === "transcribe" ? 0 : perToken * context)) };
}

/** One way to run a model: its GPUs, and what it takes on each. */
export interface Option {
  gpus: number[];
  /** llama.cpp's tensor split, as ratios. */
  split: number[] | null;
  parallel: "tensor" | "pipeline" | null;
  /** vLLM's memory share on each of its GPUs. */
  share: number | null;
  need: Record<number, number>;
  /** Bytes kept in system RAM instead of on the GPUs (llama.cpp). */
  ram?: number;
  /** llama.cpp: the first N layers keep their experts in system RAM. */
  cpuMoe?: number;
  /** llama.cpp: layers on the GPUs, the rest in system RAM. */
  gpuLayers?: number;
}

const room = (g: Gpu, gs: GpuSettings) => g.total - gs.keepFree;
/** Auto's split: each GPU's free room less its server buffers, in whole GiB; by room alone when none is free. */
function autoSplit(gpus: Gpu[], settings: (i: number) => GpuSettings, context: number, overhead?: Overhead): number[] {
  const free = gpus.map((g) => Math.max(0, Math.floor((room(g, settings(g.index)) - Math.max(0, g.used) - overheadOn(overhead, g.index, context)) / GIB)));
  return free.some((n) => n > 0) ? free : gpus.map((g) => Math.max(1, Math.floor(room(g, settings(g.index)) / GIB)));
}
const matching = (gpus: Gpu[]) => gpus.every((g) => g.name === gpus[0]!.name && g.total === gpus[0]!.total);
const powerOfTwo = (n: number) => (n & (n - 1)) === 0;

function option(model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings, split?: number[], parallel?: "tensor" | "pipeline", overhead?: Overhead): Option {
  const { weights, kv } = sizes(model, s);
  const total = weights + kv;
  const ids = gpus.map((g) => g.index);
  if (serverOf(model) === "vllm") {
    const par = gpus.length === 1 ? null : parallel ?? (matching(gpus) && powerOfTwo(gpus.length) ? "tensor" : "pipeline");
    // vLLM reserves a share of each GPU: the one set, or what the model needs, in steps of 5%.
    const smallest = Math.min(...gpus.map((g) => g.total));
    const share = s.memoryShare ?? Math.min(0.95, Math.max(0.1, Math.ceil(((total / gpus.length + OVERHEAD) / smallest) * 20) / 20));
    return { gpus: ids, split: null, parallel: par, share, need: Object.fromEntries(gpus.map((g) => [g.index, Math.round(share * g.total)])) };
  }
  if (model.engine === "maya") {
    // Project Maya (the engine `maya`) places the model itself: the most-used experts on its GPUs, the next ones in
    // RAM, the rest read from the SSD. It takes all its GPUs have free (`used`: what other programs hold) but their
    // keep-free, as it asks to run alone, so nothing loads beside it, and fits itself to that.
    return { gpus: ids, split: null, parallel: null, share: null, need: Object.fromEntries(gpus.map((g) => [g.index, Math.max(0, room(g, settings(g.index)) - Math.max(0, g.used))])) };
  }
  if (model.engine === "strata") {
    // It fills what its GPU has free, so nothing loads beside it.
    return { gpus: ids, split: null, parallel: null, share: null, need: Object.fromEntries(gpus.map((g) => [g.index, Math.max(total, room(g, settings(g.index)) - Math.max(0, g.used))])) };
  }
  // llama.cpp splits by ratio: the one set, or by what each GPU has free for the weights and cache, in whole GiB,
  // so a GPU another program fills takes less of the model and the others more (any number of GPUs).
  const context = servedContext(model, s);
  const ratios = split ?? autoSplit(gpus, settings, context, overhead);
  const sum = ratios.reduce((a, b) => a + b, 0);
  // Layers left off the GPUs by hand take their share of the weights and cache to system RAM.
  const off = s.gpuLayers !== undefined && model.layers && s.gpuLayers < model.layers ? Math.round((total * (model.layers - s.gpuLayers)) / model.layers) : 0;
  // A per-layer embedding table kept in RAM takes from the allowance, though it was never on the GPUs; one put on a GPU goes whole to the first.
  const ram = off + tableInRam(model, s);
  const table = tableOnGpu(model, s);
  return {
    gpus: ids,
    split: gpus.length > 1 ? ratios : null,
    parallel: null,
    share: null,
    need: Object.fromEntries(gpus.map((g, i) => [g.index, Math.round(((total - off) * ratios[i]!) / sum + overheadOn(overhead, g.index, context) + (i === 0 ? table : 0))])),
    ...(ram ? { ram } : {}),
    ...(off ? { gpuLayers: s.gpuLayers } : {}),
  };
}

/** Whether a model may keep part of itself in the host's system RAM allowance: its System RAM is on. */
const spills = (model: TextModel, s: ModelSettings) => model.server === "llamacpp" && !model.engine && !!model.layers && !!s.systemRam && s.gpuLayers === undefined;
/** The system RAM a model may keep: the allowance, within the model's own limit when its System RAM is on. */
const ramCap = (s: ModelSettings, allowance: number) => Math.min(allowance, s.systemRam ?? allowance);

/**
 * An option that doesn't fit its GPUs (`used`: what other programs hold), with
 * what they lack moved to system RAM: the experts of its first layers, the
 * cheapest to run from RAM, else whole layers with their cache. Null when it
 * would leave no layer on the GPUs.
 */
export function spill(model: TextModel, s: ModelSettings, o: Option, gpus: Gpu[], settings: (i: number) => GpuSettings, overhead?: Overhead): Option | null {
  const layers = model.layers!;
  // A per-layer embedding table on the first GPU stays there whole: only the layers move.
  const table = tableOnGpu(model, s);
  const context = servedContext(model, s);
  const avail = o.gpus.map((i, k) => { const g = gpus.find((x) => x.index === i)!; return room(g, settings(i)) - Math.max(0, g.used) - overheadOn(overhead, i, context) - (k === 0 ? table : 0); });
  const { weights, kv } = sizes(model, s);
  const experts = model.expertLayers ?? [];
  const expertSum = experts.reduce((a, b) => a + b, 0);
  if (expertSum > 0) {
    // With every layer offloaded, llama.cpp splits layers + 1 slots: the last is the output layer, on the last GPU.
    const out = Math.min(model.outputBytes ?? 0, weights);
    // Each layer's bytes on a GPU: its share of everything but the experts and the output layer, plus its own experts unless kept in RAM.
    const base = (weights + kv - expertSum - out) / layers;
    const bytes = (n: number) => Array.from({ length: layers }, (_, l) => base + (l < n ? 0 : experts[l] ?? 0));
    // A split set by hand keeps its layers on each GPU; else the layers left are shared out to fit.
    const fixed = s.placement.mode === "gpus" && !!s.placement.split;
    const slots = layersBySplit(layers + 1, fixed ? o.split ?? [1] : [1]);
    const outOn = fixed ? slots.findLastIndex((c) => c > 0) : o.gpus.length - 1;
    for (let n = 1; n <= layers; n++) {
      const b = bytes(n);
      const counts = fixed || o.gpus.length === 1 ? slots.map((c, k) => c - (k === outOn ? 1 : 0)) : layersToFit(b, avail.map((a, k) => a - (k === outOn ? out : 0)));
      if (!counts) continue;
      const held = heldBy(b, counts).map((x, k) => x + (k === outOn ? out : 0));
      if (held.some((x, k) => x > avail[k]!)) continue;
      const ram = Math.round(experts.slice(0, n).reduce((a, x) => a + x, 0)) + (o.ram ?? 0);
      return {
        ...o,
        need: Object.fromEntries(o.gpus.map((i, k) => [i, Math.round(held[k]! + overheadOn(overhead, i, context) + (k === 0 ? table : 0))])),
        // In slots, the output layer's on the last GPU, so llama.cpp gives each GPU the layers planned for it.
        ...(o.gpus.length > 1 && !fixed ? { split: counts.map((c, k) => c + (k === outOn ? 1 : 0)) } : {}),
        ram, cpuMoe: n,
      };
    }
  }
  // Whole layers: llama.cpp spreads the layers left on the GPUs by the split, so each GPU sheds its share.
  const need = Object.fromEntries(o.gpus.map((i, k) => [i, o.need[i]! - (k === 0 ? table : 0)]));
  const sum = Object.values(need).reduce((a, b) => a + b, 0);
  const lack = Math.max(0, ...o.gpus.map((i, k) => ((need[i]! - overheadOn(overhead, i, context) - avail[k]!) * sum) / need[i]!));
  if (lack <= 0) return null;
  const perLayer = (weights + kv) / layers;
  const n = Math.ceil(lack / perLayer);
  if (n >= layers) return null;
  return { ...o, need: Object.fromEntries(o.gpus.map((i, k) => [i, Math.round(need[i]! - (n * perLayer * need[i]!) / sum + (k === 0 ? table : 0))])), ram: Math.round(n * perLayer) + (o.ram ?? 0), gpuLayers: layers - n };
}

/**
 * How many of `layers` slots llama.cpp gives each GPU under a split: slot l
 * goes to the first GPU whose share of the ratios reaches past l / layers.
 * With every layer offloaded it splits a model's layers + 1, the output layer
 * being the last.
 */
export function layersBySplit(layers: number, split: number[]): number[] {
  const total = split.reduce((a, b) => a + b, 0);
  const counts = split.map(() => 0);
  for (let l = 0; l < layers; l++) {
    let acc = 0, k = 0;
    for (; k < split.length - 1; k++) { acc += split[k]! / total; if (l / layers < acc) break; }
    counts[k]!++;
  }
  return counts;
}

/** Layers in order, as many to each GPU as fit it; null when they don't all fit. */
function layersToFit(bytes: number[], avail: number[]): number[] | null {
  const counts = avail.map(() => 0);
  let k = 0, used = 0;
  for (const b of bytes) {
    while (k < avail.length && used + b > avail[k]!) { k++; used = 0; }
    if (k === avail.length) return null;
    counts[k]!++;
    used += b;
  }
  return counts;
}

/** The bytes of the layers each GPU holds, given how many it has, in order. */
function heldBy(bytes: number[], counts: number[]): number[] {
  let l = 0;
  return counts.map((c) => { let n = 0; for (let i = 0; i < c; i++) n += bytes[l++] ?? 0; return n; });
}

/**
 * The ways a model may run, in order of preference. A chosen placement has
 * one; Auto tries each GPU that allows its server, largest first, then more
 * together, as few as it can, and last all of them. With an allowance, a way that can't fit `gpus` (their
 * `used` being what other programs hold) keeps what doesn't in system RAM,
 * and the ways are then ordered by what they keep there, least first.
 */
export function options(model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings, allowance = 0, overhead?: Overhead): Option[] {
  const found = gpuOptions(model, s, gpus, settings, overhead);
  if (!allowance || !spills(model, s)) return found;
  // Only a way that can't fit even once the host's other models are unloaded keeps part of the model in system RAM.
  const spilled = found.map((o) => (neverFits(model, s, o, gpus, settings) ? spill(model, s, o, gpus, settings, overhead) ?? o : o));
  // System RAM is far slower than any GPU: a way that keeps less there comes first, so a model that fits across all its GPUs uses them all before it spills.
  return spilled.map((o, i) => ({ o, i })).sort((a, b) => (a.o.ram ?? 0) - (b.o.ram ?? 0) || a.i - b.i).map((x) => x.o);
}

function gpuOptions(model: TextModel, s: ModelSettings, gpus: Gpu[], settings: (i: number) => GpuSettings, overhead?: Overhead): Option[] {
  const server = serverOf(model);
  const allowed = gpus.filter((g) => !settings(g.index).excluded && settings(g.index).servers.includes(server));
  const p = s.placement;
  // Several GPUs saved for llama.cpp mean nothing to Strata, which takes one: Auto.
  if (p.mode === "gpus" && (model.engine !== "strata" || p.gpus.length === 1)) {
    const chosen = p.gpus.map((i) => allowed.find((g) => g.index === i)).filter((g): g is Gpu => !!g);
    return chosen.length === p.gpus.length ? [option(model, s, chosen, settings, p.split, p.parallel, overhead)] : [];
  }
  // Maya runs on every GPU that allows llama.cpp, together.
  if (model.engine === "maya") return allowed.length ? [option(model, s, allowed, settings, undefined, undefined, overhead)] : [];
  const singles = [...allowed].sort((a, b) => room(b, settings(b.index)) - room(a, settings(a.index))).map((g) => option(model, s, [g], settings, undefined, undefined, overhead));
  // The speech server runs a voice model on one GPU, and Headless Koharu and Strata run on one.
  if (allowed.length < 2 || server === "speech" || model.kind === "translate" || model.engine === "strata") return singles;
  return [...singles, ...groups(allowed, settings).map((some) => option(model, s, some, settings, undefined, undefined, overhead)), option(model, s, allowed, settings, undefined, undefined, overhead)];
}

/** The GPUs past which Auto weighs only all of them together: the groups double with each GPU. */
const GROUPED = 6;

/**
 * The groups of two or more of these GPUs, short of all: fewest first, then those that match (vLLM runs two or four
 * alike in parallel, which is faster than layer by layer), then those with the most room.
 */
function groups(gpus: Gpu[], settings: (i: number) => GpuSettings): Gpu[][] {
  if (gpus.length > GROUPED) return [];
  const total = (some: Gpu[]) => some.reduce((n, g) => n + room(g, settings(g.index)), 0);
  return Array.from({ length: 2 ** gpus.length }, (_, bits) => gpus.filter((_, i) => bits & (1 << i)))
    .filter((some) => some.length > 1 && some.length < gpus.length)
    .sort((a, b) => a.length - b.length || Number(matching(b)) - Number(matching(a)) || total(b) - total(a));
}

/** Why an option can never fit, even with its GPUs empty and the system RAM allowance unused; null if it can. */
export function neverFits(model: TextModel, s: ModelSettings, o: Option, gpus: Gpu[], settings: (i: number) => GpuSettings, allowance = Infinity): string | null {
  const gb = (n: number) => (n / GIB).toFixed(1);
  if (o.ram && o.ram > ramCap(s, allowance)) {
    return ramCap(s, allowance) < allowance
      ? `This model needs about ${gb(o.ram)} GB of system RAM besides its GPUs, more than its System RAM limit of ${gb(ramCap(s, allowance))} GB.`
      : `This model needs about ${gb(o.ram)} GB of system RAM besides its GPUs, more than the host's allowance of ${gb(allowance)} GB.`;
  }
  if (serverOf(model) === "vllm") {
    // vLLM must fit the weights and the KV cache for its context inside its share of each GPU.
    const { weights, kv } = sizes(model, s);
    const name = "vLLM";
    for (const i of o.gpus) {
      const g = gpus.find((x) => x.index === i)!;
      const share = o.share! * g.total;
      if (weights / o.gpus.length + OVERHEAD > share) {
        return `This model's weights need about ${gb(weights / o.gpus.length + OVERHEAD)} GB on GPU ${i}, more than ${name}'s share of ${gb(share)} GB; raise the memory share or use more GPUs.`;
      }
      if ((weights + kv) / o.gpus.length + OVERHEAD > share) {
        return `A context of ${contextOf(model, s)} tokens needs about ${gb((weights + kv) / o.gpus.length + OVERHEAD - share)} GB more than ${name}'s share of GPU ${i}; lower the context length.`;
      }
    }
  }
  for (const i of o.gpus) {
    const g = gpus.find((x) => x.index === i)!;
    const has = room(g, settings(i)) - Math.max(0, g.used);
    if (o.need[i]! <= has) continue;
    const { kv } = sizes(model, s);
    const withoutKv = o.need[i]! - (kv * o.need[i]!) / Object.values(o.need).reduce((a, b) => a + b, 0);
    if (serverOf(model) !== "vllm" && withoutKv <= has) {
      return `A context of ${contextOf(model, s)} tokens needs about ${gb(o.need[i]! - has)} GB more than GPU ${i} has; lower the context length.`;
    }
    return `This model needs about ${gb(o.need[i]!)} GB on GPU ${i}, which has ${gb(has)} GB to give.`;
  }
  return null;
}

const int = (v: unknown, min: number, max: number, what: string) => {
  if (v === undefined) return;
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) throw invalid(`${what} must be a whole number from ${min} to ${max}.`);
};
const oneOf = (v: unknown, values: readonly string[], what: string) => {
  if (v !== undefined && !values.includes(v as string)) throw invalid(`${what} must be one of ${values.join(", ")}.`);
};

const LLAMA_ONLY = ["kvCacheType", "flashAttention", "gpuLayers", "systemRam", "layerTable", "parallel", "vision", "mmproj", "mtp", "draftMax", "loras"] as const;
const VLLM_ONLY = ["memoryShare", "maxSeqs", "dtype"] as const;
const KEYS = ["dspark", "placement", "contextLength", "batchSize", "chatTemplate", "stretch", "styles", ...LLAMA_ONLY, ...VLLM_ONLY];

const MAX_CONTEXT = 1_048_576;

/**
 * A stretch as saved: YaRN, a factor from 1 to 8 (whole for llama.cpp's
 * rope-scale), and the original context, which defaults to the trained
 * length. Only for chat models whose trained length the host read.
 */
function checkStretch(model: TextModel, server: Server, v: unknown): Stretch {
  if (model.kind !== "chat") throw invalid("Only chat models can be stretched.");
  if (!v || typeof v !== "object" || Array.isArray(v)) throw invalid("stretch is { type: \"yarn\", factor, originalContext }.");
  const o = v as Record<string, unknown>;
  if (!model.contextLength && o.originalContext === undefined) throw invalid("The host couldn't read how long a context this model was trained for: give the original context to stretch from.");
  for (const k of Object.keys(o)) if (!["type", "factor", "originalContext"].includes(k)) throw invalid(`Unknown stretch field: ${k}.`);
  if (o.type !== "yarn") throw invalid("stretch.type must be yarn.");
  const whole = server === "llamacpp";
  if (typeof o.factor !== "number" || !Number.isFinite(o.factor) || o.factor < 1 || o.factor > 8 || (whole && !Number.isInteger(o.factor))) {
    throw invalid(whole ? "stretch.factor must be a whole number from 1 to 8 for llama.cpp." : "stretch.factor must be from 1 to 8.");
  }
  int(o.originalContext, 512, MAX_CONTEXT, "stretch.originalContext");
  return { type: "yarn", factor: o.factor, originalContext: (o.originalContext as number | undefined) ?? model.contextLength! };
}

/** The one way to run a server on the CPU: no GPUs, nothing counted against them. */
export const CPU_OPTION: Option = { gpus: [], split: null, parallel: null, share: null, need: {} };

/**
 * Checks settings as they are saved: their shape, and that the placement can
 * work on these GPUs. `onCpu`: the server runs on the CPU here (speech on a
 * host without CUDA), so only Auto is taken.
 */
export function validate(model: TextModel, body: Record<string, unknown>, gpus: Gpu[], settings: (i: number) => GpuSettings, onCpu = false, allowance = 0): ModelSettings {
  for (const k of Object.keys(body)) if (!KEYS.includes(k)) throw invalid(`Unknown setting: ${k}.`);
  const server = serverOf(model);
  const parts = model.engine === "maya" ? model.mayaParts : undefined;
  if (body.dspark !== undefined && (!parts?.dspark || !["auto", "on", "off"].includes(body.dspark as string)))
    throw invalid("dspark needs a Maya drafter and must be auto, on or off.");
  if (model.kind === "translate") {
    const extra = Object.keys(body).find((k) => k !== "placement" && k !== "styles");
    if (extra) throw invalid(`${extra} isn't a setting for Headless Koharu; it has a placement and styles only.`);
    if (body.styles !== undefined && typeof body.styles !== "boolean") throw invalid("styles is true or false.");
  } else if (body.styles !== undefined) {
    throw invalid("styles is a setting for Headless Koharu only.");
  } else if (server === "images") throw invalid("Image recipes run on ComfyUI's GPU and have no settings here.");
  if (server === "speech") {
    const extra = Object.keys(body).find((k) => k !== "placement");
    if (extra) throw invalid(`${extra} isn't a setting for a ${model.kind === "speak" ? "voice" : "dictation"} model; it has a placement only.`);
    if (onCpu && (body.placement as Placement | undefined)?.mode !== "auto") throw invalid("Voice models run on the CPU on this host: the placement is { mode: \"auto\" }.");
    if (onCpu) return body as unknown as ModelSettings;
  }
  // Keep a disabled draft preference when its drive is missing. It still applies when the drive returns.
  const draftOff = server === "vllm" && model.kind === "chat" && body.mtp === false;
  for (const k of server === "vllm" ? LLAMA_ONLY : VLLM_ONLY) {
    if (k === "mtp" && (model.mtp || model.builtInMtp || draftOff)) continue;
    if (body[k] !== undefined) throw invalid(`${k} is for ${server === "vllm" ? "llama.cpp" : "vLLM"} models.`);
  }
  if (model.engine === "maya") {
    if (body.mtp !== undefined && !hasMayaMtp(model)) throw invalid("This model has no built-in Maya MTP block.");
    if (body.mtp === true && Number(body.parallel) > 1) throw invalid("Maya MTP needs Parallel set to 1.");
    const k = LLAMA_ONLY.find((x) => body[x] !== undefined && !MAYA_KEYS.includes(x));
    if (k) throw invalid(`${k} is for llama.cpp; Maya serves this model.`);
    for (const x of ["batchSize", "chatTemplate", "stretch"]) if (body[x] !== undefined) throw invalid(`${x} is for llama.cpp; Maya serves this model.`);
    if (typeof body.parallel === "number" && body.parallel > MAYA_PARALLEL) throw invalid(`Maya serves ${MAYA_PARALLEL} requests at once at most.`);
  }
  if (model.engine === "strata") {
    const k = [...LLAMA_ONLY.filter((x) => !STRATA_KEYS.includes(x)), "batchSize", "chatTemplate", "stretch"].find((x) => body[x] !== undefined);
    if (k) throw invalid(`${k} is for llama.cpp; Strata serves this model.`);
    if ((body.placement as { gpus?: unknown[] } | undefined)?.gpus?.length! > 1) throw invalid("Strata runs a model on one GPU.");
  }
  int(body.contextLength, 512, MAX_CONTEXT, "contextLength");
  if (body.stretch !== undefined) body.stretch = checkStretch(model, server, body.stretch);
  // A factor of 1 is no stretch: nothing is passed to the server.
  if ((body.stretch as Stretch | undefined)?.factor === 1) delete body.stretch;
  const max = maxContextOf(model, body as unknown as ModelSettings);
  if (typeof body.contextLength === "number" && max && body.contextLength > max) {
    const stretch = (body.stretch as Stretch | undefined)?.factor;
    throw invalid(stretch && stretch > 1
      ? `This model was trained for ${model.contextLength} tokens; with a stretch of ${stretch} it serves ${max} at most.`
      : `This model was trained for ${model.contextLength} tokens of context at most.`);
  }
  oneOf(body.kvCacheType, model.engine === "strata" ? STRATA_KV : LLAMA_KV, "kvCacheType");
  oneOf(body.flashAttention, ["auto", "on", "off"], "flashAttention");
  // llama.cpp needs flash attention for a quantized V cache.
  if ((body.kvCacheType === "q8_0" || body.kvCacheType === "q4_0") && (body.flashAttention ?? "on") !== "on") {
    throw invalid("A q8_0 or q4_0 KV cache needs flashAttention set to on.");
  }
  int(body.gpuLayers, 0, 999, "gpuLayers");
  // Bytes; left out keeps the model on its GPUs.
  if (body.systemRam !== undefined && (typeof body.systemRam !== "number" || !Number.isInteger(body.systemRam) || body.systemRam < GIB || body.systemRam > 1024 * GIB)) {
    throw invalid("systemRam is the most bytes the model may keep in system RAM, from 1 GiB, or left out to keep it on its GPUs.");
  }
  if (body.layerTable !== undefined) {
    if (body.layerTable !== "ram" && body.layerTable !== "gpu") throw invalid("layerTable is \"ram\" or \"gpu\", or left out to read it from the file.");
    if (!tableBytes(model)) throw invalid("This model has no per-layer embedding table over 4 GiB.");
    if (body.layerTable === "ram" && !allowance) throw invalid("Keeping the embedding table in RAM takes from the host's system RAM allowance, which is off.");
  }
  for (const k of ["vision", "mtp"] as const) if (body[k] !== undefined && typeof body[k] !== "boolean") throw invalid(`${k} is true or false.`);
  if (body.mmproj !== undefined && (typeof body.mmproj !== "string" || model.kind !== "chat")) throw invalid("mmproj is a projector's path, for a chat model.");
  // Turned off, they stay saved when their file has gone.
  if (body.vision && !hasVision(model)) throw invalid("This model has no vision projector.");
  const drafts = !!model.mtp || !!model.builtInMtp;
  if (body.mtp && !drafts) throw invalid("This model has no MTP or DFlash file, or MTP layers.");
  // Its limit is the drafter's own.
  if (!drafts) delete body.draftMax;
  int(body.draftMax, 1, model.draftTokens ?? MTP_TOKENS, "draftMax");
  if (body.loras !== undefined) {
    const list = body.loras;
    const ok = (x: unknown) => !!x && typeof x === "object" && typeof (x as { file?: unknown }).file === "string" && typeof (x as { strength?: unknown }).strength === "number"
      && (x as { strength: number }).strength >= 0 && (x as { strength: number }).strength <= 2 && Object.keys(x).length === 2;
    if (!Array.isArray(list) || list.length > 8 || !list.every(ok) || new Set(list.map((x) => x.file)).size !== list.length) {
      throw invalid("loras lists up to 8 adapters, each once, as { file, strength } with a strength from 0 to 2.");
    }
    if (model.kind !== "chat") throw invalid("LoRAs are for chat models.");
    if (!list.length) delete body.loras;
  }
  int(body.parallel, 1, 64, "parallel");
  int(body.batchSize, 32, 65536, "batchSize");
  int(body.maxSeqs, 1, 1024, "maxSeqs");
  oneOf(body.dtype, ["auto", "bfloat16", "float16"], "dtype");
  if (body.memoryShare !== undefined && (typeof body.memoryShare !== "number" || body.memoryShare < 0.05 || body.memoryShare > 0.95)) {
    throw invalid("memoryShare must be from 0.05 to 0.95.");
  }
  if (body.chatTemplate !== undefined && (typeof body.chatTemplate !== "string" || body.chatTemplate.length > 64 * 1024)) {
    throw invalid("chatTemplate must be text, at most 64 kB.");
  }

  const p = body.placement as Placement | undefined;
  if (!p || typeof p !== "object") throw invalid("placement is needed: { mode: \"auto\" } or { mode: \"gpus\", gpus: [...] }.");
  if (p.mode === "gpus") {
    const chosen = p.gpus;
    if (!Array.isArray(chosen) || !chosen.length || chosen.some((i) => !Number.isInteger(i)) || new Set(chosen).size !== chosen.length) {
      throw invalid("gpus must list one or more GPUs, each once.");
    }
    for (const i of chosen) {
      const g = gpus.find((x) => x.index === i);
      if (!g) throw invalid(`There's no GPU ${i}.`);
      const gs = settings(i);
      if (gs.excluded) throw invalid(`GPU ${i} is left out.`);
      if (!gs.servers.includes(server)) throw invalid(`GPU ${i} doesn't allow ${SERVER_NAMES[server]}.`);
    }
    if (p.split !== undefined) {
      if (server !== "llamacpp") throw invalid("split is for llama.cpp; vLLM splits evenly.");
      if (!Array.isArray(p.split) || p.split.length !== chosen.length || p.split.some((r) => typeof r !== "number" || !Number.isFinite(r) || r < 0.01 || r > 1000)) {
        throw invalid("split must give a ratio from 0.01 to 1000 for each GPU.");
      }
    }
    if (p.parallel !== undefined) {
      if (server !== "vllm") throw invalid("parallel is for vLLM; llama.cpp splits by ratio.");
      oneOf(p.parallel, ["tensor", "pipeline"], "parallel");
      const picked = chosen.map((i) => gpus.find((x) => x.index === i)!);
      if (p.parallel === "tensor" && (!matching(picked) || !powerOfTwo(picked.length))) {
        throw invalid("Tensor parallel needs matching GPUs, two, four or eight of them; use pipeline parallel.");
      }
    }
    if (server === "speech" && chosen.length > 1) throw invalid(`A ${model.kind === "speak" ? "voice" : "dictation"} model runs on one GPU.`);
    if (model.kind === "translate" && chosen.length > 1) throw invalid("Headless Koharu runs on one GPU.");
    for (const k of Object.keys(p)) if (!["mode", "gpus", "split", "parallel"].includes(k)) throw invalid(`Unknown placement field: ${k}.`);
  } else if (p.mode !== "auto" || Object.keys(p).length !== 1) {
    throw invalid("placement is { mode: \"auto\" } or { mode: \"gpus\", gpus: [...] }.");
  }

  const s = body as unknown as ModelSettings;
  // With no context saved, it is checked at the one it would be served with.
  const at = s.contextLength === undefined && model.kind === "chat" ? { ...s, contextLength: autoContext(model, s, gpus, settings, allowance) } : s;
  const opts = options(model, at, gpus, settings, allowance);
  if (!opts.length) throw invalid(`No GPU allows ${SERVER_NAMES[server]}.`);
  // Auto needs one way that can work; a chosen placement must work as chosen.
  const reasons = opts.map((o) => neverFits(model, at, o, gpus, settings, allowance));
  // Why the way with the most GPUs can't: the one with the best chance, so its reason says the most.
  const widest = opts.reduce((best, o, i) => (o.gpus.length > opts[best]!.gpus.length ? i : best), 0);
  if (reasons.every((r) => r !== null)) throw new HostError(400, "too_big", reasons[widest]!);
  return s;
}

/** A key for remembering measured VRAM per placement. */
export const placementKey = (o: Option) =>
  `${o.gpus.join("+")}${o.split ? `:${o.split.join(",")}` : ""}${o.share ? `@${o.share}` : ""}${o.cpuMoe ? `/moe${o.cpuMoe}` : ""}${o.gpuLayers !== undefined ? `/ngl${o.gpuLayers}` : ""}`;
