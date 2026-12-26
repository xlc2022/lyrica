import { isIP } from "node:net";
import { type CallContext, type Pool, type PresetScope, type Task, TASKS, type ThinkingLevel, type Voice } from "../types/index.ts";
import { addressesOutside, type DiscoveredModel, type ModelIdentity, type ModelPrice } from "./http.ts";
import { hostOrigin } from "./host.ts";
import { CLAUDE_CONSOLE_URL } from "./claude-console.ts";
import type { Use } from "./refs.ts";

/**
 * Whether a model ID names a transcription model (OpenAI's gpt-transcribe,
 * gpt-4o-transcribe and whisper-1, Groq's whisper-large-v3): a plain
 * endpoint's list says nothing of what a model does, so the name marks it
 * for Dictation. A model host reports its own.
 */
export const namesTranscriber = (modelId: string): boolean => /transcribe|whisper/i.test(modelId);

/** An endpoint unreachable this long is stale; a model missing this long is gone. */
export const STALE_DAYS = 14;
export const GONE_DAYS = 30;
/** How long a gone shared model stays before it is removed, even while lists name it. */
export const SHARED_GONE_DAYS = 7;
export const DAY = 86_400_000;
/** How long a probe or a failed call counts for in the health cache. */
export const HEALTH_MS = 30_000;
/** How long a cloud endpoint's last answer stands on the Models page, so the shell's 30 s poll probes its provider at most every 90 s. Local endpoints keep `HEALTH_MS`. */
export const CLOUD_PAGE_PROBE_MS = 90_000;
/** How long the router waits for a probe before trying the next model. */
export const PROBE_MS = 2_000;
/** Call records kept per user: every one from the last `CALLS_DAYS` days, never fewer than the latest `CALLS_KEPT`, never more than `CALLS_MAX`. */
export const CALLS_DAYS = 31;
export const CALLS_KEPT = 500;
export const CALLS_MAX = 20_000;

export interface Endpoint {
  /** Permanent. */
  id: string;
  /** A label that can change. */
  name: string;
  kind: "cloud" | "local";
  /** A plain OpenAI-compatible server, a paired model host, or a subscription plan (ChatGPT, Codex, Grok or Claude) signed in with its provider. */
  api: "openai-compatible" | "claude-console" | "host" | PlanKind;
  /** For a host, its first address's `/v1`. */
  baseUrl: string;
  apiKey?: string;
  /** Claude Console's key never leaves its native transport; the catalog carries only display facts. */
  consoleKey?: { last4?: string };
  shared: boolean;
  /** A host's addresses, tried in order. */
  addresses?: string[];
  /** A host's pinned key fingerprint. */
  fingerprint?: string;
  /** A local endpoint served over plain HTTP outside this machine and the tailnet. */
  unencrypted: boolean;
  /** When it stopped answering, while it doesn't. */
  downSince?: string;
  /** Unreachable for STALE_DAYS. Fallbacks skip it. */
  stale: boolean;
  /** A plan whose sign-in lapsed (its refresh was refused). Fallbacks skip it until it signs in again. */
  signedOut?: boolean;
  /** When a plain endpoint or plan was paused by hand. Fallbacks skip it until it is resumed; a host pauses itself instead. */
  pausedAt?: string;
}

/**
 * The subscription plans a user can sign in with (docs/models.md, "Subscription plans"): ChatGPT through Sign in with ChatGPT
 * or the Codex CLI's own login, Grok, and Claude through Claude Code's own login, which only Claude Code holds.
 */
export const PLAN_KINDS = ["chatgpt", "codex", "grok", "claude"] as const;
export type PlanKind = (typeof PLAN_KINDS)[number];
export const isPlan = (api: string | undefined): api is PlanKind => (PLAN_KINDS as readonly string[]).includes(api ?? "");
/** Where each plan's calls go: its provider's Responses API, with the plan's own token; Claude's go through Claude Code, which reaches Anthropic's API itself. */
export const PLAN_URLS: Record<PlanKind, string> = { chatgpt: "https://api.openai.com/v1", codex: "https://chatgpt.com/backend-api", grok: "https://api.x.ai/v1", claude: "https://api.anthropic.com" };
export const PLAN_NAMES: Record<PlanKind, string> = { chatgpt: "ChatGPT", codex: "Codex", grok: "Grok", claude: "Claude" };
export const PLAN_APIS = PLAN_KINDS.map((k) => `'${k}'`).join(", ");
/** The user.db setting key, before the endpoint's ID, of a Claude plan's plain prompt option. */
export const PLAIN_PROMPT = "claude.plain:";

/** A plan's sign-in, as Pi's sign-in returns it (access, refresh, expires; for ChatGPT clientId and scopes, for Codex accountId). */
export type PlanCredential = { access: string; refresh: string; expires: number } & Record<string, unknown>;
/**
 * What a Claude plan keeps in place of a sign-in: only that Claude Code said it is signed in, and the account it named.
 * Claude Code holds the credential itself, in the user's own folder (Workspace.claudePlanDirs); Lyrica never reads or stores it.
 */
export type ClaudeSignedIn = { claude: true; email?: string };

/** What a model can do. Discovered where the endpoint says, else set by hand. */
export interface Capabilities {
  /** The host accepts ablate on individual chat requests. */
  ablate?: boolean;
  /** A DSpark drafter may need calibration before the first answer. */
  dspark?: boolean;
  contextWindow?: number;
  tools?: boolean;
  vision?: boolean;
  embedding?: boolean;
  /** Judges whether a memory is about a message (Reranking): a Qwen3-Reranker. */
  rerank?: boolean;
  image?: boolean;
  edit?: boolean;
  upscale?: boolean;
  /** Makes a clip from a prompt (a host's video recipe). */
  video?: boolean;
  /** Makes a clip from a first frame. */
  animate?: boolean;
  /** Moves an image's subject as the person in a driving clip moves (SCAIL-2). */
  motion?: boolean;
  /** Edits a clip as an instruction says, keeping its motion, timing and sound (MiniMax H3's VFX Edit). */
  videoEdit?: boolean;
  /** Image create tiers; absent means both. Stored in hand JSON for cloud models. */
  useFor?: "fast" | "quality" | "both";
  /** The thinking levels it offers, besides off. */
  reasoning?: Exclude<ThinkingLevel, "off">[];
  /** Speech to text (Dictation). */
  transcribe?: boolean;
  /** Text to speech (Read aloud), with its voices and the language each speaks; `instruct` when each request may ask for a tone. */
  speak?: { voices: Voice[]; instruct?: true };
  /** Reads the text in a picture and letters a translation back in (a model host's Headless Koharu): a translation pipeline. */
  translates?: boolean;
}
/** What a host recipe can be asked to do (host/API.md "Recipes"). */
export const RECIPE_ACTIONS = ["create", "edit", "upscale", "video", "animate", "motion", "edit_video"];

export const CAPABILITIES = ["contextWindow", "tools", "vision", "embedding", "rerank", "image", "edit", "upscale", "video", "animate", "motion", "videoEdit", "reasoning", "transcribe", "speak", "translates", "useFor"] as const satisfies readonly (keyof Capabilities)[];

/** One model on one endpoint, with a permanent ID. */
export interface Offering extends Capabilities {
  /** A shared label. Requests always use modelId. */
  displayName?: string;
  id: string;
  endpointId: string;
  /** The endpoint's own model ID, sent in requests. */
  modelId: string;
  /** Added by hand rather than discovered. */
  manual: boolean;
  /** listed; missing (the endpoint stopped listing it); gone (missing for GONE_DAYS, so fallbacks skip it). */
  status: "listed" | "missing" | "gone";
  missingSince?: string;
  /** Switched off in its endpoint's model list: nothing else in Lyrica sees it. */
  disabled?: true;
  /** The file's SHA-256, where a host reports it. */
  digest?: string;
  /** What a host read from the file or its model card. */
  identity?: ModelIdentity;
  /** The host downloaded it itself, so it can be deleted. */
  downloaded?: boolean;
  size?: number;
  /** An image model's name: a host's confirmed recipe, or a ChatGPT plan's image tool. */
  recipe?: string;
  /** A host recipe that edits says whether its edits take a mask; false skips it for a masked edit. */
  mask?: boolean;
  /** A host video recipe that adds to a clip, and chains clips into a video past its longest clip. */
  extend?: boolean;
  /** A host upscale recipe that upscales whole clips too (SeedVR2's `upscale_video`). */
  upscalesClips?: boolean;
  /** A host video recipe's longest video in seconds (host/API.md, "Recipes"); a longer request is skipped. */
  longestSeconds?: number;
  /** A host video recipe renders sound with the picture (its listing's `video.audio`). */
  sound?: boolean;
  /** A host recipe says how many reference images it takes; fewer than a call sends skips it. */
  references?: number;
  /** A host recipe's LoRA files it takes for one call; a call naming a LoRA it lacks skips it. */
  loras?: string[];
  /** A host chat model's LoRA adapters, loaded with it, with the strength each has unless a thread sets another. */
  chatLoras?: { file: string; strength: number }[];
  /** "Not this model": kept out of the entry its name would put it in. */
  separate?: boolean;
  /** A host's chat template writes `<think>` itself, so a reply can start mid-thought. */
  opensThinking?: boolean;
  /** Its server says it can't turn thinking off (LM Studio, OpenRouter), so it thinks at mandatoryThinking when asked for off. */
  alwaysThinks?: boolean;
  /** The model's own word for each level, where a host read them from its chat template (GLM-5.3: high for medium, max for high). */
  levelNames?: Partial<Record<"low" | "medium" | "high", string>>;
  /** An LM Studio model, as last discovered: the `models` tool may load it again with another context. */
  lmStudio?: boolean;
  /** A plain llama-server described it on /props: its one thinking level is the chat template's switch. */
  llamaServer?: boolean;
  /** The server a model host runs it on, where the host says: llama.cpp or vLLM. */
  server?: "llama.cpp" | "vllm";
  /** Maya or Strata, where the host runs one in llama.cpp's place: it takes llama.cpp's calls, except `id_slot`. */
  engine?: "maya" | "strata";
  /** Requests its server runs at once, sharing one context cache (LM Studio's `parallel`), when the server says. */
  parallel?: number;
  /** What it costs, where its server says (OpenRouter). */
  price?: ModelPrice;
  /** The day its server stops offering it, where the server says (OpenRouter). */
  retiresAt?: string;
  /** The longest reply it gives, in tokens, where the server says (OpenRouter). */
  maxOutput?: number;
  anthropicAdaptive?: true;
}

/** One model in the text library, with its copies on every endpoint. */
export interface LibraryEntry {
  key: string;
  name: string;
  /** Original group name while a copy supplies the title. */
  defaultName?: string;
  /** For a finetune, merge or adapter (or a copy flagged as maybe one): the model it derives from. */
  base?: { key: string; name: string };
  starred: boolean;
  copies: {
    offeringId: string; label: string;
    /** The file under the models folder, or the endpoint's model ID. */
    rawName: string;
    displayName?: string;
    endpointId: string; endpointName: string; kind: "cloud" | "local"; shared: boolean;
    status: Offering["status"];
    /** Lyrica downloaded it, so it can be deleted. */
    downloaded: boolean;
    capabilities: Capabilities;
    ablate?: boolean;
    flagged?: string;
    size?: number;
    /** Its median speeds over the user's last twenty measured calls to it. */
    speed?: { tokPerSec?: number; promptTokPerSec?: number };
  }[];
}

/** Host management paths passed through (host/API.md). */
/** A host model's serving settings as the host reports them (host/API.md). */
export interface ServingEntry {
  model: string;
  /** Maya or Strata, where one serves it in llama.cpp's place. */
  engine?: "maya" | "strata";
  /** The GPUs Strata can use here: it runs a model on one of them. Absent for other servers. */
  gpus?: number[];
  /** Strata's Vision when nobody has set it: on where its GPU has room to read the pictures. Absent for other servers. */
  visionDefault?: boolean;
  settings: Record<string, unknown>;
  contextLength: number;
  /** The trained length times the stretch; null when the host couldn't read the trained length. */
  maxContextLength: number | null;
  trainedContextLength: number | null;
  /** The KV cache at the served context, by the host's estimate. */
  kvBytes: number | null;
  /** What it would keep in the host's system RAM, not fitting the GPUs. */
  ramBytes: number;
  /** What keeping a per-layer embedding table over 4 GiB in RAM takes (the table and the input embeddings); absent for a model without one. */
  layerTableBytes?: number;
  recommended: Recommended | null;
  /** vLLM's stretch is untested (vllm#58870). */
  stretchUntested: boolean;
  /** A vision projector, and an MTP or DFlash file or the model's own MTP layers, that settings can turn off. */
  extras?: { vision: boolean; mtp: "file" | "dflash" | "built-in" | null; draftTokens?: number; dspark?: boolean };
  calibration?: { state: "calibrating" | "failed" } | { state: "complete"; enabled: boolean; withDraft: number; withoutDraft: number };
  /**
   * A GGUF chat model's companions: the projector it loads (picked in its
   * settings' `mmproj`, or matched by name), the one its name matches, every
   * projector on the host to pick from (its own folders first), and the
   * repository it was downloaded from, where a missing projector, MTP or DFlash file
   * can be found.
   */
  projector?: string | null;
  matchedProjector?: string | null;
  projectors?: { path: string; size: number }[];
  origin?: { source: "huggingface" | "modelscope"; repo: string; revision: string | null } | null;
}

/** What a model's card recommends for its context (DESIGN, "Model settings"). */
export interface Recommended {
  native: number | null;
  stretched?: number;
  factor?: number;
  originalContext?: number;
  source: { hub: "huggingface" | "modelscope"; repo: string; revision: string; at: string };
}

/** A host's custom workflow routes, and a recipe's workflow (host/API.md, "Custom workflows"): a change to one changes its recipes, so discovery runs after. */
/** The most of a file lyricad holds at once while carrying it between hosts: one piece. */
export const CARRY_PIECE = 32 * 1024 * 1024;
// Removing a model unloads it first, and a model server can take a while to stop. Keep ordinary management calls short.
export const DELETE_TIMEOUT = 5 * 60_000;
// Maya can spend up to an hour loading and calibrating DSpark. Wait for the host's answer.
export const LOAD_TIMEOUT = 65 * 60_000;
export const WORKFLOWS = /^\/host\/v1\/(workflows(\/(import|copy|nodes|custom-[0-9a-f]{8}(\/revisions(\/\d{1,6}(\/restore)?)?)?))?|recipes\/[0-9a-f-]{36}\/workflow)$/;
export const MANAGE = [/^\/host\/v1\/models\/(load|unload|pin|reload)$/, /^\/host\/v1\/gpus\/\d+$/, /^\/host\/v1\/memory$/, /^\/host\/v1\/scan$/, /^\/host\/v1\/usage$/, /^\/host\/v1\/starters\/headless-koharu$/, WORKFLOWS];

/** Exactly one of endpoint and offering is set: it is what Remove deletes. */
export interface CleanupItem {
  /** A stale endpoint; its uses are those of all its models. */
  endpoint?: Endpoint;
  offering?: Offering;
  label: string;
  /** Where the asking user's own lists use it. */
  usedIn: Use[];
  /** How many other users' lists name it (shared only). */
  otherUsers: number;
  /** The same model on another endpoint of the same kind, for Replace with… */
  suggestion?: { offeringId: string; label: string };
}

/**
 * What a call needs from a model: tools, room for the conversation, or an image create tier.
 * `first`: models asked for by name, tried before the list for this one call (`namedImageModels`).
 * `after`: models tried after the list for this one call, unless Fallback is off (`referenceModels`).
 * `sampling`: the call sets its own steps, CFG, seed or other `JobSettings`, which only a model host takes.
 */
export interface Need { tools?: boolean; tokens?: number; imageTier?: "fast" | "quality"; imageMask?: boolean; imageReferences?: number; animate?: boolean; motion?: boolean; videoEdit?: boolean; extend?: boolean; clip?: boolean; seconds?: number; first?: string[]; after?: string[]; loras?: string[]; sampling?: boolean;
  /** Only the `first` models: a call that must reach one host (a scan only it holds). */
  only?: boolean }
/** `evenIfDown`: ignore what failed lately, a machine or one model on it (stale still counts). `except`: endpoints to treat as down; `exceptModels`: offerings. */
export interface ResolveOptions { evenIfDown?: boolean; except?: ReadonlySet<string>; exceptModels?: ReadonlySet<string> }

/** The model chosen for a call, and why earlier ones in the list were passed over. */
export interface Resolution {
  ref: { offeringId: string };
  endpoint: Endpoint;
  offering: Offering;
  label: string;
  /** The preset this call was chosen from, or "Custom" for a column's own table. */
  profile: string;
  source: "thread" | "preset" | "column";
  /** Earlier models in the list that were skipped, with the reason. */
  skipped: { label: string; reason: string }[];
  /**
   * The skipped ones that could have answered: their machine was away, a call to
   * them failed, Free models only ruled them out, or they were asked for by name.
   * Not those that don't do this kind of call. Optional for hand-made resolutions.
   */
  passedOver?: { label: string; reason: string }[];
  /** Models after this one in the list that could still be tried. */
  remaining: number;
  /** A free model earlier in the list (local, or priced free) that was skipped, when this one costs money. */
  paidAfter?: { label: string; reason: string };
}

export interface CallRecord {
  at: string;
  pool: Pool;
  threadId: string;
  task: Task;
  offeringId: string;
  /** Kept with the ID, so history reads correctly after the model is gone. */
  label: string;
  displayName?: string;
  endpointName: string;
  kind: "cloud" | "local";
  /** Why the first model in the list didn't answer, when it didn't. */
  fallback?: string;
  /** Such as a model that couldn't think at the level asked for. */
  note?: string;
  /** How the turn went, once it ended: counts and times only. */
  pace?: Pace;
  /** A speech call's seconds of audio, heard or spoken. */
  audioSeconds?: number;
  /** An image or video call's sampling on its host, once it ended: times and counts only. */
  sampling?: CallSampling;
  /** How many images (or clips) an image or video call made, where it recorded the count. */
  images?: number;
  /** An image upscale that took a clip, so it counts in clips. */
  clip?: true;
}

/**
 * What a host measured of an image or video call: how long its samplers ran (`ms`), their `steps` in all, how many
 * images (or clips) the call made and the first one's `pixels`. The chat's seconds per image are `ms / images`.
 */
export interface CallSampling { ms: number; steps: number; images: number; pixels?: number }

/**
 * One turn's measurements. `promptTokens` is the last request's whole prompt
 * (the context used); `processed` is the prompt tokens the server actually
 * read (not from its cache), over every request in the turn; `ttftMs` is the
 * time to the first token, summed over those requests, and `genMs` the time
 * from there to the end; `outputTokens` is everything written.
 */
export interface Pace {
  promptTokens: number;
  /** Every request read, including cached reads; absent on older records. */
  readTokens?: number;
  outputTokens: number;
  window: number;
  ttftMs: number;
  genMs: number;
  processed: number;
  /** Output tokens per second of generation. */
  tokPerSec?: number;
  /** Prompt tokens read per second, before the first token. */
  promptTokPerSec?: number;
}

/** Speeds from a turn's counts and times; absent where a time is too short to mean anything. */
export function speeds(p: Omit<Pace, "tokPerSec" | "promptTokPerSec">): Pace {
  const rate = (n: number, ms: number) => (ms >= 50 && n > 0 ? Math.round((n / ms) * 10_000) / 10 : undefined);
  const tok = rate(p.outputTokens, p.genMs);
  const prompt = rate(p.processed, p.ttftMs);
  return { ...p, ...(tok !== undefined ? { tokPerSec: tok } : {}), ...(prompt !== undefined ? { promptTokPerSec: prompt } : {}) };
}

/**
 * One thread's tokens on one model: `input` and `output` split `tokens` where known; `gpuMs` for local models only.
 * `cached` of `measured` input tokens were read from the server's cache, over the call records still kept that measured it.
 */
export interface UsageRow { threadId: string; label: string; kind?: "local" | "cloud"; tokens: number; input: number; output: number; gpuMs?: number; cached?: number; measured?: number }

/** An endpoint's call count, and its recent speeds when it has measured turns (Models.endpointUses). */
export interface EndpointUse { endpointId: string; calls: number; tokPerSec?: number; promptTokPerSec?: number; speedCalls?: number }
/** How many of an endpoint's latest measured turns its recent speed averages over, and how far back they may reach. */
export const SPEED_CALLS = 10;
export const SPEED_WINDOW_MS = 24 * 60 * 60 * 1000;

/** Private and local-only threads may use local endpoints only. */
export const isRestricted = (ctx: Pick<CallContext, "pool" | "localOnly">): boolean => ctx.pool === "private" || ctx.localOnly;

export function checkTask(task: string): Task {
  if (!(TASKS as readonly string[]).includes(task)) throw new Error(`unknown task ${task}; tasks are ${TASKS.join(", ")}`);
  return task as Task;
}

/** What a task needs: text models, embeddings, images or speech. `same` stays within one. */
export const capability = (t: Task) => (t === "embedding" ? "embedding" : t === "rerank" ? "rerank" : t === "vision" ? "vision" : t === "image.create" || t === "image.fast" ? "image" : t === "image.edit" ? "edit" : t === "image.translate" ? "translates" : t === "image.upscale" ? "upscale"
  : t === "video" ? "video" : t === "speech.transcribe" ? "transcribe" : t === "speech.speak" ? "speak" : "text");
/** The list a create of a tier goes down: Fast images, or Quality images when quality is asked for. */
export const createTask = (tier: "fast" | "quality" | undefined): Task => (tier === "quality" ? "image.create" : "image.fast");
/** An image call's list: a create's tier picks Fast or Quality images; edit and upscale have one each. */
export const imageTask = (action: "create" | "edit" | "translate" | "upscale", tier?: "fast" | "quality"): Task => (action === "create" ? createTask(tier) : `image.${action}`);
/** Whether a task makes new images: either create list. */
export const creates = (t: Task) => t === "image.create" || t === "image.fast";
/** Tasks with no list of their own follow chat, except these. */
export const OWN_LIST_ONLY: readonly Task[] = ["embedding", "rerank", "vision", "image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak"];
/** A new preset starts with these following other tasks. */
export const NEW_PRESET: Partial<Record<Task, { same: Task }>> = {
  title: { same: "subagent.cheap" }, compaction: { same: "subagent.cheap" }, watching: { same: "subagent.cheap" },
  "sleep.tidy": { same: "subagent.strong" }, "sleep.dream": { same: "subagent.strong" }, "sleep.wake": { same: "subagent.strong" },
};


export const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/i;
/** A primary language tag: "en", "zh", "yue". */
export const LANGUAGE = /^[a-zA-Z]{2,3}$/;
export const SHARED = "shared.";

/** Loopback or the tailnet, by the URL's host alone. */
function nearby(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost") || h.endsWith(".ts.net")) return true;
  if (isIP(h) === 4) {
    const [a, b] = h.split(".").map(Number) as [number, number];
    return a === 127 || (a === 100 && b >= 64 && b < 128);
  }
  return isIP(h) === 6 && (h === "::1" || /^fd7a:115c:a1e0:/.test(h));
}

export async function localWarning(ep: Endpoint): Promise<string | undefined> {
  const urls = ep.api === "host" ? (ep.addresses ?? []).map(hostOrigin) : [ep.baseUrl];
  const warnings: string[] = [];
  for (const url of urls) {
    const host = new URL(url).hostname;
    try {
      // A resolver that never answers is no answer.
      const outside = await Promise.race([addressesOutside(url), new Promise<never>((_, reject) => setTimeout(() => reject(new Error("timeout")), 5000).unref())]);
      if (outside.length) warnings.push(`${host} resolves to ${outside.join(", ")}`);
    } catch {
      warnings.push(`${host} doesn't resolve`);
    }
  }
  return warnings.length ? `${ep.name} is declared local, but ${warnings.join(", and ")}, outside loopback, private and tailnet addresses` : undefined;
}

export interface EndpointRow { id: string; name: string; kind: "cloud" | "local"; api: string; base_url: string; api_key: string | null; down_since: string | null; addresses: string | null; pin: string | null; paused_at: string | null }
export interface OfferingRow { id: string; endpoint: string; model: string; found: string; hand: string; manual: number; missing_since: string | null }
export interface PresetRow { id: string; name: string; scope: PresetScope; builtin: "local" | "cloud" | null; entries: string; updated_at: string }

export const toEndpoint = (r: EndpointRow, shared: boolean, now = Date.now()): Endpoint => {
  const native = r.api === "claude-console";
  const baseUrl = native ? CLAUDE_CONSOLE_URL : r.base_url;
  const kind = native ? "cloud" : r.kind;
  const plan = isPlan(r.api);
  return {
    id: r.id, name: r.name, kind, api: isPlan(r.api) || r.api === "host" || r.api === "claude-console" ? r.api : "openai-compatible", baseUrl, shared,
    // Plans read sign-in through planCredential; Console keys are read only for native requests.
    ...(r.api_key && !plan && !native ? { apiKey: r.api_key } : {}),
    ...(r.api_key && native ? { consoleKey: r.api_key.length > 4 ? { last4: r.api_key.slice(-4) } : {} } : {}),
    ...(plan && !r.api_key ? { signedOut: true } : {}),
    ...(r.api === "host" ? { addresses: JSON.parse(r.addresses ?? "[]") as string[], fingerprint: r.pin ?? "" } : {}),
    unencrypted: kind === "local" && new URL(baseUrl).protocol === "http:" && !nearby(new URL(baseUrl).hostname),
    ...(r.down_since ? { downSince: r.down_since } : {}),
    stale: !!r.down_since && now - Date.parse(r.down_since) >= STALE_DAYS * DAY,
    ...(r.paused_at ? { pausedAt: r.paused_at } : {}),
  };
};
export const toOffering = (r: OfferingRow, now = Date.now()): Offering => {
  const found = JSON.parse(r.found) as { servedContext?: number };
  const caps: Capabilities & { displayName?: string; digest?: string; identity?: ModelIdentity; downloaded?: boolean; size?: number; recipe?: string; mask?: boolean; references?: number; loras?: string[]; extend?: boolean; upscalesClips?: boolean; longestSeconds?: number; sound?: boolean; useFor?: Offering["useFor"]; chatLoras?: Offering["chatLoras"]; separate?: boolean; servedContext?: number; servedParallel?: number; opensThinking?: boolean; alwaysThinks?: boolean; levelNames?: Offering["levelNames"]; lmStudio?: boolean; llamaServer?: boolean; server?: string; engine?: string; price?: ModelPrice; retiresAt?: string; maxOutput?: number; anthropicAdaptive?: true; disabled?: boolean } = { ...found, ...JSON.parse(r.hand) };
  // A host's serving settings decide its context window, over one set by hand and one discovered.
  const served = found.servedContext;
  if (served) caps.contextWindow = served;
  const gone = !!r.missing_since && now - Date.parse(r.missing_since) >= GONE_DAYS * DAY;
  return {
    id: r.id, endpointId: r.endpoint, modelId: r.model, manual: r.manual === 1,
    ...Object.fromEntries(CAPABILITIES.filter((k) => caps[k] !== undefined).map((k) => [k, caps[k]])),
    status: gone ? "gone" : r.missing_since ? "missing" : "listed",
    ...(r.missing_since ? { missingSince: r.missing_since } : {}),
    ...(caps.disabled === true ? { disabled: true as const } : {}),
    ...(caps.displayName ? { displayName: caps.displayName } : {}),
    ...(typeof caps.digest === "string" ? { digest: caps.digest } : {}),
    ...(caps.identity ? { identity: caps.identity } : {}),
    ...(caps.downloaded !== undefined ? { downloaded: caps.downloaded } : {}),
    ...(caps.size ? { size: caps.size } : {}),
    ...(caps.recipe ? { recipe: caps.recipe, useFor: caps.useFor ?? "both" } : {}),
    ...(caps.mask !== undefined ? { mask: caps.mask } : {}),
    ...(caps.extend ? { extend: true } : {}),
    ...(caps.upscalesClips ? { upscalesClips: true } : {}),
    ...(typeof caps.longestSeconds === "number" ? { longestSeconds: caps.longestSeconds } : {}),
    ...(caps.sound ? { sound: true } : {}),
    ...(typeof caps.references === "number" ? { references: caps.references } : {}),
    ...(Array.isArray(caps.loras) && caps.loras.length ? { loras: caps.loras.filter((f): f is string => typeof f === "string") } : {}),
    ...(Array.isArray(caps.chatLoras) && caps.chatLoras.length ? { chatLoras: caps.chatLoras } : {}),
    ...(caps.separate ? { separate: true } : {}),
    ...(caps.dspark === true ? { dspark: true } : {}),
    ...(caps.ablate === true ? { ablate: true } : {}),
    ...(caps.opensThinking ? { opensThinking: true } : {}),
    ...(caps.alwaysThinks ? { alwaysThinks: true } : {}),
    ...(caps.levelNames ? { levelNames: caps.levelNames } : {}),
    ...(caps.lmStudio ? { lmStudio: true } : {}),
    ...(caps.llamaServer ? { llamaServer: true } : {}),
    ...(caps.server === "llama.cpp" || caps.server === "vllm" ? { server: caps.server } : {}),
    ...(caps.engine === "maya" || caps.engine === "strata" ? { engine: caps.engine } : {}),
    ...(caps.servedParallel ? { parallel: caps.servedParallel } : {}),
    ...(caps.price ? { price: caps.price } : {}),
    ...(caps.retiresAt ? { retiresAt: caps.retiresAt } : {}),
    ...(caps.maxOutput ? { maxOutput: caps.maxOutput } : {}),
    ...(caps.anthropicAdaptive ? { anthropicAdaptive: true as const } : {}),
  };
};
export const factsOf = (m: DiscoveredModel): Capabilities => {
  const { modelId: _m, ...caps } = m;
  return Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined));
};

/** Every endpoint and offering one user can see, read once. */
export interface Catalog {
  endpoints: Map<string, Endpoint>;
  /** The models the rest of Lyrica sees: never a disabled one. */
  offerings: Map<string, Offering>;
  /** The models switched off in their endpoint's list, seen only there. */
  disabled: Map<string, Offering>;
}

/** Tasks a hand-set switch can take away from a model, and the capability each needs. */
export const DROPPABLE: [Task, (o: Offering) => boolean][] = [
  ["image.fast", (o) => !!o.image], ["image.create", (o) => !!o.image], ["image.edit", (o) => !!o.edit], ["image.translate", (o) => !!o.translates], ["image.upscale", (o) => !!o.upscale], ["speech.transcribe", (o) => !!o.transcribe],
];
/** The human-readable name, never the routing key. */
export const modelName = (o: { modelId: string; recipe?: string; displayName?: string }) => o.recipe ?? o.displayName ?? o.modelId;

/** Console bills the workspace even though its Models API does not list rates. */
export const knownPaid = (ep: Endpoint, o: Offering): boolean => ep.api === "claude-console" || (!!o.price && !o.price.free);
export const labelOf = (ep: Endpoint, o: Offering) => `${ep.shared ? SHARED : ""}${ep.name}/${modelName(o)}`;
/** The stable label for counts and history, independent of a display-name edit. */
export const originalLabel = (ep: Endpoint, o: Offering) => labelOf(ep, { ...o, displayName: undefined });
