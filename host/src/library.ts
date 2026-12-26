// The text and speech models in the models folder: GGUF files for llama.cpp,
// safetensors folders for vLLM (Whisper and Voxtral among them, for
// dictation), whisper.cpp files for dictation too, ONNX voice
// models for the speech server and Qwen3-TTS folders for its Qwen3-TTS
// server. Reads headers only.
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, statSync } from "node:fs";
import { basename, dirname, join, relative } from "node:path";
import { mayaParts, type MayaParts } from "./maya.ts";
import { starterByModel, starterDraftName } from "./text-starters.ts";
import { DRAFT_FILE, DRAFT_FOLDER, isCompanion, readGguf, readGgufModel, type GgufValue } from "./gguf.ts";
import { errorKind } from "./log.ts";
import { isKoharuFolder, koharuModel } from "./koharu.ts";

export interface Identity {
  basename: string | null;
  sizeLabel: string | null;
  finetune: string | null;
  baseModels: { name: string | null; organization: string | null; repoUrl: string | null }[];
  /** The repository a GGUF was converted from, when its header says. */
  sourceRepo?: string | null;
}

export interface Capabilities {
  ablate?: boolean;
  dspark?: boolean;
  tools: boolean;
  vision: boolean;
  embedding: boolean;
  reasoning: string[] | null;
  /** The chat template writes `<think>` itself, so a reply can start mid-thought with only `</think>`. */
  opensThinking?: boolean;
  /**
   * A template that reads `reasoning_effort` (GLM-5.3, gpt-oss, Qwen 4): the value it is given for each of Lyrica's
   * levels, sent as `chat_template_kwargs.reasoning_effort` in place of a request's `reasoning_effort`. With `off` in
   * `reasoning` too (Qwen 4), a request's `reasoning_effort: "none"` becomes `enable_thinking: false`.
   */
  efforts?: Record<"low" | "medium" | "high", string>;
  /** Dictation: speech to text on /v1/audio/transcriptions. */
  transcribe?: boolean;
  /** Text to speech on /v1/audio/speech, with the voices it has; `instruct` when it takes a tone ("gently amused") per request. */
  speak?: { voices: Voice[]; instruct?: true };
}

export interface Voice {
  id: string;
  /** "en" or "zh": the languages the speech server reads. */
  language: "en" | "zh";
}

/** A server that runs some models in vLLM's or llama.cpp's place, where install.sh added it. */
export type Engine = "maya" | "strata";
/** The GGUF architectures Project Maya serves: DeepSeek V4.1 Flash (its maya-ds4 engine) and GLM-5.3, 744B (its maya engine). */
export const MAYA_ARCHITECTURES: readonly string[] = ["deepseek41", "glm-dsa"];
/**
 * GLM-5.3-Flash (llama.cpp's spelling and unsloth's older one) and Mistral 5 (`nemochonk`): Maya serves only its own
 * quants of them. The others keep llama.cpp, which also runs Mistral 5 Flash; Maya's Nano files load only in Maya.
 */
export const MAYA_OWN_ARCHITECTURES: readonly string[] = ["glm5-next", "glm5next", "nemochonk"];

/**
 * The GGUF architecture Strata serves: Muse Glimmer 1.5 30B, on a V100-class card that holds the whole model with its
 * drafter (docs/briefs/strata-engine.md). A larger quant keeps llama.cpp.
 */
export const STRATA_ARCHITECTURE = "muse-glimmer";

export interface TextModel {
  /** Path relative to the models folder that holds it, with `/`: the same in every folder (folders.ts). */
  id: string;
  /** The name of the models folder that holds it, once scanned over every folder. */
  folder?: string;
  kind: "chat" | "embedding" | "rerank" | "image" | "transcribe" | "speak" | "translate";
  /** ComfyUI runs image recipes, which the scheduler places like models. */
  server: "llamacpp" | "vllm" | "comfyui" | "speech" | "whispercpp" | "koharu";
  format: "gguf" | "safetensors" | "onnx" | "ggml";
  size: number;
  identity: Identity;
  capabilities: Capabilities;
  /** The longest context the model was trained for, if known. */
  contextLength: number | null;
  /** KV-cache elements per token (keys and values, every layer whose cache grows with the context), to size the cache; null if unknown. */
  kvPerToken: number | null;
  /** A GGUF model's `general.architecture`: a LoRA adapter applies only to a model of its own. */
  architecture?: string;
  /** A GGUF quantized by Project Maya: its header has `maya.recipe`, or for Mistral 5 Nano `general.quantized_by` "Maya". */
  mayaQuant?: true;
  mayaParts?: MayaParts;
  /** Maya's own sampling when the quant's GGUF omits it. */
  mayaSampling?: { temperature: number; topP: number };
  /** The LoRA adapters it loads, in order (llama.cpp's ids): those its settings name that are on the host, set by the host. */
  loras?: { file: string; strength: number }[];
  /** Their bytes, counted with its weights. */
  loraBytes?: number;
  /** A vision projector next to a GGUF model, or the one picked in its settings, relative like `id`. */
  mmproj: string | null;
  /** The model's draft, relative like `id`: a GGUF's MTP or DFlash file (`mtp-…` or `dflash-…`), or a safetensors model's DFlash folder. */
  mtp?: string | null;
  /** The draft is a DFlash one: the most tokens it drafts at once, its block less the token it starts from. */
  draftTokens?: number;
  /** Bytes left to download for a partially installed vLLM assistant. */
  missingDraftBytes?: number;
  /** vLLM: the sliding-window cache a DFlash draft adds while it's used, as `kvWindows`. */
  draftWindow?: { elements: number; window: number };
  /** An embedding GGUF that isn't pooled by its last token: llama.cpp reads each of its texts in one step (ubatch-size). */
  readsWhole?: true;
  /** The GGUF carries its own MTP layers, so llama.cpp can draft with no second file. */
  builtInMtp?: boolean;
  /**
   * A GGUF model's layers, the bytes of each layer's experts (a mixture of
   * experts; 0 for a dense layer) and of its output layer (`output.weight`,
   * else the tied `token_embd.weight`), for keeping part of it in system RAM.
   */
  layers?: number;
  expertLayers?: number[];
  outputBytes?: number;
  /**
   * A GGUF model's per-layer embedding table (`per_layer_token_embd.weight`),
   * in bytes. llama.cpp never puts it on the GPUs, and reads one over 4 GiB
   * from the file as it needs rows unless told to keep it in RAM.
   * `inputBytes`: its input embeddings (`token_embd.weight`), which llama.cpp
   * also keeps on the CPU and which load whole with the table.
   */
  layerTable?: number;
  inputBytes?: number;
  /** The sizes of the projector and the draft, counted when they're used. */
  mmprojSize?: number;
  mtpSize?: number;
  /**
   * A cache that holds only a sliding window, per group of layers: its
   * elements per token (every layer, as vLLM pads the groups to one size) and
   * its window in tokens. The server keeps the window plus the tokens in
   * flight, so the cache stops growing with the context. A chat model's (Muse)
   * is beside the layers `kvPerToken` counts. A dictation model's (Voxtral
   * Realtime's decoder and its audio encoder) is all its cache, in place of
   * `kvPerToken`.
   */
  kvWindows?: { elements: number; window: number }[];
  /** Bytes its server needs on the GPUs besides the weights and the cache, where known: Voxtral's audio encoder. */
  buffers?: number;
  /** A vLLM model whose config asks for remote code: never loaded. */
  remoteCode: boolean;
  /**
   * A GGUF that Project Maya serves in llama.cpp's place, on a host with Maya (the engine `maya`): a DeepSeek
   * V4.1 GGUF (`deepseek41`), a GLM-5.3 one (`glm-dsa`) or Maya's own quant of GLM-5.3-Flash (`glm5-next`) or Mistral 5
   * Nano (`nemochonk`). Or one that Strata serves so (the engine `strata`): Muse Glimmer (`muse-glimmer`) on a
   * V100-class card. The scheduler marks it (Scheduler.withEngine). It is otherwise a llama.cpp model.
   */
  engine?: Engine;
  /** A speech model's ONNX file, relative to its folder. */
  onnx?: string;
  /** A Qwen3-TTS voice model, for the Qwen3-TTS speech server: its speakers (CustomVoice) or built-in clips it clones (Base). */
  qwenTts?: "custom_voice" | "base";
  toolCallParser?: string;
  reasoningParser?: string;
  /** The sampling its publisher recommends, which its server uses when a request sets none: a GGUF's `general.sampling.*`, a folder's generation_config.json. */
  sampling?: Sampling;
  /** Its starter's, when it came from one that names it, or its publisher's where the host knows it and the GGUF names none: the host gives a request each value it leaves out (runtime.ts, withSampling). */
  starterSampling?: StarterSampling;
  /** A template that toggles thinking on/off via `chat_template_kwargs.reasoning_effort` (Hy4.1 Flash: `no_think` / `high`). */
  effortToggle?: { off: string; on: string };
}

export interface Sampling { temperature?: number; topP?: number; topK?: number; minP?: number; repeatPenalty?: number; presencePenalty?: number }
/** A text starter's published sampling (host/starters/text/): `thinkingOff` in its place for a request that turns thinking off. */
export interface StarterSampling extends Sampling { thinkingOff?: Sampling }

/** The settings a model's own files can name: neither format has a presence penalty. */
type FileSampling = Exclude<keyof Sampling, "presencePenalty">;

/** Only the numbers present, under Lyrica's names; undefined when there are none. */
function sampling(read: (key: FileSampling) => unknown): Sampling | undefined {
  const out: Sampling = {};
  for (const k of ["temperature", "topP", "topK", "minP", "repeatPenalty"] as const) {
    const v = read(k);
    // A GGUF holds float32, so 0.7 reads 0.699999988: six figures give back what was written.
    if ((typeof v === "number" || typeof v === "bigint") && Number.isFinite(Number(v))) out[k] = Number(Number(v).toPrecision(6));
  }
  return Object.keys(out).length ? out : undefined;
}
/**
 * mistralai/NemoChonk-Flash-422B-A24B-Preview's card, "Recommended sampling": temperature 1.0, top_p 1.0, min_p 0.005
 * (Nano's says the same). It names no top_k, so it is off (0) in place of llama.cpp's 40. For quants of it that are no
 * starter's download; the starter has the same in its file.
 */
const MISTRAL_5_SAMPLING: StarterSampling = { temperature: 1, topP: 1, topK: 0, minP: 0.005 };
const GGUF_SAMPLING: Record<FileSampling, string> = { temperature: "temp", topP: "top_p", topK: "top_k", minP: "min_p", repeatPenalty: "penalty_repeat" };
const CONFIG_SAMPLING: Record<FileSampling, string> = { temperature: "temperature", topP: "top_p", topK: "top_k", minP: "min_p", repeatPenalty: "repetition_penalty" };

const SHARD = /-(\d{5})-of-(\d{5})\.gguf$/;
/** The parts of a split GGUF among its folder's files, `name` one of them: the same name before the number, and the same total. */
function partsOf(name: string, files: string[]): string[] {
  const split = (f: string) => { const m = SHARD.exec(f); return m && `${f.slice(0, m.index)} ${m[2]}`; };
  return files.filter((f) => split(f) === split(name));
}

const ggufs = (dir: string): string[] => {
  try {
    return readdirSync(dir).filter((e) => e.toLowerCase().endsWith(".gguf")).sort();
  } catch {
    return [];
  }
};

/** Prefer pinned files. A nearby DFlash file alone says nothing about its target. */
function companions(root: string, path: string, tokens: (file: string) => number | undefined, resolve: (id: string) => string) {
  const stem = basename(path).toLowerCase().replace(SHARD, "").replace(/\.gguf$/, "");
  const rel = (p: string) => relative(root, p).split("\\").join("/");
  const starter = starterByModel(rel(path));
  const projector = starter?.projector?.path;
  const draft = starter?.draft?.path;
  // A manual import can keep the publisher's file names without Lyrica's repository path.
  const importedDraft = starterDraftName(basename(path));
  let mmproj = projector && existsSync(resolve(projector)) ? projector : null;
  let mtp = draft && (/^mtp[-_.]/i.test(basename(draft)) ? existsSync(resolve(draft)) : tokens(resolve(draft)) !== undefined) ? draft : null;
  for (let dir = dirname(path), up = 0; up <= 2 && !relative(root, dir).startsWith(".."); dir = dirname(dir), up++) {
    if ((projector || mmproj) && (draft || mtp)) break;
    const here = ggufs(dir);
    if (!projector && !mmproj) {
      const proj = here.filter((e) => e.toLowerCase().includes("mmproj"));
      const best = (/int4/.test(stem) ? proj.find((e) => /int4/i.test(e)) : undefined) ?? proj.find((e) => /bf16|f16/i.test(e)) ?? proj[0];
      if (best) mmproj = rel(join(dir, best));
    }
    if (!draft && !mtp) {
      const name = (p: string) => basename(p).toLowerCase().replace(DRAFT_FILE, "").replace(/\.gguf$/, "");
      const drafts = [...here.filter((e) => DRAFT_FILE.test(e)).map((e) => join(dir, e)),
        ...readdirSafe(dir).filter((e) => DRAFT_FOLDER.test(e)).flatMap((d) => ggufs(join(dir, d)).map((e) => join(dir, d, e)))]
        .filter((p) => !/dflash/i.test(relative(dir, p))
          || ((name(p) === stem || basename(p) === importedDraft) && tokens(p) !== undefined));
      const best = drafts.sort((a, b) => common(name(b), stem) - common(name(a), stem))[0];
      if (best) mtp = rel(best);
    }
    // A hub repository ends at the owner/repo boundary.
    const parts = rel(dir).split("/");
    if (dir === root || (parts.length === 4 && parts[0] === "lyrica" && (parts[1] === "huggingface" || parts[1] === "modelscope"))) break;
  }
  return { mmproj, mtp };
}

/** Every vision projector under the models folder, relative with `/`, with its size: what a model's projector may be picked from. */
export function projectorFiles(root: string, seen?: () => void): { path: string; size: number }[] {
  const found: { path: string; size: number }[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    for (const e of readdirSafe(dir).filter((x) => !x.startsWith(".")).sort()) {
      seen?.();
      const path = join(dir, e);
      let st;
      try { st = statSync(path); } catch { continue; }
      if (st.isDirectory()) walk(path, depth + 1);
      else if (st.isFile() && e.toLowerCase().endsWith(".gguf") && e.toLowerCase().includes("mmproj")) found.push({ path: relative(root, path).split("\\").join("/"), size: st.size });
    }
  };
  walk(root, 0);
  return found;
}

function readdirSafe(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** How many characters two names share, from the start and from the end (a quant's suffix). */
function common(a: string, b: string): number {
  let head = 0, tail = 0;
  while (head < a.length && a[head] === b[head]) head++;
  while (tail < a.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  return head + tail;
}

function str(v: GgufValue | undefined): string | null {
  return typeof v === "string" && v ? v : null;
}

const EFFORTS = ["minimal", "low", "medium", "high", "max", "xhigh"];

/**
 * A template's own effort words, from the lines that read `reasoning_effort`, mapped onto low, medium and high:
 * GLM-5.3 takes low and high, and anything else is its default, max, so medium is high and high is max. A template
 * naming fewer than two (gpt-oss names only its default) takes the levels as they are.
 */
/** The quoted words on a template's lines that read `reasoning_effort`, a variable set from it (Mistral 5 Flash's `effort`) or the map it is looked up in (Muse's). */
function effortWords(template: string): Set<string> {
  const words = new Set<string>();
  const lines = template.split("\n");
  const names = new Set(["reasoning_effort"]);
  for (const line of lines) {
    const name = /\bset (\w+) = reasoning_effort\b/.exec(line)?.[1] ?? /\breasoning_effort in (\w+)/.exec(line)?.[1];
    if (name) names.add(name);
  }
  for (const line of lines.filter((l) => l.match(/\w+/g)?.some((w) => names.has(w)))) {
    for (const m of line.matchAll(/["']([a-z_]+)["']/g)) words.add(m[1]!);
  }
  return words;
}

function templateEfforts(template: string): Record<"low" | "medium" | "high", string> {
  const words = effortWords(template);
  const have = EFFORTS.filter((w) => words.has(w));
  if (have.length < 2) return { low: "low", medium: "medium", high: "high" };
  return { low: have[0]!, medium: have[Math.floor(have.length / 2)]!, high: have[have.length - 1]! };
}

/**
 * A template that switches thinking on and off through `reasoning_effort` instead of `enable_thinking`
 * (Hy4.1 Flash: `no_think` and `high`). Reported as `["off", "on"]`; `withEffort` maps the request onto these words.
 */
function effortToggleOf(template: string | null): { off: string; on: string } | undefined {
  if (!template || !/\breasoning_effort\b/.test(template) || /\benable_thinking\b/.test(template)) return undefined;
  const words = effortWords(template);
  if (!words.has("no_think")) return undefined;
  const on = EFFORTS.filter((w) => words.has(w));
  return on.length === 1 ? { off: "no_think", on: on[0]! } : undefined;
}

export function templateCapabilities(template: string | null): Pick<Capabilities, "tools" | "reasoning" | "opensThinking" | "efforts"> {
  const effort = !!template && /\breasoning_effort\b/.test(template);
  const toggle = !!template && /\benable_thinking\b/.test(template);
  const effortSwitch = !!effortToggleOf(template);
  // Both, with `off` among the efforts (Qwen 4: off, low, high, xhigh): the switch turns thinking off, the efforts set
  // how much. A switch whose efforts have no off (DeepSeek V4 reads only max) stays a switch.
  const words = effort ? effortWords(template!) : new Set<string>();
  const graded = toggle && words.has("off") && EFFORTS.filter((w) => words.has(w)).length >= 2;
  return {
    ...(template?.includes("<think>") ? { opensThinking: true } : {}),
    tools: !!template && /\btools\b/.test(template),
    // `enable_thinking` is a switch, as is a template whose `reasoning_effort` is only off/on (Hy4.1 Flash).
    // `reasoning_effort` with levels has no off: the template thinks at its default without one.
    reasoning: graded ? ["off", "low", "medium", "high"] : toggle || effortSwitch ? ["off", "on"] : effort ? ["low", "medium", "high"] : null,
    ...(graded || (effort && !toggle && !effortSwitch) ? { efforts: templateEfforts(template!) } : {}),
  };
}

/** Parsers for families whose tool format the host can serve. */
export function familyParsers(family: string, name = ""): { toolCallParser?: string; reasoningParser?: string } {
  const f = family.toLowerCase().replace(/[_ .-]/g, "");
  if (f.startsWith("qwen3")) return { toolCallParser: "hermes", reasoningParser: "qwen3" };
  if (f.startsWith("qwen2")) return { toolCallParser: "hermes" };
  // Llama 3's config says only "llama", like Llama 2's: the name tells them apart.
  if (f.startsWith("llama") && /llama[\s._-]*3/i.test(`${family} ${name}`)) return { toolCallParser: "llama3_json" };
  if (f.startsWith("mistral") || f.startsWith("mixtral")) return { toolCallParser: "mistral" };
  if (f.startsWith("nemotronh")) return { toolCallParser: "qwen3_coder", reasoningParser: "nemotron_v3" };
  if (f.startsWith("museglimmer")) return { toolCallParser: "muse_glimmer", reasoningParser: "muse_glimmer" };
  if (f.startsWith("deepseek")) return { toolCallParser: "deepseek_v3", ...(/r1/i.test(`${family} ${name}`) ? { reasoningParser: "deepseek_r1" } : {}) };
  return {};
}

/** A path llama.cpp's `lora-scaled` can carry: no "," or ":" (its separators) and no control character. */
const LORA_PATH = /^[^,:\x00-\x1f]+$/;

/** A LoRA adapter for text models: a GGUF whose `general.type` is `adapter` and `adapter.type` is `lora` (llama.cpp's llama-adapter.cpp). */
export interface Adapter {
  /** Relative to the models folder, with `/`. */
  path: string;
  size: number;
  /** The `general.architecture` of the models it applies to. */
  architecture: string;
  /** `adapter.lora.alpha`, when it says. */
  alpha: number | null;
}

function ggufModel(root: string, path: string, siblings: string[], tokens: (file: string) => number | undefined, resolve: (id: string) => string, adapters?: Adapter[]): TextModel | null {
  const { meta, bytes } = readGgufModel(path);
  if (meta["general.type"] === "adapter") {
    const architecture = str(meta["general.architecture"]);
    const rel = relative(root, path).split("\\").join("/");
    // llama.cpp's lora-scaled splits on "," and ":", and the preset is one line: a path with either, or a control character, can't be listed.
    if (meta["adapter.type"] === "lora" && architecture && LORA_PATH.test(rel)) {
      const alpha = Number(meta["adapter.lora.alpha"]);
      adapters?.push({ path: rel, size: statSync(path).size, architecture, alpha: Number.isFinite(alpha) && meta["adapter.lora.alpha"] !== undefined ? alpha : null });
    }
    return null;
  }
  if (meta["tokenizer.ggml.model"] === undefined) return null; // an image model's GGUF
  const arch = str(meta["general.architecture"]) ?? "";
  if (arch === "dflash") return null; // a draft, whatever its name (isCompanion knows only `dflash-…`)
  const count = Number(meta["general.base_model.count"] ?? 0);
  const baseModels = Array.from({ length: count }, (_, i) => ({
    name: str(meta[`general.base_model.${i}.name`]),
    organization: str(meta[`general.base_model.${i}.organization`]),
    repoUrl: str(meta[`general.base_model.${i}.repo_url`]),
  }));
  const pooling = meta[`${arch}.pooling_type`];
  // A reranker (Qwen3-Reranker) says so by rank pooling (4), or only by its name: a conversion that kept it a plain
  // language model carries no mark. Served plain either way, it answers yes or no (core/src/models/rerank.ts).
  const rerank = pooling !== undefined ? Number(pooling) === 4 : /rerank/i.test(`${str(meta["general.name"]) ?? ""} ${basename(path)}`);
  const embedding = !rerank && pooling !== undefined && Number(pooling) !== 0;
  const plain = embedding || rerank;
  let size = statSync(path).size;
  const shards = [path];
  if (SHARD.test(path)) {
    for (const s of partsOf(basename(path), siblings)) {
      if (s === basename(path)) continue;
      size += statSync(join(dirname(path), s)).size;
      shards.push(join(dirname(path), s));
    }
  }
  const layers = Number(meta[`${arch}.block_count`]);
  const { mmproj, mtp } = plain ? { mmproj: null, mtp: null } : companions(root, path, tokens, resolve);
  const draftTokens = mtp ? tokens(resolve(mtp)) : undefined;
  const window = plain ? undefined : ggufWindow(meta, arch);
  // Maya's Mistral 5 Nano files keep Mistral's own name for the MTP block's layers.
  const builtInMtp = Number(meta[`${arch}.nextn_predict_layers`] ?? meta[`${arch}.params.mtp.n_layers`] ?? 0) > 0;
  const mayaQuant = meta["maya.recipe"] !== undefined || (arch === "nemochonk" && meta["general.quantized_by"] === "Maya");
  const context = meta[`${arch}.context_length`];
  const inFile = plain ? undefined : sampling((k) => meta[`general.sampling.${GGUF_SAMPLING[k]}`]);
  const mistral = !plain && !inFile && arch === "nemochonk" ? MISTRAL_5_SAMPLING : undefined;
  const recommended = inFile ?? mistral;
  // Maya sets its own quants' sampling (supervisor.py), so their requests go as sent.
  const starterSampling = mayaQuant ? undefined : mistral;
  const template = plain ? null : str(meta["tokenizer.chat_template"]);
  const effortToggle = effortToggleOf(template);
  return {
    id: relative(root, path).split("\\").join("/"),
    kind: embedding ? "embedding" : rerank ? "rerank" : "chat",
    ...(embedding && Number(pooling) !== 3 ? { readsWhole: true as const } : {}),
    server: "llamacpp",
    ...familyParsers(arch, str(meta["general.name"]) ?? basename(path)),
    format: "gguf",
    architecture: arch,
    ...(mayaQuant ? { mayaQuant: true as const } : {}),
    mayaParts: MAYA_OWN_ARCHITECTURES.includes(arch) && !mayaQuant
      ? undefined : mayaParts(root, path, arch, str(meta["general.name"]), resolve),
    // tools/maya_quants.py at the compose pin. 1214 Maya-S uses the family defaults. Only XS uses Balanced.
    ...(arch === "deepseek41" && meta["general.name"] === "DeepSeek-V4.1-Flash-1214 Maya-S"
      ? { mayaSampling: { temperature: 1, topP: 1 } } : {}),
    size,
    identity: {
      basename: str(meta["general.basename"]),
      sizeLabel: str(meta["general.size_label"]),
      finetune: str(meta["general.finetune"]),
      baseModels,
      sourceRepo: str(meta["general.source.huggingface.repository"]) ?? str(meta["general.source.url"]),
    },
    capabilities: { ...templateCapabilities(template), vision: !!mmproj, embedding },
    contextLength: context === undefined || context === null ? null : Number(context),
    kvPerToken: withIndexer(
      kvElements(
        ggufKvLayers(meta, arch),
        Number(meta[`${arch}.embedding_length`]),
        Number(meta[`${arch}.attention.head_count`]),
        kvHeadsOf(meta, arch),
        meta[`${arch}.attention.key_length`] === undefined ? undefined : Number(meta[`${arch}.attention.key_length`]),
      ),
      meta,
      arch,
    ),
    mmproj,
    mtp,
    ...(builtInMtp ? { builtInMtp } : {}),
    ...(mmproj ? { mmprojSize: statSync(resolve(mmproj)).size } : {}),
    ...(mtp ? { mtpSize: statSync(resolve(mtp)).size } : {}),
    ...(draftTokens ? { draftTokens } : {}),
    ...(window ? { kvWindows: [window] } : {}),
    ...(recommended ? { sampling: recommended } : {}),
    ...(starterSampling ? { starterSampling } : {}),
    ...(effortToggle ? { effortToggle } : {}),
    ...(Number.isInteger(layers) && layers > 0 ? { layers, ...expertsOf(shards, layers, bytes) } : {}),
    remoteCode: false,
  };
}

/**
 * The bytes of a mixture of experts' expert weights in each layer, over all its shards: what llama.cpp's n-cpu-moe keeps in system RAM.
 * Also the per-layer embedding table's, which llama.cpp keeps off the GPUs whatever the model.
 */
function expertsOf(shards: string[], layers: number, first: Record<string, number> | null): { expertLayers?: number[]; outputBytes?: number; layerTable?: number; inputBytes?: number } {
  const per = Array.from({ length: layers }, () => 0);
  let output = 0, embed = 0, table = 0;
  for (const path of shards) {
    try {
      const sizes = path === shards[0] ? first : readGgufModel(path, true).bytes;
      if (!sizes) return {};
      for (const [name, bytes] of Object.entries(sizes)) {
        const m = /^blk\.(\d+)\.ffn_(up|down|gate|gate_up)_exps\./.exec(name);
        if (m && Number(m[1]) < layers) per[Number(m[1])]! += bytes;
        else if (name === "output.weight") output = bytes;
        else if (name === "token_embd.weight") embed = bytes;
        else if (name === "per_layer_token_embd.weight") table = bytes;
      }
    } catch {
      return {};
    }
  }
  return {
    ...(per.some((n) => n > 0) ? { expertLayers: per, ...(output || embed ? { outputBytes: output || embed } : {}) } : {}),
    ...(table ? { layerTable: table } : {}),
    ...(embed ? { inputBytes: embed } : {}),
  };
}

/** The most a DFlash draft file drafts at once (llama.cpp's `dflash` architecture): its block less the token it starts from. Undefined for any other file. */
function ggufDraftTokens(path: string): number | undefined {
  let meta: Record<string, GgufValue>;
  try {
    meta = readGguf(path, ["general.architecture", "dflash.block_size"]);
  } catch {
    return undefined;
  }
  const block = Number(meta["dflash.block_size"]);
  return meta["general.architecture"] === "dflash" && Number.isInteger(block) && block > 1 ? block - 1 : undefined;
}

/** Architectures whose sliding-window layers the host sizes apart, as llama.cpp keeps them (llama-kv-cache-iswa.cpp). Others count every layer in full. */
const SLIDING = ["muse-glimmer", "muse-spark", "hy_v4_flash"];
/** How many of the GGUF's layers attend only to a sliding window. */
function slidingLayers(meta: Record<string, GgufValue>, arch: string): number {
  const pattern = meta[`${arch}.attention.sliding_window_pattern`];
  return SLIDING.includes(arch) && Array.isArray(pattern) && Number(meta[`${arch}.attention.sliding_window`]) > 0 ? pattern.filter((p) => p === true).length : 0;
}
/** The cache of those layers, which stops growing at their window. */
function ggufWindow(meta: Record<string, GgufValue>, arch: string): { elements: number; window: number } | undefined {
  const elements = kvElements(slidingLayers(meta, arch), Number(meta[`${arch}.embedding_length`]), Number(meta[`${arch}.attention.head_count`]), kvHeadsOf(meta, arch),
    meta[`${arch}.attention.key_length`] === undefined ? undefined : Number(meta[`${arch}.attention.key_length`]));
  return elements === null ? undefined : { elements, window: Number(meta[`${arch}.attention.sliding_window`]) };
}

/**
 * The GGUF's layers whose KV cache grows with the context: all of them, less
 * the linear attention layers of a hybrid (Qwen3.5 and later: one attention
 * layer in every `full_attention_interval`) and Muse's / Hy4.1 Flash's sliding-window layers.
 */
function ggufKvLayers(meta: Record<string, GgufValue>, arch: string): number {
  const heads = meta[`${arch}.attention.head_count_kv`];
  // One count per layer (Mistral 5 Flash): 0 where the layer keeps no cache.
  if (Array.isArray(heads)) return heads.filter((h) => Number(h) > 0).length;
  const layers = Number(meta[`${arch}.block_count`]) - slidingLayers(meta, arch);
  const interval = Number(meta[`${arch}.full_attention_interval`]);
  return Number.isInteger(interval) && interval > 1 ? Math.floor(layers / interval) : layers;
}

/** The KV heads of a layer that holds a cache: the most any has, where the header counts them per layer. */
function kvHeadsOf(meta: Record<string, GgufValue>, arch: string): number {
  const heads = meta[`${arch}.attention.head_count_kv`] ?? meta[`${arch}.attention.head_count`];
  return Array.isArray(heads) ? heads.reduce<number>((most, h) => Math.max(most, Number(h)), 0) : Number(heads);
}

/**
 * A config.json's layers that hold a KV cache: `layer_types` counted for
 * attention (not linear attention), else Nemotron's `layers_block_type`, else one in every
 * `full_attention_interval`, else `num_hidden_layers`.
 */
export function configKvLayers(text: any): number {
  const layers = text.num_hidden_layers;
  if (Array.isArray(text.layer_types) && text.layer_types.length) {
    return text.layer_types.filter((t: unknown) => typeof t === "string" && /attention/.test(t) && !/linear/.test(t)).length;
  }
  // Nemotron's Mamba and expert layers keep no cache that grows with the context.
  if (Array.isArray(text.layers_block_type)) return text.layers_block_type.filter((t: unknown) => t === "attention").length;
  if (Number.isInteger(text.full_attention_interval) && text.full_attention_interval > 1) return Math.floor(layers / text.full_attention_interval);
  return layers;
}

/**
 * Qwen 4's and Hy4.1 Flash's sparse attention keep a pooled indexer cache beside the KV cache: two keys per token on
 * each attention layer (llama.cpp's llama-memory-hybrid-idx.cpp and llama-kv-cache-dsa.cpp). Mistral 5's keeps one.
 */
function withIndexer(kv: number | null, meta: Record<string, GgufValue>, arch: string): number | null {
  const key = Number(meta[`${arch}.attention.indexer.key_length`]);
  if (kv === null || !["qwen4exp", "nemochonk", "hy_v4_flash"].includes(arch) || !(key > 0)) return kv;
  return kv + ggufKvLayers(meta, arch) * key * (arch === "qwen4exp" || arch === "hy_v4_flash" ? 2 : 1);
}

/** 2 × layers × KV heads × head size, or null when the header doesn't say. */
function kvElements(layers: number, width: number, heads: number, kvHeads: number, headDim?: number): number | null {
  const dim = headDim ?? width / heads;
  const n = 2 * layers * kvHeads * dim;
  return Number.isFinite(n) && n > 0 ? n : null;
}

function readJson(path: string): any {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function vllmModel(root: string, dir: string, files: string[], drafts: DraftFolder[]): TextModel | null {
  const config = readJson(join(dir, "config.json"));
  if (!config || !Array.isArray(config.architectures)) return null;
  let weights = files.filter((f) => f.endsWith(".safetensors"));
  // A sharded model is offered only once every shard is here (they appear only once checked). vLLM loads what the index
  // lists, not a second copy beside it (Mistral's consolidated.safetensors): filter_duplicate_safetensors_files.
  if (files.includes("model.safetensors.index.json")) {
    const index = readJson(join(dir, "model.safetensors.index.json"));
    weights = [...new Set(Object.values(index?.weight_map ?? {}) as string[])];
    if (!weights.length || weights.some((f) => !files.includes(f))) return null;
  } else if (weights.some((f) => {
    // The index can arrive after the shards, whose names also say how many there are.
    const shard = /^(.*-)\d{5}(-of-(\d{5})\.safetensors)$/.exec(f);
    return shard && Array.from({ length: Number(shard[3]) }, (_, i) => `${shard[1]}${String(i + 1).padStart(5, "0")}${shard[2]}`).some((s) => !files.includes(s));
  })) return null;
  const size = weights.reduce((n, f) => n + statSync(join(dir, f)).size, 0);
  // Apply the same shard check to assistants as to the models they draft for.
  if (config.architectures.some((a: unknown) => DFLASH.test(String(a)))) {
    const block = config.dflash_config?.block_size;
    if (Number.isInteger(block) && block >= 2) {
      drafts.push({ id: relative(root, dir).split("\\").join("/"), for: basename(dir).toLowerCase().replace(/-assistant$/, ""),
        size, tokens: block - 1, config });
    }
    return null;
  }
  const tokenizer = readJson(join(dir, "tokenizer_config.json"));
  const template = files.includes("chat_template.jinja") ? readFileSync(join(dir, "chat_template.jinja"), "utf8") : typeof tokenizer?.chat_template === "string" ? tokenizer.chat_template : null;
  const embedding = files.includes("modules.json");
  if (config.architectures.some((a: unknown) => TRANSCRIBE.includes(a as string))) return transcribeModel(root, dir, config, size);
  const text = textConfig(config);
  const sliding = String(text.model_type).startsWith("muse_glimmer") ? layersOf(text, "sliding_attention") : 0;
  const kv = (layers: number) => kvElements(layers, text.hidden_size, text.num_attention_heads, text.num_key_value_heads ?? text.num_attention_heads, text.head_dim);
  const nemotron = text.model_type === "nemotron_h" && !embedding;
  const parsers = familyParsers(text.model_type ?? config.model_type ?? config.architectures[0] ?? "", basename(dir));
  // Qwen3-Coder and Qwen3.5 on write a call as `<function=name>` tags, not the JSON that Qwen3 and hermes do.
  if (parsers.toolCallParser === "hermes" && template?.includes("<function=")) parsers.toolCallParser = "qwen3_coder";
  const caps = templateCapabilities(embedding ? null : template);
  const effortToggle = embedding ? undefined : effortToggleOf(template);
  const generation = embedding ? null : readJson(join(dir, "generation_config.json"));
  const recommended = generation ? sampling((k) => generation[CONFIG_SAMPLING[k]]) : undefined;
  return {
    id: relative(root, dir).split("\\").join("/"),
    kind: embedding ? "embedding" : "chat",
    server: "vllm",
    ...parsers,
    format: "safetensors",
    size,
    identity: { basename: basename(dir), sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { ...caps, tools: caps.tools && !!parsers.toolCallParser, vision: !!config.vision_config && !embedding, embedding },
    contextLength: typeof text.max_position_embeddings === "number" ? text.max_position_embeddings : null,
    kvPerToken: kv(configKvLayers(text) - sliding),
    ...(sliding ? { kvWindows: [{ elements: kv(sliding)!, window: text.sliding_window }] } : {}),
    mmproj: null,
    ...(recommended ? { sampling: recommended } : {}),
    ...(effortToggle ? { effortToggle } : {}),
    ...(nemotron ? { architecture: "nemotron_h", buffers: NEMOTRON_BUFFERS } : {}),
    // vLLM drafts with Nemotron's own MTP layers; the supervisor has no recipe for another family's.
    ...(nemotron && text.num_nextn_predict_layers > 0 ? { builtInMtp: true } : {}),
    remoteCode: !!config.auto_map && !BUILT_IN.includes(config.model_type),
  };
}

/** The language model's part of a config.json. Nemotron Omni names it `llm_config`. */
const textConfig = (config: any) => config.text_config ?? config.llm_config ?? config;

/**
 * Model types whose repositories ask for remote code that the pinned vLLM image doesn't need: its own transformers reads
 * the config and its own classes the images, so they load without `--trust-remote-code` and nothing from the repository runs.
 */
const BUILT_IN = ["nemotron_h_omni"];

/**
 * What a Nemotron on vLLM needs beside its weights and cache, estimated and not measured: its vision encoder's working
 * memory, CUDA graphs, and the Mamba states vLLM keeps for its prompts (about 84 MB each for Super VL's 40 Mamba layers).
 */
const NEMOTRON_BUFFERS = 4 * 1024 ** 3;

/** vLLM's names for a DFlash draft's architecture (DFlashDraftModel, DFlash2DraftModel). */
const DFLASH = /^DFlash\d*DraftModel$/;
const layersOf = (text: any, type: string): number => (Array.isArray(text.layer_types) ? text.layer_types.filter((t: unknown) => t === type).length : 0);

/** A DFlash draft folder for a vLLM model, as Meta publishes one: `<model>-assistant`. */
export interface DraftFolder { id: string; for: string; size: number; tokens: number; config: any }
/**
 * Gives each vLLM model its DFlash draft: the one whose name, less
 * `-assistant`, starts the model's own (the longest, so an NVFP4 model gets
 * the NVFP4 draft, and a fine-tune its base's).
 */
export function pairDrafts(models: TextModel[], drafts: DraftFolder[], resolve: (id: string) => string): void {
  for (const m of models) {
    if (m.server !== "vllm" || m.kind !== "chat") continue;
    const name = basename(m.id).toLowerCase();
    const pinned = starterByModel(m.id)?.draft;
    if (pinned?.files) {
      const files = new Set(readdirSafe(resolve(pinned.path)));
      const missing = pinned.files.reduce((n, f) => n + (files.has(f.path) ? 0 : f.size), 0);
      if (missing) { m.missingDraftBytes = missing; continue; }
    }
    if (!drafts.length) continue;
    const target = readJson(join(resolve(m.id), "config.json"));
    const text = target ? textConfig(target) : target;
    const d = drafts.filter((x) => x.config.hidden_size === text?.hidden_size
      && (pinned ? x.id === pinned.path : name === x.for || name.startsWith(`${x.for}-`)))
      .sort((a, b) => b.for.length - a.for.length)[0];
    if (!d) continue;
    const c = d.config;
    // vLLM pads the draft's few layers to the model's own groups, one of its full-attention layers (kv_cache_planning.py).
    const layers = Math.max(c.num_hidden_layers, configKvLayers(text) - layersOf(text, "sliding_attention"));
    const elements = kvElements(layers, c.hidden_size, c.num_attention_heads, c.num_key_value_heads ?? c.num_attention_heads, c.head_dim);
    Object.assign(m, { mtp: d.id, mtpSize: d.size, draftTokens: d.tokens, ...(elements && c.sliding_window ? { draftWindow: { elements, window: c.sliding_window } } : {}) });
  }
}

/** Architectures vLLM serves on /v1/audio/transcriptions. */
// Voxtral Realtime streams in vLLM, and also answers a whole clip there, as dictation sends it.
const TRANSCRIBE = ["WhisperForConditionalGeneration", "VoxtralForConditionalGeneration", "VoxtralRealtimeForConditionalGeneration"];

/** Whisper or Voxtral: dictation, on vLLM. Its context is the decoder's, which is short (448 for Whisper). */
function transcribeModel(root: string, dir: string, config: any, size: number): TextModel {
  const text = config.text_config ?? config;
  const context = config.max_target_positions ?? text.max_position_embeddings;
  return {
    id: relative(root, dir).split("\\").join("/"),
    kind: "transcribe",
    server: "vllm",
    format: "safetensors",
    size,
    identity: { basename: basename(dir), sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null, transcribe: true },
    contextLength: typeof context === "number" ? context : null,
    kvPerToken: config.decoder_layers
      ? kvElements(config.decoder_layers, config.d_model, config.decoder_attention_heads, config.decoder_attention_heads)
      : voxtralKv(config, text),
    mmproj: null,
    // Voxtral's audio encoder, activations and CUDA graphs: on a 3090 vLLM held 10.6 GiB besides its cache, 1.9 GiB over the weights with their padding.
    ...(config.audio_config ? { buffers: 1.9 * 1024 ** 3 } : {}),
    ...windows(config, text),
    remoteCode: !!config.auto_map,
  };
}

/**
 * Voxtral's decoder cache, plus its audio encoder's: Realtime's encoder is
 * causal and keeps a cache too, one entry for each of the `downsample_factor`
 * audio frames behind each text token (vLLM measured about 187 KB a token).
 */
function voxtralKv(config: any, text: any): number | null {
  const decoder = kvElements(text.num_hidden_layers, text.hidden_size, text.num_attention_heads, text.num_key_value_heads ?? text.num_attention_heads, text.head_dim);
  const audio = config.audio_config;
  if (decoder === null || !audio || !config.downsample_factor) return decoder;
  const encoder = kvElements(audio.num_hidden_layers, audio.hidden_size, audio.num_attention_heads, audio.num_key_value_heads ?? audio.num_attention_heads, audio.head_dim);
  return encoder === null ? decoder : decoder + encoder / config.downsample_factor;
}

/**
 * Voxtral Realtime's windows: the decoder's, and the causal audio encoder's,
 * which vLLM keeps in pools of `downsample_factor` audio frames, one pool a
 * text token. vLLM pads both groups to the larger one's layers. Checked
 * against vLLM 0.32 on a 3090: 3.83 GiB at a 3,456-token context and
 * 5.72 GiB at 16k and 32k, with its default batch of 2,048.
 */
function windows(config: any, text: any): { kvWindows: { elements: number; window: number }[] } | {} {
  const audio = config.audio_config;
  const pool = config.downsample_factor;
  if (!audio?.sliding_window || !text.sliding_window || !pool) return {};
  const layers = Math.max(text.num_hidden_layers, audio.num_hidden_layers);
  const dim = (c: any) => c.head_dim ?? c.hidden_size / c.num_attention_heads;
  const heads = (c: any) => c.num_key_value_heads ?? c.num_attention_heads;
  return {
    kvWindows: [
      { elements: 2 * layers * heads(text) * dim(text), window: text.sliding_window },
      { elements: 2 * layers * heads(audio) * dim(audio) * pool, window: Math.ceil(audio.sliding_window / pool) + 1 },
    ],
  };
}

/** A whisper.cpp model: `ggml-….bin` starting with ggml's magic (0x67676d6c, little-endian). */
export const WHISPER_FILE = /^ggml-[\w.-]+\.bin$/;

function whisperModel(root: string, path: string): TextModel | null {
  const head = Buffer.alloc(4);
  const fd = openSync(path, "r");
  try {
    readSync(fd, head, 0, 4, 0);
  } finally {
    closeSync(fd);
  }
  if (head.readUInt32LE(0) !== 0x67676d6c) return null;
  return {
    id: relative(root, path).split("\\").join("/"),
    kind: "transcribe",
    server: "whispercpp",
    format: "ggml",
    size: statSync(path).size,
    identity: { basename: basename(path, ".bin").slice(5), sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null, transcribe: true },
    contextLength: null,
    kvPerToken: null,
    mmproj: null,
    remoteCode: false,
  };
}

/** The languages the speech server reads, by a Kokoro voice's first letter (a, b: English; z: Mandarin). */
const VOICE_LANGUAGES: Record<string, Voice["language"]> = { a: "en", b: "en", z: "zh" };

/**
 * A voice model for the speech server (Kokoro's ONNX export): an `.onnx`
 * file, its vocabulary in config.json or tokenizer.json, and voices/*.bin,
 * one raw float32 style table per voice. Voices in other languages are left
 * out. Null if it isn't one.
 */
function speechModel(root: string, dir: string, entries: string[]): TextModel | null {
  const onnxDir = entries.includes("onnx") ? join(dir, "onnx") : dir;
  let onnxFiles: string[] = [];
  let voiceFiles: string[] = [];
  try {
    onnxFiles = readdirSync(onnxDir).filter((f) => f.endsWith(".onnx")).sort();
    voiceFiles = readdirSync(join(dir, "voices")).filter((f) => f.endsWith(".bin")).sort();
  } catch {
    return null;
  }
  // The full-precision export where there are several.
  const file = onnxFiles.includes("model.onnx") ? "model.onnx" : onnxFiles.includes("model_fp16.onnx") ? "model_fp16.onnx" : onnxFiles[0];
  const vocab = readJson(join(dir, "config.json"))?.vocab ?? readJson(join(dir, "tokenizer.json"))?.model?.vocab;
  if (!file || !vocab || typeof vocab !== "object") return null;
  const voices = voiceFiles
    .map((f) => ({ id: f.slice(0, -4), language: VOICE_LANGUAGES[f[0]!] }))
    .filter((v): v is Voice => !!v.language && /^[a-z]{2}_[\w-]+$/.test(v.id));
  if (!voices.length) return null;
  const onnx = relative(dir, join(onnxDir, file)).split("\\").join("/");
  const size = statSync(join(onnxDir, file)).size + voiceFiles.reduce((n, f) => n + statSync(join(dir, "voices", f)).size, 0);
  return {
    id: relative(root, dir).split("\\").join("/"),
    kind: "speak",
    server: "speech",
    format: "onnx",
    size,
    identity: { basename: basename(dir), sizeLabel: null, finetune: null, baseModels: [] },
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null, speak: { voices } },
    contextLength: null,
    kvPerToken: null,
    mmproj: null,
    remoteCode: false,
    onnx,
  };
}

/**
 * The voices a Qwen3-TTS Base model clones: the clips built into the
 * Qwen3-TTS speech image (host/speech-qwen/voices/<name>.wav and .txt).
 */
export const QWEN_CLONE_VOICES = ["Friend"];

/** GPU memory a Qwen3-TTS model takes beyond its weights' files, measured on a CMP 100-210: its CUDA graphs, and a Base model's speaker encoder and reference clip. */
const QWEN_BUFFERS = { custom_voice: 0.3 * 1024 ** 3, base: 1024 ** 3 };

/**
 * A Qwen3-TTS voice model (`model_type` qwen3_tts, CustomVoice or Base):
 * model.safetensors, config.json and the 12 Hz speech tokenizer in
 * speech_tokenizer/. Every voice reads Mandarin and English, so each is
 * listed under both. Null if it isn't one.
 */
function qwenTtsModel(root: string, dir: string, entries: string[]): TextModel | null {
  const config = readJson(join(dir, "config.json"));
  const kind: unknown = config?.tts_model_type;
  if (config?.model_type !== "qwen3_tts" || (kind !== "custom_voice" && kind !== "base")) return null;
  if (!entries.includes("model.safetensors") || !existsSync(join(dir, "speech_tokenizer", "model.safetensors"))) return null;
  const names = kind === "base" ? QWEN_CLONE_VOICES
    : Object.keys(config.talker_config?.spk_id ?? {}).filter((s) => /^[a-z][a-z_]{0,40}$/.test(s)).map((s) => s.replace(/(^|_)[a-z]/g, (c) => c.toUpperCase()));
  if (!names.length) return null;
  const voices: Voice[] = (["en", "zh"] as const).flatMap((language) => names.map((id) => ({ id, language })));
  return {
    id: relative(root, dir).split("\\").join("/"),
    kind: "speak",
    server: "speech",
    format: "safetensors",
    size: statSync(join(dir, "model.safetensors")).size + statSync(join(dir, "speech_tokenizer", "model.safetensors")).size,
    identity: { basename: basename(dir), sizeLabel: null, finetune: null, baseModels: [] },
    // CustomVoice's speakers follow a spoken instruction; Base copies its clip's delivery.
    capabilities: { tools: false, vision: false, embedding: false, reasoning: null, speak: { voices, ...(kind === "custom_voice" ? { instruct: true as const } : {}) } },
    contextLength: null,
    kvPerToken: null,
    mmproj: null,
    buffers: QWEN_BUFFERS[kind],
    remoteCode: false,
    qwenTts: kind,
  };
}

/** What a scan reports as it goes: each entry it reaches, and each model folder it had to leave out. */
export interface ScanReport {
  seen(): void;
  skipped(path: string, error: string): void;
}

/**
 * Every text and speech model under `root`. Unreadable files are skipped.
 * `adapters`, when given, gets the LoRA adapters found on the way.
 */
export function scanTextModels(root: string, adapters?: Adapter[], resolve = (id: string) => join(root, id), sharedDrafts?: DraftFolder[], report?: ScanReport): TextModel[] {
  const found: TextModel[] = [];
  const drafts = sharedDrafts ?? [];
  const blocks = new Map<string, number | undefined>();
  const tokens = (file: string) => {
    if (!blocks.has(file)) blocks.set(file, ggufDraftTokens(file));
    return blocks.get(file);
  };
  // A folder whose files can't be read (a dead link to its weights) is left out; the other models stay.
  const folderModel = (dir: string, read: () => TextModel | null): TextModel | null => {
    try {
      return read();
    } catch (e) {
      report?.skipped(relative(root, dir).split("\\").join("/"), errorKind(e));
      return null;
    }
  };
  const walk = (dir: string, depth: number) => {
    if (depth > 12) return;
    let entries: string[];
    try {
      entries = readdirSync(dir).filter((e) => !e.startsWith("."));
    } catch {
      return;
    }
    // Headless Koharu's model folders are parts of one model, listed once below, not models of their own.
    if (isKoharuFolder(relative(root, dir).split("\\").join("/"))) return;
    if (entries.includes("voices") && (entries.includes("onnx") || entries.some((e) => e.endsWith(".onnx")))) {
      const model = folderModel(dir, () => speechModel(root, dir, entries));
      if (model) {
        found.push(model);
        return;
      }
    }
    if (entries.includes("config.json") && !entries.includes("model_index.json") && entries.some((e) => e.endsWith(".safetensors"))) {
      // A Qwen3-TTS folder is a voice model or nothing (one still downloading), never a vLLM model.
      const model = folderModel(dir, () => (readJson(join(dir, "config.json"))?.model_type === "qwen3_tts" ? qwenTtsModel(root, dir, entries) : vllmModel(root, dir, entries, drafts)));
      if (model) found.push(model);
      return;
    }
    for (const e of entries.sort()) {
      report?.seen();
      const path = join(dir, e);
      let st;
      try {
        st = lstatSync(path);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(path, depth + 1);
      else if ((st.isFile() || (st.isSymbolicLink() && existsSync(path) && statSync(path).isFile())) && e.endsWith(".gguf") && !isCompanion(relative(root, path).split("\\").join("/"))) {
        const shard = e.match(SHARD);
        if (shard && shard[1] !== "00001") continue;
        // Split GGUF: only once every part is here.
        if (shard && partsOf(e, entries).length < Number(shard[2])) continue;
        try {
          const model = ggufModel(root, path, entries, tokens, resolve, adapters);
          if (model) found.push(model);
        } catch {}
      } else if (st.isFile() && WHISPER_FILE.test(e)) {
        try {
          const model = whisperModel(root, path);
          if (model) found.push(model);
        } catch {}
      }
    }
  };
  walk(root, 0);
  if (!sharedDrafts) pairDrafts(found, drafts, resolve);
  const koharu = koharuModel(root);
  if (koharu) found.push(koharu);
  return found;
}
