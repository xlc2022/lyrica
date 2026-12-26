// Who gets each GPU's memory (DESIGN, "The host manages each GPU's VRAM").
// Each model has a placement: one GPU, several, or Auto. A GPU can hold
// several models of any mix; a model split over several GPUs counts against
// each and loads only when all have room. Requests wait in one queue, served
// chat first, then images, then background work; a request waiting for room
// holds its GPUs against lower ones. Idle models are unloaded least recently
// used first, never a pinned one or one in use. A model that can't fit fails
// with a plain reason instead of running out of memory.
import { freemem, totalmem } from "node:os";
import { isDeepStrictEqual } from "node:util";
import { HostError, invalid } from "./http.ts";
import { ENGINE_NAMES, engineOf, notInstalled, type EngineId } from "./engines.ts";
import { loadCancelled, type Backend, type LoadProgress, type Measured } from "./backends.ts";
import { isCmp, type Gpu, type GpuMonitor } from "./gpus.ts";
import { MAYA_ARCHITECTURES, MAYA_OWN_ARCHITECTURES, STRATA_ARCHITECTURE, type Engine, type TextModel } from "./library.ts";
import type { Logger } from "./log.ts";
import {
  autoContext, concurrentOf, contextOf, mayaKvPerToken, CPU_OPTION, maxContextOf, defaultGpu, neverFits, options, OVERHEAD, overheadOn, placementKey, ramMost, readsOnGpu, servedContext, serverOf, settingsFor, sizes, SERVER_NAMES, SERVERS, usesMtp, usesVision,
  type GpuSettings, type ModelSettings, type Option, type Overhead, type Server,
} from "./placement.ts";
import type { StateFile } from "./state.ts";

export type Priority = "chat" | "image" | "background";
export const PRIORITIES: Priority[] = ["chat", "image", "background"];

const RANK: Record<Priority, number> = { chat: 0, image: 1, background: 2 };

/**
 * The oldest NVIDIA compute capability each server's image has kernels for, when
 * main.ts says nothing: vLLM v0.32.0's image is built for 7.5 and newer
 * (torch_cuda_arch_list in its docker/Dockerfile), so a CMP 100-210 (7.0) or
 * a Pascal card never runs it.
 */
const MIN_COMPUTE: Partial<Record<Server, number>> = { vllm: 7.5 };
/** The CMP 100-210's compute capability, for a driver whose nvidia-smi doesn't report one. */
const CMP_COMPUTE = 7.0;
/** The compute capability Strata's image is built for (host/strata/Dockerfile): a V100's, and a CMP 100-210's. */
export const STRATA_COMPUTE = 7.0;
const GIB = 1024 ** 3;

export const paused = () => new HostError(503, "paused", "The model host is paused.");
const restarting = () => new HostError(503, "restarting", "The model host is restarting.");
const cancelled = () => new HostError(499, "cancelled", "The request was cancelled.");

interface Loaded {
  model: TextModel;
  option: Option;
  /** Bytes it takes on each of its GPUs: measured, else expected. */
  vram: Record<number, number>;
  /** What it was loaded with: its saved settings, with the context in effect. */
  settings: ModelSettings;
  /** The original settings, before automatic context and parallelism, to restore if a reload fails. */
  saved: ModelSettings;
  ready: boolean;
  /** While it is being unloaded: settles when that has ended. */
  unloading?: Promise<void>;
  active: number;
  lastUsed: number;
  warmed: boolean;
  /** Actual load delta, independent of a larger measurement saved from an earlier run. */
  loadVram?: Record<number, number>;
  /** While loading: the disk's read total when the load began, and the bytes the load reads. */
  loading?: { read0: number; of: number };
}

/** How long an explicit Load waits: a measurement, then a load of up to 10 minutes, with room for reading a large model from disk. */
const LOAD_WAIT_MS = 15 * 60_000;
/** A change in a GPU's use smaller than this is noise, not a model letting go. */
const NOISE = 64 * 1024 ** 2;

/** Where a queued request is: waiting for work on its GPUs (and what that is), or for its model to load. */
export type QueuePhase = { state: "waiting"; busyWith: string } | { state: "loading" };

/** `waitLimit`: the longest wait in the queue, in ms, in place of its priority's. `phase`: told as the request waits. */
export interface RunOptions { waitLimit?: number; phase?: (p: QueuePhase) => void }

interface Job {
  model: TextModel;
  priority: Priority;
  seq: number;
  /** A fixed GPU (ComfyUI's), instead of the model's placement. */
  gpu?: number;
  /** The operator's own Load, Pin or changed settings, not a request from Lyrica. */
  asked?: true;
  resolve: (l: Loaded) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
  /** Told when it starts waiting for other work, or for its model to load. */
  phase?: (p: QueuePhase) => void;
  last?: string;
  /** The GPUs it is waiting for, once known: for the queue counts and the busy message. */
  waitingOn: number[];
  /** Those of them it waits for a busy model to leave: later requests for a model loaded there give way (givesWay). */
  room?: number[];
  /** Plans the server's measurement sent back for more room; after two, the measured need is final. */
  rounds?: number;
}

export interface SchedulerOptions {
  monitor: GpuMonitor;
  backends: { llamacpp: Backend; vllm: Backend; maya?: Backend; strata?: Backend; comfyui?: Backend; speech?: Backend; whispercpp?: Backend; koharu?: Backend };
  state: StateFile;
  log: Logger;
  now?: () => number;
  /** Longest wait in the queue, per priority, in ms. */
  waitLimits?: Record<Priority, number>;
  /** The engines installed here; all of them when not given. */
  installed?: ReadonlySet<EngineId>;
  /** Whether this machine can run an engine that isn't installed: its models stay listed. */
  offers?: (id: EngineId) => boolean;
  /** The servers this host runs on its GPUs (a Vulkan host runs llama.cpp only). */
  servers?: Server[];
  /**
   * Servers that run on the CPU here instead: speech, on a host without
   * CUDA. Their models take no GPU memory and need no placement.
   */
  cpuServers?: Server[];
  /** Each NVIDIA GPU's compute capability (7.5 for sm_75), where nvidia-smi reports it. */
  computeCap?: (index: number) => number | undefined;
  /** The oldest compute capability each server's image runs on; a GPU older than that never allows it. */
  minCompute?: Partial<Record<Server, number>>;
  /** How the servers reach the GPUs, for the status. */
  gpuBackend?: "cuda" | "rocm" | "vulkan" | null;
  /**
   * The servers that can use an integrated GPU's shared memory: llama.cpp on
   * Vulkan, or on ROCm with unified memory. The others see its carve-out only.
   */
  sharedMemory?: Server[];
  /** Longest wait, in ms, for an unloaded model's memory to come back before the next load is planned. */
  settleMs?: number;
  /** How long, in ms, an unloaded model's GPU must stop freeing memory before it counts as done. */
  quietMs?: number;
  /** The machine's memory, for the system RAM allowance's limit. */
  memoryBytes?: number;
  /** Bytes read so far from the models folder's disk (a running total), for a load's progress; none where it can't be read. */
  disk?: () => number;
}

/** What a loading model's progress looks like in the status. */
export interface Loading { read: number; of: number }

export type HostRunState = "running" | "pausing" | "paused" | "restarting";

/** `evict`: unload these first, then plan again once their memory is back. */
type Plan = { option: Option; evict: Loaded[] } | { wait: number[] } | HostError;

const shareGpu = (a: Loaded, b: Loaded): boolean => a.option.gpus.some((g) => b.option.gpus.includes(g));

/** Lyrica calls an embedding model and a reranker on every turn (recall), so a loaded one stays, and other models are sized around it. */
const recalls = (m: TextModel): boolean => m.kind === "embedding" || m.kind === "rerank";

/**
 * Models whose own server needs newer GPUs than the setting they share: Headless Koharu counts as images, but its
 * libtorch is CUDA 13.2, which runs on compute capability 7.5 and up (Turing), while sd.cpp lets images use a CMP's 7.0.
 */
export const MODEL_COMPUTE: Record<string, number> = { koharu: 7.5 };

export class Scheduler {
  private readonly o: SchedulerOptions;
  private readonly now: () => number;
  private readonly limits: Record<Priority, number>;
  private readonly loaded = new Map<string, Loaded>();
  private queue: Job[] = [];
  private gpus: Gpu[] = [];
  private seq = 0;
  private pumping = false;
  private again = false;
  private changing = 0;
  /** Invalidates GPU-delta attribution when another request or memory change starts. */
  private memoryEpoch = 0;
  /** Counts changes to the settings that a load is planned by: one planned before a change is planned again. */
  private rules = 0;
  /** While start() clears the servers: what they still hold isn't known yet, so nothing is planned. */
  private clearing = false;
  /** GPUs whose unloaded model's memory hasn't come back yet: the lowest use seen, when it last fell (null: not yet), when it began, and the use to expect once all of it is back (null: not known). */
  private readonly releasing = new Map<number, { until: number; low: number; fell: number | null; at: number; target: number | null }>();
  /** The GPUs that the load, with its evictions, or the reload under way takes memory on. */
  private working: Set<number> | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  runState: HostRunState = "running";
  /** What went wrong the last time the host paused, restarted or reset: shown in the status. */
  problems: string[] = [];
  /** Pause, resume and restart run one after another. */
  private transition: Promise<unknown> = Promise.resolve();
  /** The last thing asked for, Pause or Resume: a Resume still waiting its turn gives way to a later Pause. */
  private wantPaused = false;

  constructor(o: SchedulerOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.limits = o.waitLimits ?? { chat: 120_000, image: 300_000, background: 900_000 };
  }

  /** Reads the GPUs, clears the servers, and loads pinned models unless paused. Requests that arrive meanwhile wait for the servers to be cleared, or are refused when it is paused. */
  async start(models: TextModel[]): Promise<void> {
    const wasPaused = this.o.state.get().paused;
    if (wasPaused) this.runState = "paused";
    this.clearing = true;
    // A Pause, Resume or Restart asked for meanwhile comes after.
    await this.serial(() => this.clearServers().finally(() => {
      this.clearing = false;
      this.kick();
    }));
    if (!wasPaused && this.runState === "running") await this.loadPins(models);
  }

  /** Stops what the servers still run from before this start, and notes the GPUs whose memory is coming back. */
  private async clearServers(): Promise<void> {
    this.gpus = await this.o.monitor.read();
    const before = this.gpus;
    // Each of them, even when another is down: pins are planned around what an old server still holds.
    await Promise.all(Object.entries(this.o.backends).map(([server, b]) =>
      b?.reset().catch((e: unknown) => this.o.log("not reset", { server, error: e instanceof Error ? e.message : "error" }))));
    await this.readGpus();
    const now = Date.now();
    for (const { index, used } of before) {
      const low = this.gpus.find((g) => g.index === index)?.used ?? used;
      // What the old servers held is coming back: how much of it is still to come isn't known.
      if (low < used - NOISE) this.releasing.set(index, { until: now + (this.o.settleMs ?? 30_000), low, fell: now, at: now, target: null });
    }
  }

  get gpuBackend(): "cuda" | "rocm" | "vulkan" | null {
    return this.o.gpuBackend ?? null;
  }

  /** The servers this host runs on its GPUs. */
  get servers(): Server[] {
    return (this.o.servers ?? SERVERS).filter((s) => !this.cpuServers.includes(s));
  }

  /** The servers this host runs on the CPU. */
  get cpuServers(): Server[] {
    return this.o.cpuServers ?? [];
  }

  /** The engines installed here, by ID; none named when the host wasn't told. */
  get installed(): EngineId[] | undefined {
    return this.o.installed && [...this.o.installed];
  }

  /** The engine a model needs that isn't installed here, by name. */
  private missingEngine(model: TextModel): string | null {
    const id = engineOf(model, this.o.installed?.has("sdcpp") || this.o.offers?.("sdcpp") ? "sdcpp" : "comfyui");
    return !this.o.installed || this.o.installed.has(id) ? null : ENGINE_NAMES[id];
  }

  /** Whether this host lists the model: whisper.cpp's and Koharu's only where they are installed or could be. */
  serves(model: TextModel): boolean {
    if (model.engine) return !!this.o.backends[model.engine];
    if (model.server === "koharu") return !!this.o.backends.koharu || !!this.o.offers?.("koharu");
    return model.server !== "whispercpp" || !!this.o.backends.whispercpp || !!this.o.offers?.("whispercpp");
  }

  /** The servers this host runs in llama.cpp's place for some models: Maya and Strata, where they're installed. */
  get engines(): Engine[] {
    return (["maya", "strata"] as const).filter((e) => this.o.backends[e]);
  }

  /** The model as this host serves it: a DeepSeek V4.1 or GLM-5.3 GGUF, or Maya's own GLM-5.3-Flash or Mistral 5 Nano quant, is Maya's where that engine is installed (docs/briefs/maya-engine.md). A Muse Glimmer GGUF can be Strata's (strataOrLlama). Any other is llama.cpp's. */
  withEngine(scanned: TextModel): TextModel {
    const model = this.strataOrLlama(scanned);
    if (model.engine) return model;
    return this.o.backends.maya && model.format === "gguf" && !!model.architecture && (MAYA_ARCHITECTURES.includes(model.architecture) || (!!model.mayaQuant && MAYA_OWN_ARCHITECTURES.includes(model.architecture))) && model.kind === "chat"
      ? { ...model, engine: "maya", capabilities: { ...model.capabilities, vision: !!model.mayaParts?.vision,
        ...(model.mayaParts?.dspark ? { dspark: true } : {}), ...(model.mayaParts?.direction ? { ablate: true } : {}) },
        ...(model.mayaSampling ? { sampling: model.mayaSampling } : {}) } : model;
  }

  /**
   * A Muse Glimmer GGUF marked as Strata's, where that engine is installed and a V100-class card holds the file whole
   * (docs/briefs/strata-engine.md), else as llama.cpp's. The card must allow llama.cpp and not be excluded, and its
   * settings can change while the host runs, so this is asked again each time. A loaded model stays where it is.
   */
  strataOrLlama(model: TextModel): TextModel {
    if (!this.o.backends.strata || model.format !== "gguf" || model.architecture !== STRATA_ARCHITECTURE || model.kind !== "chat") return model;
    const strata: TextModel = { ...model, engine: "strata" };
    const loaded = this.loaded.get(model.id);
    const { weights, kv } = sizes(strata, { placement: { mode: "auto" } });
    const here = loaded ? loaded.model.engine === "strata" : this.gpusOf(strata).some((g) => {
      const s = this.gpuSettings(g.index);
      return !s.excluded && s.servers.includes("llamacpp") && weights + kv <= g.total - s.keepFree;
    });
    if (here === (model.engine === "strata")) return model;
    if (here) return strata;
    const { engine: _, ...llama } = model;
    return llama;
  }

  /** The GPUs Strata's image has kernels for, by index. */
  get strataGpus(): number[] {
    return this.gpus.filter((g) => this.capability(g.index) === STRATA_COMPUTE).map((g) => g.index);
  }

  onCpu(model: TextModel): boolean {
    return this.cpuServers.includes(serverOf(model));
  }

  /** The GPUs a model may be placed on: for Strata's only the V100-class ones, which its kernels are built for. */
  gpusOf(model: TextModel): Gpu[] {
    const gpus = this.gpusFor(serverOf(model));
    return model.engine === "strata" ? gpus.filter((g) => this.strataGpus.includes(g.index)) : gpus;
  }

  /**
   * The GPUs as one server sees them: an integrated GPU offers a server that
   * can't use shared memory its carve-out only.
   */
  gpusFor(server: Server): Gpu[] {
    if (this.o.sharedMemory?.includes(server)) return this.gpus;
    return this.gpus.map((g) => (g.carveOut ? { ...g, total: g.carveOut.total, used: g.carveOut.used } : g));
  }

  /**
   * The GPUs as a load is planned on them. ComfyUI takes a recipe's memory
   * during each job and frees much of it after, so a GPU holding a recipe
   * counts at least what its models were measured to take: read between
   * jobs, it would look free, and a model loaded into that room leaves the
   * recipe's next job none.
   */
  private planningView(server: Server): Gpu[] {
    return this.gpusFor(server).map((g) => {
      const on = [...this.loaded.values()].filter((l) => l.option.gpus.includes(g.index));
      if (!on.some((l) => l.model.server === "comfyui")) return g;
      return { ...g, used: Math.max(g.used, on.reduce((n, l) => n + (l.vram[g.index] ?? 0), 0)) };
    });
  }

  async validationGpus(model: TextModel): Promise<Gpu[]> {
    await this.readGpus();
    return this.gpusOf(model).map((g) => ({ ...g, used: Math.max(0, g.used - [...this.loaded.values()].reduce((n, l) => n + (l.vram[g.index] ?? 0), 0)) }));
  }

  /** A router child disappeared; the next request must load it again. */
  missing(id: string): void {
    this.loaded.delete(id);
    this.moves++;
  }

  gpuSettings(index: number): GpuSettings {
    const saved = this.savedGpu(index);
    return { ...saved, servers: saved.servers.filter((s) => this.offered(index, s)) };
  }

  /** Whether the GPU can run a server here at all: installed, on the GPUs, and with kernels for this one. */
  private offered(index: number, server: Server): boolean {
    return this.servers.includes(server) && !this.tooOld(index, server);
  }

  /** The GPU's settings as saved, or its defaults: they can name servers it can't run now. */
  private savedGpu(index: number): GpuSettings {
    const gpu = this.gpus.find((g) => g.index === index);
    // An integrated GPU beside a discrete one is left out unless it's chosen:
    // it shares system memory, and the server may not support it. On ROCm it
    // runs llama.cpp only by default: vLLM and images would see its carve-out
    // alone.
    const beside = gpu?.integrated === true && this.gpus.some((g) => !g.integrated);
    const servers = gpu?.integrated && this.gpuBackend === "rocm" ? (["llamacpp"] as Server[]) : defaultGpu().servers;
    return this.o.state.get().gpuSettings[index] ?? { ...defaultGpu(), servers, excluded: beside };
  }

  /** The compute capability a server needs, when this GPU's is older: its image has no kernels for it. */
  private tooOld(index: number, server: Server): number | null {
    const min = (this.o.minCompute ?? MIN_COMPUTE)[server];
    if (min === undefined) return null;
    const cc = this.capability(index);
    return cc !== undefined && cc < min ? min : null;
  }

  calibration(model: TextModel) {
    if (model.engine === "maya" && model.mayaParts?.dspark) return this.o.backends.maya?.calibration?.(model.id);
  }

  settings(model: TextModel): ModelSettings {
    return settingsFor(model, this.o.state.get().models[model.id] ?? { placement: { mode: "auto" } }, this.gpusOf(model));
  }

  /** The machine's memory, and the most of it the allowance may give models. */
  get memory(): { total: number; most: number } {
    const total = this.o.memoryBytes ?? totalmem();
    return { total, most: ramMost(total) };
  }

  /** Bytes of system RAM llama.cpp models may keep there when they don't fit the GPUs; 0 is off. */
  get ramAllowance(): number {
    return Math.min(this.o.state.get().systemRam ?? 0, this.memory.most);
  }

  /** What loaded models keep in system RAM, all together. */
  private ramUsed(except?: Set<Loaded>): number {
    return [...this.loaded.values()].filter((l) => !except?.has(l)).reduce((n, l) => n + (l.option.ram ?? 0), 0);
  }

  /** Sets the allowance; models over the new one are unloaded once idle, and loaded again within it. */
  async setRamAllowance(bytes: number): Promise<void> {
    if (!Number.isFinite(bytes) || bytes < 0 || bytes > this.memory.most) throw invalid(`systemRam is bytes, from 0 to ${this.memory.most}.`);
    const over = bytes < this.ramUsed() ? [...this.loaded.values()].filter((l) => l.option.ram) : [];
    if (over.some((l) => l.active > 0 || !l.ready)) throw new HostError(409, "in_use", "A model in system RAM is in use.");
    const before = this.o.state.get().systemRam;
    const save = (n: number) => this.o.state.update((st) => {
      st.systemRam = n;
    });
    await this.changeRules(over, () => save(Math.round(bytes)), () => save(before));
  }

  /**
   * The settings it is served with: those it loaded with while it is loaded,
   * else its saved ones with the context in effect. A chat model with none
   * saved gets the largest that fits once Lyrica's unpinned models are
   * unloaded, loaded embedding models staying, counting the system RAM
   * allowance only when it can't fit the GPUs at all (autoContext), kept while it stays loaded.
   */
  served(model: TextModel): ModelSettings {
    // Settings saved while it is loaded take effect only on the next load.
    const l = this.loaded.get(model.id);
    if (l) return l.settings;
    let s = this.settings(model);
    // Maya's nemochonk_default_drafting turns drafting off on a single CUDA card under 60 GiB.
    // Resolve it before sizing the per-slot caches, and pass that same decision to the supervisor.
    if (model.engine === "maya" && model.architecture === "nemochonk" && s.mtp === undefined) {
      const [placement] = options(model, s, this.gpusOf(model), (i) => this.gpuSettings(i));
      const card = placement?.gpus.length === 1 ? this.gpus.find((g) => g.index === placement.gpus[0]) : undefined;
      if (card && card.total > 0 && card.total < 60 * GIB) s = { ...s, mtp: false };
    }
    if (s.vision !== false && this.visionByDefault(model)) s = { ...s, vision: true, visionDevice: "gpu" };
    if (s.contextLength !== undefined || model.kind !== "chat" || this.onCpu(model)) return s;
    const contextLength = autoContext(model, s, this.othersView(model), (i) => this.gpuSettings(i), this.ramFor(model), this.overheads.get(model.id));
    // Maya allocates a full cache per slot. Use the parallelism we sized for even above the 500K threshold.
    if (model.engine === "maya") return { ...s, contextLength, parallel: concurrentOf(model, s)! };
    return { ...s, contextLength };
  }

  /** Whether Strata's Vision is on unless turned off: where its GPU has room to read the pictures. */
  visionByDefault(model: TextModel): boolean {
    // What the model itself holds while it is loaded isn't in its way.
    const own = this.loaded.get(model.id)?.vram ?? {};
    const gpus = this.othersView(model).map((g) => ({ ...g, used: Math.max(0, g.used - (own[g.index] ?? 0)) }));
    return readsOnGpu(model, this.settings(model), gpus, (i) => this.gpuSettings(i));
  }

  /** The model with the projector and LoRAs it is served with: those it loaded with, while it is loaded. */
  asServed(model: TextModel): TextModel {
    return this.loaded.get(model.id)?.model ?? model;
  }

  /** The context Lyrica may fill: the one it is served with. */
  contextFor(model: TextModel): number {
    return contextOf(model, this.served(model));
  }

  /** The system RAM allowance left for a model once Lyrica's unpinned models are unloaded: what pinned and embedding models keep there stays taken. */
  private ramFor(model: TextModel): number {
    // Maya manages its own RAM. Leave 8 GiB for the OS, as in ramMost.
    if (model.engine === "maya") return Math.max(0, freemem() - 8 * 1024 ** 3);
    const stays = [...this.loaded.values()].filter((x) => x.model.id !== model.id && (this.pinned(x.model.id) || recalls(x.model)));
    return Math.max(0, this.ramAllowance - stays.reduce((n, x) => n + (x.option.ram ?? 0), 0));
  }

  /**
   * The GPUs with what they hold besides Lyrica's models that could be unloaded: other programs, pinned models, and
   * loaded embedding models and rerankers. Lyrica embeds and reranks on every turn, so a chat model sized to fill the GPUs would swap with its
   * small embedding model on each call (GLM-5.3-Flash on two 96 GB cards did).
   */
  private othersView(model: TextModel): Gpu[] {
    const stays = (x: Loaded) => this.pinned(x.model.id) || recalls(x.model);
    return this.gpusOf(model).map((g) => ({
      ...g, used: Math.max(0, g.used - [...this.loaded.values()].filter((x) => x.model.id !== model.id && !stays(x)).reduce((n, x) => n + (x.vram[g.index] ?? 0), 0)),
    }));
  }

  /** Kept loaded: pinned by the operator, or served by API access (its own pin, apart from the operator's). */
  private pinned(id: string): boolean {
    const s = this.o.state.get();
    return s.pins.includes(id) || s.apiAccess?.model === id;
  }

  private backend(model: TextModel): Backend {
    if (model.server === "comfyui") {
      if (!this.o.backends.comfyui) throw new HostError(503, "model_unavailable", "This host has no image server.");
      return this.o.backends.comfyui;
    }
    if (model.server === "speech") {
      if (!this.o.backends.speech) throw new HostError(503, "model_unavailable", "This host has no speech server.");
      return this.o.backends.speech;
    }
    if (model.server === "koharu") {
      if (!this.o.backends.koharu) throw new HostError(503, "model_unavailable", "This host has no Headless Koharu server.");
      return this.o.backends.koharu;
    }
    if (model.server === "whispercpp") {
      if (!this.o.backends.whispercpp) throw new HostError(503, "model_unavailable", "This host has no whisper.cpp server.");
      return this.o.backends.whispercpp;
    }
    if (model.engine) {
      const backend = this.o.backends[model.engine];
      if (!backend) throw new HostError(503, "model_unavailable", notInstalled(ENGINE_NAMES[model.engine]));
      return backend;
    }
    return model.server === "vllm" ? this.o.backends.vllm : this.o.backends.llamacpp;
  }

  /** The GPUs as read now; when the reading fails (nvidia-smi busy or gone), the last one stands and the log says so once per outage. */
  private async readGpus(): Promise<Gpu[]> {
    const moves = this.moves;
    this.gpus = await this.o.monitor.read().then(
      (gpus) => ((this.gpusStale = false), gpus),
      (e: unknown) => {
        if (!this.gpusStale) this.o.log("gpus not read", { error: e instanceof Error ? (e.message.split("\n")[0] ?? e.name) : "error" });
        this.gpusStale = true;
        return this.gpus;
      },
    );
    this.readMoves = moves;
    return this.gpus;
  }
  private gpusStale = false;
  /** How often a load or unload has changed what the GPUs hold, and that count when the last reading began. */
  private moves = 0;
  private readMoves = -1;

  /**
   * Why a job's model can never run here, even with its GPUs empty: no GPU
   * allows it, or every way it may run needs more than the GPU has, by its
   * measured memory once it has run; null if some way could.
   */
  neverFits(job: { model: TextModel; gpu?: number }): string | null {
    const model = job.model;
    const missing = this.missingEngine(model);
    if (missing) return notInstalled(missing);
    const opts = this.optionsFor(job);
    if (!opts.length) {
      const server = serverOf(model);
      if (job.gpu !== undefined) return `GPU ${job.gpu} doesn't allow images.`;
      if (model.engine === "strata") return "Strata needs a V100-class GPU (compute capability 7.0) that allows llama.cpp.";
      const floor = MODEL_COMPUTE[model.server ?? ""];
      if (floor !== undefined && this.gpus.every((g) => this.below(g.index, floor))) return `${model.server === "koharu" ? "Headless Koharu" : SERVER_NAMES[server]} needs a GPU of compute capability ${floor.toFixed(1)} or newer, and none here is.`;
      const min = this.gpus.map((g) => this.tooOld(g.index, server)).find((n) => n !== null);
      return min ? `${SERVER_NAMES[server]} needs a GPU of compute capability ${min.toFixed(1)} or newer, and no other GPU here allows it.` : `No GPU allows ${SERVER_NAMES[server]} for this model.`;
    }
    const s = this.served(model);
    const empty = this.gpusOf(model).map((g) => ({ ...g, used: 0 }));
    const reasons = opts.map((o) => neverFits(model, s, { ...o, need: this.needOf(model, o, s) }, empty, (i) => this.gpuSettings(i), this.ramAllowance));
    if (reasons.some((r) => r === null)) return null;
    // Why the way with the most GPUs can't: the one with the best chance, so its reason says the most.
    const widest = opts.reduce((best, o, i) => (o.gpus.length > opts[best]!.gpus.length ? i : best), 0);
    return reasons[widest]!;
  }

  /** The ways this job's model may run. */
  private optionsFor(job: { model: TextModel; gpu?: number }): Option[] {
    if (this.onCpu(job.model)) return [CPU_OPTION];
    const floor = MODEL_COMPUTE[job.model.server ?? ""];
    if (floor !== undefined) return this.serverOptions(job).filter((o) => o.gpus.every((i) => !this.below(i, floor)));
    return this.serverOptions(job);
  }

  /** GPU `index`'s compute capability: as nvidia-smi reports it, or a CMP's. */
  private capability(index: number): number | undefined {
    return this.o.computeCap?.(index) ?? (isCmp(this.gpus.find((g) => g.index === index)?.pciId) ? CMP_COMPUTE : undefined);
  }

  /** Whether GPU `index`'s compute capability is known, or a CMP's, and older than `min`. */
  private below(index: number, min: number): boolean {
    const cc = this.capability(index);
    return cc !== undefined && cc < min;
  }

  private serverOptions(job: { model: TextModel; gpu?: number }): Option[] {
    const s = this.served(job.model);
    const gpus = this.gpusOf(job.model);
    // A spill is sized for the GPUs once the models that can be unloaded are.
    if (job.gpu === undefined) return options(job.model, s, this.othersView(job.model), (i) => this.gpuSettings(i), this.ramAllowance, this.overheads.get(job.model.id));
    // ComfyUI: its one GPU, which must allow images.
    const g = gpus.find((x) => x.index === job.gpu);
    const gs = this.gpuSettings(job.gpu);
    if (!g || gs.excluded || !gs.servers.includes(serverOf(job.model))) return [];
    return [{ gpus: [g.index], split: null, parallel: null, share: null, need: { [g.index]: sizes(job.model, s).weights + GIB / 2 } }];
  }

  /** What the server measured each GPU needs besides a model's weights (its cache and compute buffers, plus the driver's allowance), for the planner. */
  private readonly overheads = new Map<string, Overhead>();

  /**
   * The option as the model's server measures it, before loading: with the
   * server's own bytes per GPU plus the flat allowance for the driver's
   * context, saved under the placement's VRAM key so later plans start from
   * them. When the measurement finds a GPU short, null: the measured cache
   * and compute buffers become the model's overhead in the planner, and the
   * caller plans again from the top, so it can unload idle models or move
   * more of the model to system RAM, and measures that. On the `final`
   * round a short GPU refuses the load with the measured need instead.
   * A server that doesn't measure leaves the estimate; one that can't refuses the load.
   * Null too when the settings changed meanwhile: what was measured may no longer be what loads.
   */
  private async measured(model: TextModel, o: Option, s = this.served(model), final = false, signal?: AbortSignal): Promise<Option | null> {
    const backend = this.backend(model);
    if (!backend.measure || this.onCpu(model) || !o.gpus.length) return o;
    const rules = this.rules;
    let m: Record<number, Measured> | null;
    try {
      m = await backend.measure(model, o, s, signal);
      if (signal?.aborted) throw loadCancelled();
    } catch (e) {
      backend.forget?.(model);
      throw e;
    }
    if (this.rules !== rules) return null;
    if (!m) return o;
    const view = this.planningView(serverOf(model));
    const free = (g: number) => {
      const gpu = view.find((x) => x.index === g)!;
      return gpu.total - gpu.used - this.gpuSettings(g).keepFree;
    };
    // The measurement covers llama.cpp's own buffers; the driver's context and workspace on each GPU stay in the flat allowance.
    const need = Object.fromEntries(o.gpus.map((g) => [g, m[g]!.bytes + OVERHEAD]));
    const short = o.gpus.find((g) => need[g]! > free(g));
    if (short === undefined) {
      const key = this.vramKey(model, o, s);
      // Keep the larger saved value: a measurement after the first request includes buffers grown on first use.
      const saved = this.o.state.get().vram[key];
      const larger = Object.fromEntries(o.gpus.map((g) => [g, Math.max(need[g]!, saved?.[g] ?? 0)]));
      this.saveVram(key, larger);
      return { ...o, need: larger };
    }
    if (final) {
      backend.forget?.(model);
      const gb = (n: number) => (n / GIB).toFixed(1);
      throw new HostError(507, "too_big", `This model needs about ${gb(need[short]!)} GB on GPU ${short} by llama.cpp's measurement, of it ${gb(m[short]!.extra)} GB for its cache and buffers; the GPU has ${gb(free(short))} GB free.`);
    }
    // What the measurement needs beyond the estimate's weights and cache on each GPU: the planner adds its own KV
    // estimate for whatever context it tries, so the measured cache counted here again would count it twice. Cache
    // the estimate leaves out grows with the context, so it's kept per token: kept whole, a measurement at a long
    // context would leave a short one no room, and the planner would find no context that fits.
    const context = servedContext(model, s);
    const kv = sizes(model, s).kv;
    const prev = this.overheads.get(model.id) ?? {};
    const next = (g: number) => {
      const beyond = need[g]! - (o.need[g]! - overheadOn(prev, g, context));
      // This GPU's cache past its share of the estimate's, shared as llama.cpp shares its cache out.
      const { cache = 0, cacheAll = 0 } = m[g]!;
      const perToken = cacheAll > kv ? (cache * (1 - kv / cacheAll)) / context : 0;
      return { fixed: Math.max(prev[g]?.fixed ?? 0, OVERHEAD, beyond - perToken * context), perToken: Math.max(prev[g]?.perToken ?? 0, perToken) };
    };
    this.overheads.set(model.id, { ...prev, ...Object.fromEntries(o.gpus.map((g) => [g, next(g)])) });
    return null;
  }

  /**
   * What a model takes on each GPU of an option: measured with that placement
   * (and automatic context), else expected. A measurement over a GPU's room
   * is set aside for the estimate: the model loaded within that room, so the
   * load took the whole card or caught another program's memory, and it
   * mustn't make the model "never fit" there afterwards.
   */
  private needOf(model: TextModel, o: Option, s = this.served(model)): Record<number, number> {
    const measured = this.o.state.get().vram[this.vramKey(model, o, s)];
    const room = (g: number) => {
      const gpu = this.gpus.find((x) => x.index === g);
      return gpu ? gpu.total - this.gpuSettings(g).keepFree : Infinity;
    };
    if (!measured || !Object.entries(measured).every(([g, n]) => n <= room(Number(g)))) return o.need;
    // A recipe never counts less than its weights: less is ComfyUI's start, saved at load by hosts before measuring() saw a job.
    // Strata runs alone on its GPU, so it asks for the room there even where it was measured to take less.
    if (model.server === "comfyui" || model.engine === "strata") return Object.fromEntries(o.gpus.map((g) => [g, Math.max(measured[g] ?? 0, o.need[g] ?? 0)]));
    return measured;
  }

  /**
   * Where a load's measurement is kept: by placement, and by context when it
   * was automatic, since that moves with the GPUs and isn't a saved setting
   * (saving settings forgets a model's measurements). Strata's are kept apart from llama.cpp's for the same file.
   */
  private vramKey(model: TextModel, o: Option, s: ModelSettings): string {
    return `${model.id}@${placementKey(o)}${this.settings(model).contextLength === undefined && s.contextLength !== undefined ? `~${s.contextLength}` : ""}${model.engine === "strata" ? "/strata" : ""}`;
  }

  /** Saves what a loaded model was measured to take, unless its settings have changed since it loaded: the next load is another size. */
  private saveLoaded(l: Loaded, measured: Record<number, number>): void {
    if (isDeepStrictEqual(this.settings(l.model), l.saved)) this.saveVram(this.vramKey(l.model, l.option, l.settings), measured);
  }

  /** Saves a measurement. A disk too full for it costs only that: the model runs, and is measured again next time. */
  private saveVram(key: string, measured: Record<number, number>): void {
    try {
      this.o.state.update((s) => {
        s.vram[key] = measured;
      });
    } catch (e) {
      this.o.log("measurement not saved", { error: (e as NodeJS.ErrnoException).code ?? "error" });
    }
  }

  /** Measurements under way, each with whether another model has run, loaded or unloaded on its GPUs since. */
  private readonly measurements = new Set<{ l: Loaded; mixed: boolean }>();

  /** A model starts a request, a load or an unload: what its GPUs hold from here on isn't one model's doing. */
  private changes(l: Loaded): void {
    this.memoryEpoch++;
    for (const m of this.measurements) if (m.l !== l && shareGpu(m.l, l)) m.mixed = true;
  }

  /** Starts measuring a model by its GPUs' use before and after: the answer, asked once, is whether the difference is its own. */
  private measureAlone(l: Loaded): () => boolean {
    const m = { l, mixed: [...this.loaded.values()].some((x) => x !== l && shareGpu(x, l) && (x.active > 0 || !x.ready)) };
    this.measurements.add(m);
    return () => (this.measurements.delete(m), !m.mixed);
  }

  /**
   * Runs `fn` with the model loaded and counted as in use, after waiting its
   * turn in the queue.
   */
  async run<T>(model: TextModel, priority: Priority, fn: (url: string) => Promise<T>, gpu?: number, signal?: AbortSignal, opts: RunOptions = {}): Promise<T> {
    return this.runRequest(model, priority, fn, gpu, signal, true, opts);
  }

  private async runRequest<T>(model: TextModel, priority: Priority, fn: (url: string) => Promise<T>, gpu?: number, signal?: AbortSignal, measure = true, opts: RunOptions = {}): Promise<T> {
    if (this.runState === "paused" || this.runState === "pausing") throw paused();
    if (this.runState === "restarting") throw restarting();
    if (model.remoteCode) throw new HostError(403, "refused", "This model needs trust_remote_code, which the host never allows.");
    const loaded = await new Promise<Loaded>((resolve, reject) => {
      if (signal?.aborted) return reject(cancelled());
      const job: Job = {
        model, priority, gpu, seq: this.seq++, resolve, reject, waitingOn: [], ...(measure ? {} : { asked: true as const }), ...(opts.phase ? { phase: opts.phase } : {}),
        timer: setTimeout(() => {
          this.queue = this.queue.filter((j) => j !== job);
          reject(new HostError(503, "busy", `The GPU is busy with ${this.busyWith(job.waitingOn)}.`));
          this.kick();
        }, model.engine === "maya" && model.mayaParts?.dspark && (this.settings(model).dspark ?? "auto") === "auto" && opts.waitLimit
          ? 60 * 60_000 : opts.waitLimit ?? this.limits[priority]),
      };
      // A request whose client has gone leaves the queue and loads nothing.
      signal?.addEventListener("abort", () => {
        if (!this.queue.includes(job)) return;
        this.finish(job, cancelled());
        // What gave way to it can start.
        this.kick();
      });
      this.queue.push(job);
      this.queue.sort((a, b) => RANK[a.priority] - RANK[b.priority] || a.seq - b.seq);
      this.kick();
    });
    const epoch = this.memoryEpoch;
    const exclusive = () => this.changing === 0 && this.memoryEpoch === epoch &&
      [...this.loaded.values()].every((l) => l === loaded || l.active === 0);
    const before = measure && !loaded.warmed && loaded.loadVram && model.server !== "vllm" && loaded.option.gpus.length && exclusive()
      ? await this.o.monitor.read().catch(() => null) : null;
    // Measured after a job that failed too: a model server (ComfyUI) can hold what it loaded for a
    // job that broke, and memory not counted as this model's would look like other programs'.
    const warm = async () => {
      if (before && exclusive()) {
        const after = await this.o.monitor.read().catch(() => null);
        if (after && exclusive() && this.loaded.get(model.id) === loaded &&
          loaded.option.gpus.every((g) => before.some((x) => x.index === g) && after.some((x) => x.index === g))) {
          const measured = { ...loaded.vram };
          for (const g of loaded.option.gpus) {
            const start = before.find((x) => x.index === g);
            const end = after.find((x) => x.index === g);
            if (!start || !end) continue;
            measured[g] = Math.max(measured[g] ?? 0, (loaded.loadVram![g] ?? 0) + end.used - start.used);
          }
          loaded.vram = measured;
          loaded.warmed = true;
          this.saveLoaded(loaded, measured);
        }
      }
    };
    try {
      let result: T;
      try {
        result = await fn(this.backend(model).url(model));
      } catch (e) {
        await warm();
        throw e;
      }
      await warm();
      return result;
    } finally {
      loaded.active--;
      loaded.lastUsed = this.now();
      this.kick();
    }
  }

  private busyWith(gpus: number[]): string {
    const on = [...this.loaded.values()].filter((l) => (l.active > 0 || !l.ready) && l.option.gpus.some((g) => !gpus.length || gpus.includes(g)));
    const kinds = on.map((l) => l.model.kind);
    if (kinds.includes("chat")) return "a chat model";
    if (kinds.includes("embedding")) return "an embedding model";
    if (kinds.includes("rerank")) return "a reranker";
    if (kinds.includes("image")) return "image generation";
    if (kinds.includes("transcribe") || kinds.includes("speak")) return "speech";
    if (kinds.includes("translate")) return "koharu";
    return "other work";
  }

  private activeCount(): number {
    let n = 0;
    for (const l of this.loaded.values()) n += l.active;
    return n;
  }

  private kick(): void {
    void this.pump();
  }

  /** Marks the GPUs that a load with its evictions, or a reload, is about to change, and starts what waits for a loaded model on any other. */
  private workOn(gpus: number[]): void {
    this.working = new Set(gpus);
    this.startElsewhere();
  }

  /**
   * Starts the requests for loaded models on GPUs that the load under way
   * doesn't touch: a load can take many minutes. Those on its GPUs wait for
   * it, as it may be unloading their model, and what it takes is measured there.
   */
  private startElsewhere(): void {
    const working = this.working;
    if (!working) return;
    for (const job of [...this.queue]) {
      const l = this.loaded.get(job.model.id);
      if (l?.ready && !l.option.gpus.some((g) => working.has(g)) && !this.givesWay(job, l)) this.begin(job, l);
    }
  }

  /**
   * Whether a request for a loaded model lets one ahead of it go first: that one waits for a busy model on the same GPU
   * to be done, and a model that always has a next request never is. Recall's small models and the operator's own Load
   * take no turn from it.
   */
  private givesWay(job: Job, l: Loaded): boolean {
    if (job.asked || recalls(l.model)) return false;
    return this.queue.slice(0, this.queue.indexOf(job)).some((j) => j.room?.some((g) => l.option.gpus.includes(g)));
  }

  /** Starts what can start, in priority order. One pump at a time; it runs again if asked meanwhile. */
  private async pump(): Promise<void> {
    if (this.pumping) {
      this.again = true;
      this.startElsewhere();
      return;
    }
    if (this.clearing) {
      for (const job of this.queue) this.tell(job, { state: "loading" });
      return;
    }
    this.pumping = true;
    try {
      do {
        this.again = false;
        // Requests for loaded models start without a reading (nvidia-smi takes tens of milliseconds), up to the first
        // that needs a load: those behind it wait for it below, as it may unload their model.
        for (let job = this.queue[0]; job; job = this.queue[0]) {
          const l = this.loaded.get(job.model.id);
          if (!l?.ready) break;
          this.begin(job, l);
        }
        if (!this.queue.length && this.readMoves === this.moves) continue;
        await this.readGpus();
        // GPUs a higher-priority request is waiting for, which lower ones may not take.
        const held = new Set<number>();
        for (const job of this.queue) delete job.room;
        for (const job of [...this.queue]) {
          if (!this.queue.includes(job)) continue;
          const l = this.loaded.get(job.model.id);
          if (l?.ready) {
            if (!this.givesWay(job, l)) this.begin(job, l);
            else {
              job.waitingOn = l.option.gpus;
              this.tell(job, { state: "waiting", busyWith: this.busyWith(l.option.gpus) });
            }
            continue;
          }
          if (l) {
            job.waitingOn = l.option.gpus;
            l.option.gpus.forEach((g) => held.add(g));
            this.tell(job, { state: "loading" });
            continue;
          }
          // Nothing loads unless the host is running.
          if (this.runState !== "running") {
            this.finish(job, this.runState === "restarting" ? restarting() : paused());
            continue;
          }
          // Its GPUs are still getting an unloaded model's memory back: planned now, it would be sized to what is
          // left, unload another model too, or wait for a busy one.
          const releasing = this.stillReleasing();
          const coming = releasing.length ? [...new Set(this.optionsFor(job).flatMap((o) => o.gpus))].filter((g) => releasing.includes(g)) : [];
          const rules = this.rules;
          // Let an idle card take the job if that costs no eviction, spill or context.
          const plan = this.plan(job, coming.length ? new Set([...held, ...coming]) : held);
          if (coming.length && (!("option" in plan) || plan.evict.length || plan.option.ram || this.waitForContext(job.model, coming))) {
            if (job.rounds) this.backend(job.model).forget?.(job.model);
            job.waitingOn = coming;
            this.tell(job, { state: "loading" });
            this.pumpSoon();
            continue;
          }
          // A placement measured but not loaded leaves the preset.
          if (job.rounds && !("option" in plan)) this.backend(job.model).forget?.(job.model);
          if (plan instanceof HostError) {
            // Too big while an unloaded model's memory is still coming back: wait for it before saying so.
            const releasing = plan.code === "too_big" ? this.stillReleasing(true) : [];
            if (releasing.length) {
              job.waitingOn = releasing;
              this.tell(job, { state: "loading" });
              this.pumpSoon();
              continue;
            }
            this.o.log("load failed", { model: job.model.id, code: plan.code, message: plan.message });
            this.finish(job, plan);
            continue;
          }
          if ("wait" in plan) {
            job.waitingOn = plan.wait;
            job.room = plan.wait;
            plan.wait.forEach((g) => held.add(g));
            this.tell(job, { state: "waiting", busyWith: this.busyWith(plan.wait) });
            // Memory that comes back late may make room before the busy model is done.
            if (this.stillReleasing(true).length) this.pumpSoon();
            continue;
          }
          this.tell(job, { state: "loading" });
          const stop = this.starting(job.model.id);
          this.workOn([plan.option, ...plan.evict.map((l) => l.option)].flatMap((o) => o.gpus));
          try {
            // An image recipe evicted for another server's model stops ComfyUI first: else the plan after this one
            // reads its CUDA context and cache as another program's.
            await this.unloadEach(plan.evict, job.model);
            if (plan.evict.length) {
              // Load only once what was unloaded has let go of its memory: plan again from the top.
              this.again = true;
              break;
            }
            if (stop.signal.aborted) throw loadCancelled();
            // A copy: a projector or LoRAs picked while it is loaded apply at its next load.
            const model = { ...job.model };
            // One size, measured and loaded: a GPU reading in between could move an automatic context.
            const settings = this.served(model);
            const option = await this.measured(model, plan.option, settings, (job.rounds ?? 0) >= 2, stop.signal);
            if (stop.signal.aborted) throw loadCancelled();
            if (!option || this.rules !== rules) {
              // The server found a GPU short, or a setting changed: plan again from the top.
              job.rounds = (job.rounds ?? 0) + 1;
              this.again = true;
              break;
            }
            await this.load(model, option, settings, undefined, stop.signal);
          } catch (e) {
            const err = stop.signal.aborted ? loadCancelled() : e instanceof HostError ? e : new HostError(503, "model_unavailable", "The model server couldn't load this model.");
            if (stop.signal.aborted) {
              // Every request waiting for this model ends with it, rather than starting the load again.
              this.o.log("load cancelled", { model: job.model.id });
              for (const j of this.queue.filter((x) => x.model.id === job.model.id)) this.finish(j, err);
            } else {
              // The requester may have given up by now: the log keeps the reason (a message about memory or a server, never a prompt).
              this.o.log("load failed", { model: job.model.id, code: err.code, message: err.message });
              this.finish(job, err);
            }
          } finally {
            this.working = null;
            stop.done();
          }
          this.again = true; // memory changed: look at the queue again from the top
          break;
        }
      } while (this.again);
    } finally {
      this.pumping = false;
    }
  }

  /** Would the automatic window grow if we waited for these cards to finish unloading? */
  private waitForContext(model: TextModel, coming: number[]): boolean {
    const s = this.settings(model);
    if (model.kind !== "chat" || s.contextLength !== undefined) return false;
    const now = this.contextFor(model);
    if (now === maxContextOf(model, s)) return false;
    const after = this.othersView(model).map((g) => coming.includes(g.index) ? { ...g, used: 0 } : g);
    return now < autoContext(model, s, after, (i) => this.gpuSettings(i), this.ramFor(model), this.overheads.get(model.id));
  }

  /**
   * Where the job's model can load now, unloading idle models least recently
   * used first; or which GPUs it must wait for; or why it can never fit.
   */
  private plan(job: Pick<Job, "model" | "gpu" | "asked">, held: Set<number>): Plan {
    const model = job.model;
    // A chat model whose file gives no context length would be served at a guess: it waits for one set by hand.
    if (model.kind === "chat" && this.settings(model).contextLength === undefined && maxContextOf(model, this.settings(model)) === null)
      return new HostError(409, "context_unknown", "Model not loaded: its files give no context length. Set Context length.");
    const missing = this.missingEngine(model);
    if (missing) return new HostError(503, "model_unavailable", notInstalled(missing));
    const never = this.neverFits(job);
    if (never) return new HostError(507, "too_big", never);
    const opts = this.optionsFor(job);
    const s = this.served(model);
    // whisper.cpp holds one model at a time: loading this one replaces any other.
    const rivals = model.server === "whispercpp" ? [...this.loaded.values()].filter((l) => l.model.server === "whispercpp" && l.model.id !== model.id) : [];
    if (rivals.some((l) => !l.ready || l.active > 0)) return { wait: [...new Set(rivals.flatMap((l) => l.option.gpus))] };
    const loadedOn = (g: number) => [...this.loaded.values()].filter((l) => l.option.gpus.includes(g));
    const view = this.planningView(serverOf(model));
    const free = (g: number) => {
      const gpu = view.find((x) => x.index === g)!;
      return gpu.total - gpu.used - this.gpuSettings(g).keepFree;
    };
    // A GPU that Strata has a model on has no room for another until that model is unloaded.
    const strataOn = (g: number) => loadedOn(g).filter((l) => l.model.engine === "strata");
    // Models in system RAM share the allowance, as models on a GPU share its memory.
    const deficitOf = (o: Option) => {
      const need = this.needOf(model, o, s);
      return (evicted: Set<Loaded>) => o.gpus.some((g) => strataOn(g).some((l) => !evicted.has(l)) || need[g]! > free(g) + [...evicted].reduce((n, l) => n + (l.vram[g] ?? 0), 0)) ||
        (!!o.ram && o.ram > this.ramAllowance - this.ramUsed(evicted));
    };
    const inRam = (o: Option) => (o.ram ? [...this.loaded.values()].filter((l) => l.option.ram) : []);
    // A way that can't work even on empty GPUs is out, whatever unloading
    // could free (on an integrated GPU, a model may sit in shared memory that
    // this server can't use).
    const empty = view.map((g) => ({ ...g, used: 0 }));
    const measured = (o: Option) => ({ ...o, need: this.needOf(model, o, s) });
    const possible = opts.filter((o) => !neverFits(model, s, measured(o), empty, (i) => this.gpuSettings(i), this.ramAllowance));
    const usable = possible.filter((o) => !o.gpus.some((g) => held.has(g)));
    // Ways that keep less in system RAM come first (options() orders them so):
    // unloading an idle model costs a reload, spilling costs every request.
    // Within one amount, a way that needs no unloading beats one that does.
    const tiers = [...new Set(usable.map((o) => o.ram ?? 0))];
    // A request for a reranker never takes a chat model's place: recall asks it on every turn, so the two would swap
    // on each one (8 s a turn on one 24 GB card), and recall works without it. The operator's own Load or Pin does.
    const polite = model.kind === "rerank" && !job.asked;
    const gives = (l: Loaded) => !this.pinned(l.model.id) && !(polite && l.model.kind === "chat");
    let waitFor: number[] | null = null;
    for (const tier of tiers) {
      const ways = usable.filter((o) => (o.ram ?? 0) === tier);
      const roomy = ways.find((o) => !deficitOf(o)(new Set(rivals)));
      if (roomy) return { option: roomy, evict: rivals };
      for (const o of ways) {
        const deficit = deficitOf(o);
        const idle = [...new Set([...o.gpus.flatMap(loadedOn), ...inRam(o)])].filter((l) => l.ready && l.active === 0 && gives(l)).sort((a, b) => Number(recalls(a.model)) - Number(recalls(b.model)) || a.lastUsed - b.lastUsed);
        const must = [...rivals, ...idle.filter((l) => l.model.engine === "strata")];
        const evict = new Set<Loaded>(must);
        for (const l of idle) {
          if (!deficit(evict)) break;
          evict.add(l);
        }
        if (!deficit(evict)) {
          // One added early may not be needed beside a larger one added after it.
          for (const l of [...evict].reverse()) {
            if (!must.includes(l) && !deficit(new Set([...evict].filter((x) => x !== l)))) evict.delete(l);
          }
          return { option: o, evict: [...evict] };
        }
        // Would it fit once the busy models are done?
        const all = new Set([...rivals, ...new Set([...o.gpus.flatMap(loadedOn), ...inRam(o)])].filter((l) => rivals.includes(l) || gives(l)));
        if (!deficit(all) && !waitFor) waitFor = o.gpus;
      }
    }
    if (waitFor) return { wait: waitFor };
    if (polite && usable.some((o) => o.gpus.flatMap(loadedOn).some((l) => l.model.kind === "chat"))) {
      return new HostError(503, "model_unavailable", "There is no room for the reranker beside the chat model loaded here, and a request for one never takes a chat model's place. Load or pin it, so chat models are sized around it, or serve it from another host.");
    }
    // It fits on GPUs held for another request, once that one is done: wait for those.
    const later = possible.find((o) => o.gpus.some((g) => held.has(g)) && !deficitOf(o)(new Set([...rivals, ...[...o.gpus.flatMap(loadedOn), ...inRam(o)].filter(gives)])));
    if (later) return { wait: later.gpus };
    // Every way is on GPUs held for others: wait for those, so it's counted in their queues.
    if (!usable.length) return { wait: [...new Set(possible.flatMap((o) => o.gpus))] };
    // It can never fit: say why, for the way with the most GPUs, the one with the best chance.
    const o = opts.reduce((best, x) => (x.gpus.length > best.gpus.length ? x : best), opts[0]!);
    const reason = neverFits(model, s, measured(o), empty, (i) => this.gpuSettings(i), this.ramAllowance);
    if (reason) return new HostError(507, "too_big", reason);
    // ComfyUI can hold more than its recipes count: a recipe whose first job failed has only its estimate, and a job
    // it went on running after the host gave up holds its memory. Unloading every idle recipe there gives all of
    // that back (ComfyUI stops once none is loaded), so do that and plan again before saying it can't fit.
    const comfy = [...new Set(o.gpus.flatMap(loadedOn))].filter((l) => l.model.server === "comfyui" && l.ready && l.active === 0 && gives(l));
    if (comfy.length) return { option: o, evict: comfy };
    if (o.ram && o.ram > this.ramAllowance - this.ramUsed(new Set([...this.loaded.values()].filter((l) => !this.pinned(l.model.id))))) {
      const gb = (n: number) => (n / GIB).toFixed(1);
      const pinned = [...this.loaded.values()].filter((l) => this.pinned(l.model.id) && l.option.ram).reduce((n, l) => n + l.option.ram!, 0);
      return new HostError(507, "too_big", `This model needs about ${gb(o.ram)} GB of system RAM; the allowance is ${gb(this.ramAllowance)} GB, of which ${gb(pinned)} GB is pinned.`);
    }
    const alone = o.gpus.find((g) => strataOn(g).some((l) => this.pinned(l.model.id)));
    if (alone !== undefined) return new HostError(507, "too_big", `Strata runs a model alone on its GPU, and the one on GPU ${alone} is pinned. Unpin it to load this model there.`);
    const gb = (n: number) => (n / GIB).toFixed(1);
    const need = this.needOf(model, o, s);
    const g = o.gpus.find((i) => need[i]! > free(i) + loadedOn(i).filter((l) => !this.pinned(l.model.id)).reduce((n, l) => n + (l.vram[i] ?? 0), 0)) ?? o.gpus[0]!;
    const gpu = view.find((x) => x.index === g)!;
    const pinned = loadedOn(g).filter((l) => this.pinned(l.model.id)).reduce((n, l) => n + (l.vram[g] ?? 0), 0);
    const others = gpu.used - loadedOn(g).reduce((n, l) => n + (l.vram[g] ?? 0), 0);
    return new HostError(507, "too_big", `This model needs about ${gb(need[g]!)} GB on GPU ${g}; it has ${gb(gpu.total)} GB, of which ${gb(pinned)} GB is pinned and ${gb(Math.max(others, 0))} GB is used by other programs and ${gb(this.gpuSettings(g).keepFree)} GB is kept free.`);
  }

  /** Tells a queued request where it is, once per change. */
  private tell(job: Job, p: QueuePhase): void {
    const key = JSON.stringify(p);
    if (!job.phase || job.last === key) return;
    job.last = key;
    try { job.phase(p); } catch { /* the listener's own problem */ }
  }

  private begin(job: Job, l: Loaded): void {
    this.changes(l);
    l.active++;
    l.lastUsed = this.now();
    clearTimeout(job.timer);
    this.queue = this.queue.filter((j) => j !== job);
    job.resolve(l);
  }

  private finish(job: Job, error: HostError): void {
    clearTimeout(job.timer);
    this.queue = this.queue.filter((j) => j !== job);
    job.reject(error);
  }

  private async load(model: TextModel, o: Option, settings = this.served(model), saved = this.settings(model), signal?: AbortSignal): Promise<void> {
    const key = this.vramKey(model, o, settings);
    const entry: Loaded = { model, option: o, vram: { ...this.needOf(model, o, settings) }, settings, saved, ready: false, active: 0, lastUsed: this.now(), warmed: false };
    // Counted on its GPUs before anything is awaited: from here on, a change to their settings is refused.
    this.loaded.set(model.id, entry);
    const before = Object.fromEntries((await this.readGpus()).map((g) => [g.index, g.used]));
    // A llama.cpp load reads the model's files once (its projector and MTP draft with them); the disk's count says how far it has got.
    const of = model.server === "llamacpp" && model.engine !== "maya" ? model.size + (usesVision(model, settings) ? model.mmprojSize ?? 0 : 0) + (usesMtp(model, settings) ? model.mtpSize ?? 0 : 0) : 0;
    const read0 = of && this.o.disk ? this.readDisk() : null;
    if (read0 !== null) entry.loading = { read0, of };
    this.changes(entry);
    const alone = this.measureAlone(entry);
    this.changing++;
    try {
      const backend = this.backend(model);
      await backend.load(model, o, settings, read0 === null ? undefined : { read: () => Math.max(0, this.readDisk() - read0), of }, signal);
      // A server that can't stop mid-load (ComfyUI, speech) finishes it first: take it off again.
      if (signal?.aborted) {
        await backend.unload(model).catch(() => {});
        throw loadCancelled();
      }
    } catch (e) {
      alone();
      this.loaded.delete(model.id);
      if (signal?.aborted) {
        // What the stopped server had taken comes back over the next seconds, as after an unload.
        const now = Date.now();
        for (const g of o.gpus) this.releasing.set(g, { until: now + (this.o.settleMs ?? 30_000), low: before[g] ?? 0, fell: now, at: now, target: before[g] ?? 0 });
        throw loadCancelled();
      }
      throw e;
    } finally {
      this.changing--;
      this.moves++;
    }
    entry.ready = true;
    delete entry.loading;
    // Measure each load that had its GPUs to itself; retain larger observations from first-use buffers. vLLM reserves its share.
    // ComfyUI's load only starts it: its recipe's models load in the job, which `measuring` measures.
    if (model.server !== "vllm" && model.server !== "comfyui" && o.gpus.length) {
      const after = await this.readGpus();
      const own = alone();
      const measured: Record<number, number> = {};
      for (const g of o.gpus) measured[g] = (after.find((x) => x.index === g)?.used ?? 0) - (before[g] ?? 0);
      if (own && Object.values(measured).every((n) => n > 0)) {
        entry.loadVram = { ...measured };
        const saved = this.o.state.get().vram[key];
        for (const g of o.gpus) measured[g] = Math.max(measured[g]!, saved?.[g] ?? 0);
        entry.vram = measured;
        this.saveLoaded(entry, measured);
      }
    }
    // An earlier model's memory may still be coming back beside it.
    for (const g of o.gpus) {
      const r = this.releasing.get(g), took = entry.vram[g] ?? 0;
      if (r) Object.assign(r, { low: r.low + took, target: r.target === null ? null : r.target + took });
    }
    alone();
    this.o.log("loaded", { model: model.id, gpus: o.gpus.join(",") });
  }

  /**
   * Unloads a model; `release` when another server's model loads into its room next (Backend.unload). Not ready from
   * here on, so a request that arrives meanwhile waits and loads it again. Whoever calls this looks at the queue after.
   */
  private unload(l: Loaded, release = false): Promise<void> {
    l.ready = false;
    return (l.unloading = this.takeOff(l, release).catch((e: unknown) => {
      l.ready = true;
      delete l.unloading;
      throw e;
    }));
  }

  /** Unloads these idle models at once to make room for `next`; throws, when all have ended, if one couldn't be. */
  private async unloadEach(models: Loaded[], next: TextModel): Promise<void> {
    const done = await Promise.allSettled(models.map((l) => this.unload(l, l.model.server !== next.server)));
    for (const d of done) if (d.status === "rejected") throw d.reason;
  }

  /**
   * Makes a change that says what may load, then unloads the idle models it no longer allows. The change comes first,
   * so nothing loads by the old rules while they unload; `undo` takes it back when one couldn't be unloaded.
   */
  private async changeRules(leaving: Loaded[], change: () => void, undo: () => void): Promise<void> {
    change();
    this.rules++;
    try {
      // All at once, so none takes a new request while another unloads.
      const done = await Promise.allSettled(leaving.map((l) => this.unload(l)));
      for (const d of done) if (d.status === "rejected") {
        undo();
        this.rules++;
        throw d.reason;
      }
    } finally {
      this.kick();
    }
  }

  private async takeOff(l: Loaded, release: boolean): Promise<void> {
    this.changes(l);
    this.changing++;
    const before = Object.fromEntries((await this.readGpus()).map((g) => [g.index, g.used]));
    try {
      await this.backend(l.model).unload(l.model, release);
    } finally {
      this.changing--;
    }
    this.loaded.delete(l.model.id);
    this.moves++;
    // Until the server's process lets go of the memory, it looks like other programs'.
    const now = Date.now();
    const until = now + (this.o.settleMs ?? 30_000);
    for (const g of l.option.gpus) {
      const used = before[g] ?? 0, took = l.vram[g] ?? 0;
      // Another model's memory may still be coming back here too.
      const target = Math.min(this.releasing.get(g)?.target ?? used, used) - took;
      this.releasing.set(g, { until, low: used, fell: took > NOISE ? null : now, at: now, target });
    }
    this.o.log("unloaded", { model: l.model.id });
  }

  /**
   * GPUs an unloaded model may still hold memory on: a server's process can
   * take seconds to exit after it says it unloaded, and ComfyUI frees a
   * model in steps, only after moving it to system RAM. Done once a GPU's
   * use hasn't fallen for `quietMs`, or after `settleMs`. `patient` (a load
   * that would otherwise fail too_big) waits until all of it is back, or for
   * `settleMs`: a small model's memory can come back seconds before a large
   * one's, and ComfyUI's /free moved a 16 GB text encoder to a 30 GB
   * machine's RAM for longer than quietMs before handing anything back, and
   * the next recipe failed too_big. Elsewhere a GPU reading that never falls
   * shouldn't hold a load for settleMs, and a GPU that got back all the model
   * was counted to take is done at once (ComfyUI can hold more: `patient`).
   */
  private stillReleasing(patient = false): number[] {
    const now = Date.now();
    const quiet = this.o.quietMs ?? 2_000;
    const out: number[] = [];
    for (const [g, r] of this.releasing) {
      const used = this.gpus.find((x) => x.index === g)?.used ?? 0;
      if (used < r.low - NOISE) Object.assign(r, { low: used, fell: now });
      const more = r.target === null || used > r.target + NOISE;
      if (now >= r.until || (r.fell !== null && now - r.fell >= quiet && (r.target === null || !more))) this.releasing.delete(g);
      else if (patient || (more && now - (r.fell ?? r.at) < quiet)) out.push(g);
    }
    return out;
  }

  /** Waits, reading the GPUs, until none of these is still letting go of an unloaded model's memory (at most settleMs). */
  private async released(gpus: number[]): Promise<void> {
    for (;;) {
      await this.readGpus();
      if (!this.stillReleasing().some((g) => gpus.includes(g))) return;
      await new Promise((r) => setTimeout(r, 250));
    }
  }

  /** Looks at the queue again shortly, while memory is still coming back. */
  private pumpSoon(): void {
    if (this.retry) return;
    this.retry = setTimeout(() => {
      this.retry = null;
      void this.pump();
    }, 250);
    this.retry.unref?.();
  }

  /** Loads the model now (Load, Pin), waiting for the whole load rather than a chat request's turn in the queue. */
  async loadNow(model: TextModel): Promise<void> {
    await this.runRequest(model, "chat", async () => {}, undefined, undefined, false, { waitLimit: LOAD_WAIT_MS });
  }

  /**
   * Unloads the model now. One still loading (or being measured for its
   * load) has its load stopped instead: the server is told to unload it, its
   * GPUs are freed, and the requests waiting for it end with load_cancelled.
   * Answers once the load has stopped.
   */
  async unloadNow(id: string): Promise<void> {
    const loading = this.loads.get(id);
    if (loading) {
      loading.abort.abort();
      for (const j of this.queue.filter((x) => x.model.id === id)) this.finish(j, loadCancelled());
      await loading.stopped;
      // Stopped too late to stop the server: it loaded, so unload it.
      const late = this.loaded.get(id);
      if (late?.ready && late.active === 0) await this.unload(late).finally(() => this.kick());
      else this.kick();
      return;
    }
    const l = this.loaded.get(id);
    if (!l) {
      // Between planning rounds of its load, or waiting for room: the requests for it end here.
      for (const j of this.queue.filter((x) => x.model.id === id)) this.finish(j, loadCancelled());
      return;
    }
    if (l.unloading) return l.unloading;
    if (l.active > 0 || !l.ready) throw new HostError(409, "in_use", "The model is in use.");
    await this.unload(l).finally(() => this.kick());
  }

  /**
   * Erases the prompts a loaded model's server keeps, where the server can
   * (llama.cpp and vLLM): a client's forget (API.md, "Forget"). Loads nothing.
   * Answers how many slots or caches it couldn't erase.
   */
  async eraseText(id: string): Promise<number> {
    const l = this.loaded.get(id);
    return l?.ready ? ((await this.backend(l.model).eraseText?.(l.model)) ?? 0) : 0;
  }

  /** A loaded model's server address, or null: for a call that must not load it. */
  urlIfLoaded(model: TextModel): string | null {
    const l = this.loaded.get(model.id);
    return l?.ready ? this.backend(model).url(model) : null;
  }

  /** Loads under way, by model: how to stop each, and when it has. */
  private readonly loads = new Map<string, { abort: AbortController; stopped: Promise<void> }>();

  /** Marks a model's load as begun, so Unload can stop it; `done` when it has ended, either way. */
  private starting(id: string): { signal: AbortSignal; done: () => void } {
    const abort = new AbortController();
    let done!: () => void;
    const stopped = new Promise<void>((r) => (done = r));
    const entry = { abort, stopped };
    this.loads.set(id, entry);
    return {
      signal: abort.signal,
      done: () => {
        if (this.loads.get(id) === entry) this.loads.delete(id);
        done();
      },
    };
  }

  /** Applies a model's saved settings now: unloads it if idle and loads it again. */
  async reload(model: TextModel): Promise<void> {
    const previous = this.loaded.get(model.id);
    if (!previous) return;
    if (previous.active > 0 || !previous.ready) throw new HostError(409, "in_use", "The model is in use.");
    if (this.runState !== "running") throw paused();
    await this.readGpus();
    if (this.pumping || previous.active > 0 || !previous.ready || this.loaded.get(model.id) !== previous) throw new HostError(409, "in_use", "The model host is loading or serving a model.");
    this.pumping = true;
    this.changing++;
    // A copy: a projector or LoRAs picked while it is loaded apply at its next load.
    model = { ...model };
    const stop = this.starting(model.id);
    try {
      // Count the old instance as reclaimable, including when pinned.
      this.loaded.delete(model.id);
      const view = this.gpus;
      this.gpus = view.map((g) => ({ ...g, used: Math.max(0, g.used - (previous.vram[g.index] ?? 0)) }));
      let plan: Plan;
      // The automatic context too is sized with the old instance counted as gone: once it unloads, the GPUs still
      // show its memory until its process lets go, and a context sized then fits in what is left (GLM-5.3-Flash
      // came back at 25k of a possible 440k).
      let settings: ModelSettings;
      let rules = this.rules;
      try {
        plan = this.plan({ model, asked: true }, new Set());
        settings = this.served(model);
      } finally {
        this.gpus = view;
        this.loaded.set(model.id, previous);
      }
      if (plan instanceof HostError) throw plan;
      if ("wait" in plan) throw new HostError(503, "busy", "The GPU is busy with other work.");
      const work = (p: { option: Option; evict: Loaded[] }) => this.workOn([previous.option, p.option, ...p.evict.map((l) => l.option)].flatMap((o) => o.gpus));
      work(plan);
      await this.unload(previous);
      // Measure and load only once its memory is back, as a load after an eviction does: llama.cpp's measurement
      // is checked against the GPUs as read.
      await this.released(plan.option.gpus);
      try {
        // The old Maya process held system RAM as well as VRAM. Size its replacement once both are free.
        if (model.engine === "maya") settings = this.served(model);
        let next = plan;
        for (let round = 0; ; round++) {
          await this.unloadEach(next.evict, model);
          if (next.evict.length) await this.released(next.option.gpus);
          if (stop.signal.aborted) throw loadCancelled();
          const option = this.rules === rules ? await this.measured(model, next.option, settings, round >= 2, stop.signal) : null;
          if (option && this.rules === rules) {
            await this.load(model, option, settings, undefined, stop.signal);
            break;
          }
          // The server found a GPU short, or a setting changed: plan again.
          await this.readGpus();
          if (this.rules !== rules) {
            rules = this.rules;
            settings = this.served(model);
          }
          const again = this.plan({ model, asked: true }, new Set());
          if (!("option" in again)) this.backend(model).forget?.(model);
          if (again instanceof HostError) throw again;
          if ("wait" in again) throw new HostError(503, "busy", "The GPU is busy with other work.");
          next = again;
          work(next);
        }
      } catch (e) {
        // Stopped by Unload: it stays unloaded, with the new settings saved.
        if (stop.signal.aborted) {
          this.o.log("load cancelled", { model: model.id });
          throw loadCancelled();
        }
        this.saveSettings(model, previous.saved);
        // A failed restoration must not hide the replacement's load error.
        await this.load(previous.model, previous.option, previous.settings, previous.saved).catch((r) =>
          this.o.log("restore failed", { model: model.id, error: r instanceof Error ? r.name : "error", message: r instanceof Error ? r.message : "" }),
        );
        throw e;
      }
    } finally {
      stop.done();
      this.changing--;
      this.working = null;
      this.pumping = false;
      this.kick();
    }
  }

  async pin(model: TextModel, pinned: boolean): Promise<void> {
    this.o.state.update((s) => {
      s.pins = s.pins.filter((p) => p !== model.id);
      if (pinned) s.pins.push(model.id);
    });
    if (pinned && this.runState === "running") await this.loadNow(model);
  }

  private async loadPins(models: TextModel[]): Promise<void> {
    const s = this.o.state.get();
    for (const id of new Set([...s.pins, ...(s.apiAccess ? [s.apiAccess.model] : [])])) {
      const model = models.find((m) => m.id === id);
      if (!model) continue;
      await this.loadNow(model).catch((e) => this.o.log("pin not loaded", { model: id, code: e instanceof HostError ? e.code : "error" }));
    }
  }

  /** Changes a GPU's settings and unloads the models it may no longer hold. */
  async setGpu(index: number, next: GpuSettings): Promise<void> {
    if (!this.gpus.some((g) => g.index === index)) throw new HostError(404, "not_found", "No such GPU.");
    const leaving = [...this.loaded.values()].filter((l) => l.option.gpus.includes(index) && (next.excluded || !next.servers.includes(serverOf(l.model))));
    if (leaving.some((l) => l.active > 0 || !l.ready)) throw new HostError(409, "in_use", "A model on that GPU is in use.");
    // The person chose among the servers it can run now: the others keep what they had, for when one is installed.
    const others = this.savedGpu(index).servers.filter((s) => !this.offered(index, s) && !next.servers.includes(s));
    const before = this.o.state.get().gpuSettings[index];
    const save = (g: GpuSettings | undefined) => this.o.state.update((s) => {
      if (g) s.gpuSettings[index] = g;
      else delete s.gpuSettings[index];
    });
    await this.changeRules(leaving, () => save({ ...next, servers: [...next.servers, ...others] }), () => save(before));
  }

  saveSettings(model: TextModel, s: ModelSettings): void {
    this.o.state.update((st) => {
      st.models[model.id] = s;
      // Context, KV type, layers and batch change what it takes: measure again.
      for (const k of Object.keys(st.vram)) if (k.startsWith(`${model.id}@`)) delete st.vram[k];
    });
    this.overheads.delete(model.id);
    this.rules++;
  }

  get knownGpus(): Gpu[] {
    return this.gpus;
  }

  private rejectQueued(error: () => HostError): void {
    for (const job of [...this.queue]) this.finish(job, error());
  }

  /** Resolves when nothing is running, loading or unloading. */
  private async idle(): Promise<void> {
    while (this.activeCount() > 0 || this.changing > 0 || this.pumping) await new Promise((r) => setTimeout(r, 50));
  }

  /** Runs a step after the ones before it. Resolves when it ends, or at `answer`; the next step waits for its end either way. */
  private serial(step: (answer: () => void) => Promise<void>): Promise<void> {
    return new Promise((resolve, reject) => {
      const run = this.transition.then(() => step(resolve));
      this.transition = run.catch(() => {});
      run.then(resolve, reject);
    });
  }

  /** Unloads every model on every GPU, noting what couldn't be. */
  private async unloadAll(): Promise<void> {
    this.problems = [];
    await Promise.all([...this.loaded.values()].map((l) => this.unload(l).catch(() => {
      this.loaded.delete(l.model.id);
      this.problems.push(`GPU ${l.option.gpus.join(" and ")}: couldn't unload ${l.model.id}; it may still hold memory.`);
    })));
    await Promise.all(Object.entries(this.o.backends).map(([name, b]) => b?.reset().catch((e: Error) => this.problems.push(`${name}: ${e.message}`))));
  }

  /**
   * Refuses new work at once, lets the running jobs and loads finish, then
   * unloads every model. Answers right away; the state is "pausing" until
   * then. Survives a restart.
   */
  async pause(): Promise<void> {
    this.wantPaused = true;
    if (this.runState === "paused" || this.runState === "pausing") return;
    this.o.state.update((s) => {
      s.paused = true;
    });
    this.runState = "pausing";
    this.rejectQueued(paused);
    void this.serial(async () => {
      await this.idle();
      await this.unloadAll();
      this.runState = "paused";
      this.o.log("paused", { problems: this.problems.length });
    });
  }

  /** Answers once the host is running; its pins load on. */
  async resume(models: TextModel[]): Promise<void> {
    this.wantPaused = false;
    await this.serial(async (answer) => {
      if (this.runState === "running" || this.wantPaused) return;
      this.o.state.update((s) => {
        s.paused = false;
      });
      this.problems = [];
      this.runState = "running";
      this.o.log("resumed", {});
      answer();
      // Inside the same step, so a pause that follows waits for these loads, then unloads them.
      await this.loadPins(models);
    });
  }

  /** Answers once the host is running again; its pins load on. */
  async restart(models: TextModel[]): Promise<void> {
    await this.serial(async (answer) => {
      const was = this.runState === "pausing" ? "paused" : this.runState;
      this.runState = "restarting";
      this.rejectQueued(restarting);
      await this.idle();
      await this.unloadAll();
      // A pause asked for during the restart wins.
      this.runState = was === "running" && !this.o.state.get().paused ? "running" : "paused";
      answer();
      if (this.runState === "running") await this.loadPins(models);
    });
  }

  /** The reading that status calls made at the same time share. */
  private statusRead: Promise<unknown> | null = null;

  async status() {
    await (this.statusRead ??= this.readGpus().finally(() => (this.statusRead = null)));
    return this.gpus.map((g) => {
      const queue = { chat: 0, image: 0, background: 0 };
      for (const j of this.queue) if (j.waitingOn.includes(g.index)) queue[j.priority]++;
      return {
        index: g.index,
        name: g.name,
        ...(g.pciId ? { pciId: g.pciId } : {}),
        vendor: g.vendor,
        integrated: g.integrated === true,
        settings: this.gpuSettings(g.index),
        vram: { total: g.total, used: g.used, ...(g.carveOut ? { carveOut: g.carveOut } : {}) },
        models: [...this.loaded.values()]
          .filter((l) => l.option.gpus.includes(g.index))
          .map((l) => ({
            id: l.model.id,
            kind: l.model.kind,
            state: this.stateOf(l),
            ...this.loadProgress(l),
            gpus: l.option.gpus,
            pinned: this.pinned(l.model.id),
            busy: l.active > 0,
            vram: l.vram[g.index] ?? null,
            ...(l.option.ram ? { ram: l.option.ram } : {}),
            lastUsed: new Date(l.lastUsed).toISOString(),
          })),
        queue,
      };
    });
  }

  /** Estimate the cache for the same window and GPU count used to serve the model. */
  cacheBytes(model: TextModel, s: ModelSettings): number | null {
    if (model.engine === "maya") {
      const option = this.loaded.get(model.id)?.option ?? this.serverOptions({ model })[0];
      return option ? mayaKvPerToken(model, s, option.gpus.length) * contextOf(model, s) : null;
    }
    if (model.kvPerToken === null || model.kind === "image" || model.kind === "speak" || model.kind === "translate") return null;
    return sizes(model, s).kv;
  }

  /** Bytes the model would keep in system RAM where it loads first, on empty GPUs; 0 when it fits them or can't load. */
  expectedRam(model: TextModel): number {
    if (this.onCpu(model) || model.server !== "llamacpp") return 0;
    const s = this.served(model);
    const empty = this.gpusOf(model).map((g) => ({ ...g, used: 0 }));
    const o = this.optionsFor({ model }).find((x) => !neverFits(model, s, { ...x, need: this.needOf(model, x, s) }, empty, (i) => this.gpuSettings(i), this.ramAllowance));
    return o?.ram ?? 0;
  }

  /** The system RAM allowance and what models keep in it, for the status. */
  ramStatus() {
    const { total, most } = this.memory;
    return {
      total,
      most,
      allowance: this.ramAllowance,
      used: this.ramUsed(),
      models: [...this.loaded.values()].filter((l) => l.option.ram).map((l) => ({ id: l.model.id, ram: l.option.ram! })),
    };
  }

  /**
   * Measures a model whose server loads during the job (ComfyUI), from the
   * memory used before it: `fn` runs the job, and the first run with its
   * placement that had its GPU to itself is measured. A saved figure under the recipe's weights isn't a
   * job's: hosts before this one saved ComfyUI's start (about 0.7 GB) at load,
   * so it is measured again.
   */
  async measuring<T>(model: TextModel, fn: () => Promise<T>): Promise<T> {
    const entry = this.loaded.get(model.id);
    if (!entry) return fn();
    const key = this.vramKey(model, entry.option, entry.settings);
    const saved = this.o.state.get().vram[key];
    if (saved !== undefined && entry.option.gpus.every((g) => (saved[g] ?? 0) >= (entry.option.need[g] ?? 0))) return fn();
    const alone = this.measureAlone(entry);
    const before = Object.fromEntries((await this.readGpus()).map((g) => [g.index, g.used]));
    const result = await fn().catch((e: unknown) => {
      alone();
      throw e;
    });
    const after = await this.readGpus();
    if (!alone()) return result;
    const measured: Record<number, number> = {};
    for (const g of entry.option.gpus) measured[g] = (after.find((x) => x.index === g)?.used ?? 0) - (before[g] ?? 0);
    if (Object.values(measured).every((n) => n > 0)) {
      for (const g of entry.option.gpus) measured[g] = Math.max(measured[g]!, saved?.[g] ?? 0);
      entry.vram = measured;
      this.saveVram(key, measured);
    }
    return result;
  }

  /** Unloads models of a kind idle for longer than `ms` (ComfyUI keeps its parts in memory after a job). */
  async unloadIdle(kind: TextModel["kind"], ms: number): Promise<void> {
    for (const l of [...this.loaded.values()]) {
      if (l.model.kind === kind && l.ready && l.active === 0 && this.now() - l.lastUsed > ms) await this.unload(l).catch(() => {}).finally(() => this.kick());
    }
  }

  /** One being unloaded is still loaded until it has gone. */
  private stateOf(l: Loaded): "loading" | "loaded" {
    return l.ready || l.unloading ? "loaded" : "loading";
  }

  /** Where a model is, for the library listing, and how far its load has got. */
  placement(id: string): { state: "loading" | "loaded"; gpus: number[]; loading?: Loading; calibrating?: boolean } | null {
    const l = this.loaded.get(id);
    return l ? { state: this.stateOf(l), gpus: l.option.gpus, ...this.loadProgress(l) } : null;
  }

  /** The disk's read total now; the last known when it can't be read. */
  private readDisk(): number {
    try {
      this.diskRead = this.o.disk?.() ?? this.diskRead;
    } catch {
      // Keep the last reading.
    }
    return this.diskRead;
  }
  private diskRead = 0;

  private loadProgress(l: Loaded) {
    if (this.stateOf(l) === "loading" && this.calibration(l.model)?.state === "calibrating") return { calibrating: true };
    if (!l.loading) return {};
    const { read0, of } = l.loading;
    return { loading: { read: Math.min(Math.max(0, this.readDisk() - read0), of), of } };
  }
}
