import { CLOUD_IMAGE_PROVIDERS, imageAt, PLAN_IMAGE, PLAN_IMAGE_MODEL, setsJob, validateImageRequest, type ImageInput, type ImageRequest, type GeneratedImage, type Sampling, type AppliedLora } from "./images.ts";
export { CLOUD_IMAGE_PROVIDERS, COLOR_MATCH, ImagesCut, JOB_SETTINGS, MAX_IMAGE_COUNT, MAX_SEED, MAX_UPSCALE_SEED, PLAN_IMAGE_MODEL, ratioSize, type JobSettings, type ImageRequest, type GeneratedImage, type ImageInput, type Sampling, type AppliedLora } from "./images.ts";
import { upscaleVideoAt, validateVideoRequest, validateVideoUpscale, videoAt, type GeneratedVideo, type VideoRequest, type VideoUpscaleRequest } from "./videos.ts";
import { loraFiles, loraName, type LoraAsk } from "./loras.ts";
export { isMp4, LONGEST_VIDEO_SECONDS, type GeneratedVideo, type VideoRequest, type VideoUpscaleRequest } from "./videos.ts";
export { loraFiles, loraName, matchLora, MAX_LORAS, type LoraAsk } from "./loras.ts";
export { type JobProgress, type JobStage, withProgress } from "./progress.ts";
import type { JobProgress } from "./progress.ts";
export { CODEX_DISABLED, codexImage, codexSignedIn, codexSignIn, codexSignOut, type CodexBox, type CodexSignIn } from "./codex.ts";
import { randomUUID } from "node:crypto";
import { isIP } from "node:net";
import type { Db } from "../db.ts";
import type { Keyring } from "../keyring.ts";
import { checkLoras, DEFAULT_THINKING, TASK_NAMES, TASKS, THINKING_LEVELS, type CallContext, type ThreadLoras, type Column, type ModelRef, type Pool, type PresetScope, type Task, type ThinkingLevel } from "../types.ts";

/** A thread's own LoRA strengths, in the user's settings: `thread.loras.<thread>`. */
const LORAS_KEY = "thread.loras.";
import { selfName } from "../persona.ts";
import { Forbidden, type User, type Users } from "../users.ts";
import { addressesOutside, discoverModels, llamaServerModel, type LlamaServerModel, modelDefaults, lmStudioLoad, lmStudioModel, lmStudioModels, probeUrl, type DiscoveredModel, type ModelDefaults, type ModelIdentity, type ModelPrice } from "./http.ts";
import { hostError, hostFetch, HostRefused, hostOrigin, listIn, lyricaIdentity, pair } from "./host.ts";
import { baseName } from "./identity.ts";
import { copyIdentity } from "./library.ts";
import { acceptedSettings, ANSWER_SETTINGS, checkSettings, DEFAULT_CONTEXT, type AnswerSettings, type SettingSource } from "./settings.ts";
import { checkClaudeConsoleKey, CLAUDE_CONSOLE_URL, claudeMessagesFetch, discoverClaudeConsole, probeClaudeConsole } from "./claude-console.ts";
// The endpoint's key is read here, so a key this release cannot send is refused before any request goes out.
import { collectRefs, isList, mapMembers, moveSettings, refId, rewrite, type Entry, type Use } from "./refs.ts";
import type { Named } from "./match.ts";
import { addNotice, NOTICE } from "./schema.ts";
import { MAX_CLIP_BYTES, MAX_CLIP_SECONDS, MAX_SPEAK_CHARS, speakAt, transcribeAt, wavSeconds, type SpeechTarget } from "./speech.ts";
import { embedAt, queryText } from "./embed.ts";
import { rerankAt } from "./rerank.ts";
import { letterAt, readAt, type LetterLine, type Lettered, type PictureKind, type ReadLine } from "./koharu.ts";

export type SpeechTask = "speech.transcribe" | "speech.speak";

export { addressesOutside, discoverModels, inOwnNetwork, openRouterPrice, openRouterReasoning, probeUrl, type DiscoveredModel, type ModelDefaults, type ModelIdentity, type ModelPrice } from "./http.ts";
export { baseName } from "./identity.ts";
export { acceptedSettings, ANSWER_SETTINGS, payloadFields, replyCap, DEFAULT_CONTEXT, type AnswerSettings, type SettingSource } from "./settings.ts";
export { fingerprint, HostIdentityChanged, HostRefused, hostOrigin, normaliseCode, PairingFailed, pairingProofs } from "./host.ts";
export { useTailnetProxy } from "./tailnet.ts";
export { refId, type Entry, type Use } from "./refs.ts";
export { claudeAlias, claudePlanModel, isClaudeModel, matchModel, meansClaude, namedOutright, sameModelName, singledOut, unmatched, type ClaudeAlias, type Match, type Named } from "./match.ts";
export { MAX_CLIP_BYTES, MAX_CLIP_SECONDS, MAX_SPEAK_CHARS, pcmSeconds, SPEECH_CONTENT_TYPE, SPEECH_FORMAT, wavData, wavSeconds } from "./speech.ts";
export { EMBED_BATCH, queryText, type EmbedTarget } from "./embed.ts";
export { RERANK_BATCH } from "./rerank.ts";
export { LINE_SIZES, MAX_LETTER_CHARS, MAX_READ_LINES, PICTURE_KINDS, type LetterLine, type Lettered, type LineFit, type PictureKind, type ReadLine } from "./koharu.ts";

/** A cloud model was asked for where only local models are allowed. Nothing falls back. */
export class CloudModelForbidden extends Error {}
/** No usable model is set for a task, or the one set no longer exists. */
export class NoModel extends Error {}
/**
 * The model a turn would run on is a plan at its usage limit, and the user
 * didn't choose to fall back: nothing is sent, and the turn waits for the reset (`until`).
 */
export class PlanWaiting extends Error {
  override readonly name = "PlanWaiting";
  constructor(readonly endpointId: string, readonly until: number) {
    super("the plan reached its usage limit; waiting for it to reset");
  }
}
/**
 * The model a turn would run on has no known context window (its server
 * doesn't report one and none was set by hand): nothing is sent, and the turn
 * waits for the user to set one. `canSet` is false on a shared endpoint for
 * someone who isn't an administrator.
 */
export class ContextUnknown extends Error {
  override readonly name = "ContextUnknown";
  constructor(readonly offeringId: string, readonly model: string, readonly canSet: boolean) {
    super(`${model}'s context window is unknown. ${canSet ? "Set it in Models." : "Ask an administrator to set it."}`);
  }
}
/**
 * Every model that could take a task's call is away (its machine down, paused
 * or stale) or failed to answer: nothing can answer now, though something may
 * once a machine is back. A NoModel, so whatever handles one handles this.
 * `tried` holds labels and reasons, never text.
 */
export class Offline extends NoModel {
  readonly code = "offline";
  override readonly name = "Offline";
  constructor(readonly task: Task, readonly tried: { label: string; reason: string }[]) {
    super(`no model for ${TASK_NAMES[task]} can be reached now${tried.length ? ` (${tried.map((t) => `${t.label}: ${t.reason}`).join("; ")})` : ""}`);
  }
}

// "terminated" is a reply cut off mid-stream when its connection dropped; the timeouts are a machine that stopped answering.
// Anchored: a provider's own error text that merely mentions connecting mustn't mark a healthy endpoint down.
const UNREACHABLE = /ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|ENOTFOUND|fetch failed|socket hang up|^Connection error\.?$|connect(ion)? (refused|reset|timed out|timeout)|^terminated$|other side closed|timed out|Timeout Error|UND_ERR_(HEADERS|BODY|CONNECT)_TIMEOUT/i;
/** A model host's answers that mean another model should answer for a while. */
const AWAY_CODES = new Set(["unreachable", "paused", "busy", "restarting", "unavailable", "unpaired", "identity_changed", "model_unavailable"]);

/**
 * Whether a failed call (or a reply's error message) means its machine couldn't
 * be reached or is away, so the next model should try, rather than that the
 * model refused this request.
 */
/**
 * Whether a model ID names a transcription model (OpenAI's gpt-transcribe,
 * gpt-4o-transcribe and whisper-1, Groq's whisper-large-v3): a plain
 * endpoint's list says nothing of what a model does, so the name marks it
 * for Dictation. A model host reports its own.
 */
export const namesTranscriber = (modelId: string): boolean => /transcribe|whisper/i.test(modelId);

export function isUnreachable(err: unknown): boolean {
  if (err instanceof HostRefused) return AWAY_CODES.has(err.code);
  if (typeof err === "string") return UNREACHABLE.test(err);
  const e = err as { name?: string; message?: string; code?: string; cause?: unknown } | undefined;
  if (!e) return false;
  if (e.name === "TimeoutError" || UNREACHABLE.test(e.message ?? "") || UNREACHABLE.test(e.code ?? "")) return true;
  return e.cause !== undefined && e.cause !== err && isUnreachable(e.cause);
}

/**
 * A plan's usage limit, as the provider reports it: it resets after hours,
 * not seconds. Only the provider's own codes count, or its own line for one
 * on a 429 or a stream's error, never any text that mentions a usage limit:
 * a refusal's body can echo what it was sent, and a false limit holds every
 * thread on the plan until its reset.
 *
 * A refusal that comes as a stream's `error` event loses its code on the way:
 * the OpenAI SDK throws only its message (Pi keeps none of the rest), and Pi
 * puts "Codex error: " before a Codex stream's. So OpenAI's own sentence for
 * the Subscription Sharing limit counts, at the message's start.
 */
export function isPlanLimit(message: string | undefined): boolean {
  const text = message ?? "";
  if (/subscription_sharing_\w*usage_limit_exceeded|\busage_limit_reached\b/i.test(text)) return true;
  const status = /\berror \((\d{3})\)|^(\d{3})\b/i.exec(text);
  if (status && (status[1] ?? status[2]) !== "429") return false;
  return /\bhit your (\w+ )?usage limit|^(error code \w+: |codex error: )?(the )?(usage limit (has been |was )?(reached|exceeded)|chatgpt user has reached their subscription sharing usage limit\b)/i.test(text);
}
/** How long a plan that reached its limit is skipped when it doesn't say when it resets: an hour, doubled each time it's still limited at the guess, up to six. */
const PLAN_LIMIT_MS = 60 * 60_000;
const PLAN_LIMIT_MAX_MS = 6 * PLAN_LIMIT_MS;
/** A refusal this soon after a guessed reset means the guess was early. */
const PLAN_LIMIT_AGAIN_MS = 15 * 60_000;
/** When a plan's limit resets, from its error (OpenAI's `resets_at` or `resets_in_seconds`, or Pi's "Try again in ~N min."); undefined when it doesn't say. */
export function planLimitReset(message: string | undefined, now = Date.now()): number | undefined {
  const text = message ?? "";
  const at = /"?resets_at"?\s*[:=]\s*(\d{9,})/.exec(text);
  if (at) return Number(at[1]) * 1000;
  const after = /"?resets_in_seconds"?\s*[:=]\s*(\d+)/.exec(text);
  if (after) return now + Number(after[1]) * 1000;
  const minutes = /try again in ~?(\d+)\s*min/i.exec(text);
  return minutes ? now + Number(minutes[1]) * 60_000 : undefined;
}

/** An endpoint unreachable this long is stale; a model missing this long is gone. */
export const STALE_DAYS = 14;
export const GONE_DAYS = 30;
/** How long a gone shared model stays before it is removed, even while lists name it. */
export const SHARED_GONE_DAYS = 7;
const DAY = 86_400_000;
/** How long a probe or a failed call counts for in the health cache. */
export const HEALTH_MS = 30_000;
/** How long a cloud endpoint's last answer stands on the Models page, so the shell's 30 s poll probes its provider at most every 90 s. Local endpoints keep `HEALTH_MS`. */
const CLOUD_PAGE_PROBE_MS = 90_000;
/** How long the router waits for a probe before trying the next model. */
const PROBE_MS = 2_000;
/** Call records kept per user: every one from the last `CALLS_DAYS` days, never fewer than the latest `CALLS_KEPT`, never more than `CALLS_MAX`. */
export const CALLS_DAYS = 31;
const CALLS_KEPT = 500;
const CALLS_MAX = 20_000;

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
const PLAN_APIS = PLAN_KINDS.map((k) => `'${k}'`).join(", ");
/** The user.db setting key, before the endpoint's ID, of a Claude plan's plain prompt option. */
const PLAIN_PROMPT = "claude.plain:";

/** A plan's sign-in, as Pi's sign-in returns it (access, refresh, expires; for ChatGPT clientId and scopes, for Codex accountId). */
export type PlanCredential = { access: string; refresh: string; expires: number } & Record<string, unknown>;
/**
 * What a Claude plan keeps in place of a sign-in: only that Claude Code said it is signed in, and the account it named.
 * Claude Code holds the credential itself, in the user's own folder (Workspace.claudePlanDirs); Lyrica never reads or stores it.
 */
export type ClaudeSignedIn = { claude: true; email?: string };

/** What a model can do. Discovered where the endpoint says, else set by hand. */
export interface Capabilities {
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
/** One of a speech model's voices. `language` is a primary language tag, such as "en" or "zh". */
export interface Voice { id: string; language: string }
/** What a host recipe can be asked to do (host/API.md "Recipes"). */
const RECIPE_ACTIONS = ["create", "edit", "upscale", "video", "animate", "motion", "edit_video"];

export const CAPABILITIES = ["contextWindow", "tools", "vision", "embedding", "rerank", "image", "edit", "upscale", "video", "animate", "motion", "videoEdit", "reasoning", "transcribe", "speak", "translates", "useFor"] as const satisfies readonly (keyof Capabilities)[];

/** One model on one endpoint, with a permanent ID. */
export interface Offering extends Capabilities {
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

/** Offerings from different endpoints declared the same model, in preferred order. */
export interface Group {
  id: string;
  name: string;
  shared: boolean;
  /** Offering IDs, in order. */
  members: string[];
}

export type Profiles = Partial<Record<Task, Entry>>;
export type Hub = "huggingface" | "modelscope" | "civitai";

/** A named task-to-model table. The built-ins Local and Cloud have a non-null `builtin`; a user preset's is null. */
export interface Preset {
  id: string;
  name: string;
  scope: PresetScope;
  builtin: "local" | "cloud" | null;
  entries: Profiles;
  updatedAt: string;
}

/** One column's state on the Models page: the preset it follows, or Custom with its own entries and the preset they came from. */
export interface ColumnState {
  column: Column;
  /** The preset this column follows, or null while it is Custom. */
  preset: Preset | null;
  /** The preset a Custom column's entries came from (Save to), or null. */
  fromPreset: Preset | null;
  /** The column's own entries: its table while it is Custom. */
  entries: Profiles;
}

/** One model in the text library, with its copies on every endpoint. */
export interface LibraryEntry {
  key: string;
  name: string;
  /** For a finetune, merge or adapter (or a copy flagged as maybe one): the model it derives from. */
  base?: { key: string; name: string };
  starred: boolean;
  groups: string[];
  copies: {
    offeringId: string; label: string;
    /** The file under the models folder, or the endpoint's model ID. */
    rawName: string;
    endpointId: string; endpointName: string; kind: "cloud" | "local"; shared: boolean;
    status: Offering["status"];
    /** Lyrica downloaded it, so it can be deleted. */
    downloaded: boolean;
    capabilities: Capabilities;
    groups: string[];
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
  /** A vision projector, and an MTP file or the model's own MTP layers, that settings can turn off. */
  extras?: { vision: boolean; mtp: "file" | "built-in" | null };
  /**
   * A GGUF chat model's companions: the projector it loads (picked in its
   * settings' `mmproj`, or matched by name), the one its name matches, every
   * projector on the host to pick from (its own folders first), and the
   * repository it was downloaded from, where a missing projector or MTP file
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
const CARRY_PIECE = 32 * 1024 * 1024;
// Removing a model reads its full checksum, sometimes hundreds of GB. Keep ordinary management calls short.
const DELETE_TIMEOUT = 30 * 60_000;
const WORKFLOWS = /^\/host\/v1\/(workflows(\/(import|copy|nodes|custom-[0-9a-f]{8}(\/revisions(\/\d{1,6}(\/restore)?)?)?))?|recipes\/[0-9a-f-]{36}\/workflow)$/;
const MANAGE = [/^\/host\/v1\/models\/(load|unload|pin|reload)$/, /^\/host\/v1\/gpus\/\d+$/, /^\/host\/v1\/memory$/, /^\/host\/v1\/scan$/, /^\/host\/v1\/usage$/, /^\/host\/v1\/starters\/headless-koharu$/, WORKFLOWS];

/** Exactly one of endpoint, offering and group is set: it is what Remove deletes. */
export interface CleanupItem {
  /** A stale endpoint; its uses are those of all its models. */
  endpoint?: Endpoint;
  offering?: Offering;
  /** A group left with no members. */
  group?: Group;
  label: string;
  /** Where the asking user's own lists (and shared groups) use it. */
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
/** `evenIfDown`: ignore the health cache (stale still counts). `except`: endpoints to treat as down. */
export interface ResolveOptions { evenIfDown?: boolean; except?: ReadonlySet<string> }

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
const capability = (t: Task) => (t === "embedding" ? "embedding" : t === "rerank" ? "rerank" : t === "vision" ? "vision" : t === "image.create" || t === "image.fast" ? "image" : t === "image.edit" ? "edit" : t === "image.translate" ? "translates" : t === "image.upscale" ? "upscale"
  : t === "video" ? "video" : t === "speech.transcribe" ? "transcribe" : t === "speech.speak" ? "speak" : "text");
/** The list a create of a tier goes down: Fast images, or Quality images when quality is asked for. */
export const createTask = (tier: "fast" | "quality" | undefined): Task => (tier === "quality" ? "image.create" : "image.fast");
/** An image call's list: a create's tier picks Fast or Quality images; edit and upscale have one each. */
export const imageTask = (action: "create" | "edit" | "translate" | "upscale", tier?: "fast" | "quality"): Task => (action === "create" ? createTask(tier) : `image.${action}`);
/** Whether a task makes new images: either create list. */
const creates = (t: Task) => t === "image.create" || t === "image.fast";
/** Tasks with no list of their own follow chat, except these. */
const OWN_LIST_ONLY: readonly Task[] = ["embedding", "rerank", "vision", "image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak"];
/** A new preset starts with these following other tasks. */
const NEW_PRESET: Partial<Record<Task, { same: Task }>> = {
  title: { same: "subagent.cheap" }, compaction: { same: "subagent.cheap" }, watching: { same: "subagent.cheap" },
  "sleep.tidy": { same: "subagent.strong" }, "sleep.dream": { same: "subagent.strong" }, "sleep.wake": { same: "subagent.strong" },
};


const NAME = /^[a-z0-9][a-z0-9-]{0,39}$/i;
/** A primary language tag: "en", "zh", "yue". */
export const LANGUAGE = /^[a-zA-Z]{2,3}$/;
const SHARED = "shared.";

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

async function localWarning(ep: Endpoint): Promise<string | undefined> {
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

interface EndpointRow { id: string; name: string; kind: "cloud" | "local"; api: string; base_url: string; api_key: string | null; down_since: string | null; addresses: string | null; pin: string | null; paused_at: string | null }
interface OfferingRow { id: string; endpoint: string; model: string; found: string; hand: string; manual: number; missing_since: string | null }
interface GroupRow { id: string; name: string; members: string }
interface PresetRow { id: string; name: string; scope: PresetScope; builtin: "local" | "cloud" | null; entries: string; updated_at: string }

const toEndpoint = (r: EndpointRow, shared: boolean, now = Date.now()): Endpoint => {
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
const toOffering = (r: OfferingRow, now = Date.now()): Offering => {
  const caps: Capabilities & { digest?: string; identity?: ModelIdentity; downloaded?: boolean; size?: number; recipe?: string; mask?: boolean; references?: number; loras?: string[]; extend?: boolean; upscalesClips?: boolean; longestSeconds?: number; sound?: boolean; useFor?: Offering["useFor"]; chatLoras?: Offering["chatLoras"]; separate?: boolean; servedContext?: number; servedParallel?: number; opensThinking?: boolean; alwaysThinks?: boolean; levelNames?: Offering["levelNames"]; lmStudio?: boolean; llamaServer?: boolean; server?: string; price?: ModelPrice; retiresAt?: string; maxOutput?: number; anthropicAdaptive?: true; disabled?: boolean } = { ...JSON.parse(r.found), ...JSON.parse(r.hand) };
  // A host's serving settings decide its context window, over one set by hand and one discovered.
  const served = (JSON.parse(r.found) as { servedContext?: number }).servedContext;
  if (served) caps.contextWindow = served;
  const gone = !!r.missing_since && now - Date.parse(r.missing_since) >= GONE_DAYS * DAY;
  return {
    id: r.id, endpointId: r.endpoint, modelId: r.model, manual: r.manual === 1,
    ...Object.fromEntries(CAPABILITIES.filter((k) => caps[k] !== undefined).map((k) => [k, caps[k]])),
    status: gone ? "gone" : r.missing_since ? "missing" : "listed",
    ...(r.missing_since ? { missingSince: r.missing_since } : {}),
    ...(caps.disabled === true ? { disabled: true as const } : {}),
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
    ...(caps.opensThinking ? { opensThinking: true } : {}),
    ...(caps.alwaysThinks ? { alwaysThinks: true } : {}),
    ...(caps.levelNames ? { levelNames: caps.levelNames } : {}),
    ...(caps.lmStudio ? { lmStudio: true } : {}),
    ...(caps.llamaServer ? { llamaServer: true } : {}),
    ...(caps.server === "llama.cpp" || caps.server === "vllm" ? { server: caps.server } : {}),
    ...(caps.servedParallel ? { parallel: caps.servedParallel } : {}),
    ...(caps.price ? { price: caps.price } : {}),
    ...(caps.retiresAt ? { retiresAt: caps.retiresAt } : {}),
    ...(caps.maxOutput ? { maxOutput: caps.maxOutput } : {}),
    ...(caps.anthropicAdaptive ? { anthropicAdaptive: true as const } : {}),
  };
};
const toGroup = (r: GroupRow, shared: boolean): Group => ({ id: r.id, name: r.name, shared, members: JSON.parse(r.members) });
const factsOf = (m: DiscoveredModel): Capabilities => {
  const { modelId: _m, ...caps } = m;
  return Object.fromEntries(Object.entries(caps).filter(([, v]) => v !== undefined));
};

/** Every endpoint, offering and group one user can see, read once. */
interface Catalog {
  endpoints: Map<string, Endpoint>;
  /** The models the rest of Lyrica sees: never a disabled one. */
  offerings: Map<string, Offering>;
  /** The models switched off in their endpoint's list, seen only there. */
  disabled: Map<string, Offering>;
  groups: Map<string, Group>;
}

/**
 * Endpoints, offerings, groups, presets and the router. Shared endpoints
 * and groups live in self.db and change only with an administrator actor; a
 * user's own endpoints, groups, presets and thread choices live in their
 * user.db, so the user must be unlocked. Opening a user's user.db first
 * applies any redirects they haven't applied yet, so their lists follow
 * replacements and removals made while they were locked.
 */
export class Models {
  /** An in-flight discovery may have read the host before a deletion. Discard that snapshot. */
  private readonly hostRemovals = new Map<string, number>();
  /** Only while a confirmed copy deletion is running. Sizes come from the host's download record. */
  private readonly deletingCopies = new Map<string, { path: string; file: number; files: number; read: number; of: number }>();
  /** Users whose user.db was migrated and indexed since this process started. */
  private readonly ready = new Set<string>();
  /** Endpoint ID → whether it answered lately, from probes and calls. */
  private readonly health = new Map<string, { up: boolean; at: number }>();
  /** Hosts that answered `unpaired`: they revoked this server, so pairing again is the fix. Cleared when one answers or is paired again. */
  private readonly unpaired = new Set<string>();
  /** Models whose host answered but couldn't run them (`model_unavailable`), skipped for HEALTH_MS without marking the host down. */
  private readonly modelDown = new Map<string, number>();
  /** Each host's pinned fetch, by endpoint, key and addresses. */
  private readonly fetches = new Map<string, typeof fetch>();
  /** The address each host last answered on, for its dashboard link. */
  private readonly reached = new Map<string, string>();
  /** Each host's last status that wasn't running (paused, pausing, restarting): the page keeps showing it, with Resume, while the router skips the host. */
  private readonly awayStatus = new Map<string, unknown>();
  /** Finished downloads already read as offerings, by host and download ID. */
  private readonly discovered = new Set<string>();
  /** Plans that reached their usage limit, until when they're skipped. */
  private readonly limited = new Map<string, number>();
  /** The last guessed wait for a plan that didn't say when it resets, and when that guess ran out. */
  private readonly guessed = new Map<string, { ms: number; until: number }>();
  /** Limited plans the user chose to fall back from until they reset. */
  private readonly fallingBack = new Set<string>();
  /** Offerings whose provider refused a request with thinking off (mustThink). */
  private readonly alwaysThinks = new Set<string>();
  /** Models seen thinking though their server lists no thinking levels: they think on their own, so nothing says they can't. */
  private readonly thinksUnasked = new Set<string>();
  private codexImages?: (userId: string, request: ImageRequest, signal?: AbortSignal) => Promise<GeneratedImage[]>;

  /** The models each plan offers (setPlanCatalog). */
  private planCatalog: (kind: PlanKind) => DiscoveredModel[] = () => [];

  constructor(private readonly keyring: Keyring, private readonly users: Users) {}

  // --- Endpoints ---

  addEndpoint(actor: User, input: { name: string; kind: "cloud" | "local"; baseUrl: string; apiKey?: string }, opts: { shared?: boolean } = {}): Endpoint {
    checkName(input.name);
    if (input.kind !== "cloud" && input.kind !== "local") throw new Error("an endpoint is either cloud or local");
    return this.insertEndpoint(actor, { ...input, baseUrl: checkUrl(input.baseUrl, input.kind), api: "openai-compatible" }, !!opts.shared);
  }

  /** Refuses an unusable key before saving, leaving the drawer open for a correction. */
  async addClaudeConsole(actor: User, input: { name: string; apiKey: string }, opts: { shared?: boolean } = {}): Promise<Endpoint> {
    checkName(input.name);
    const shared = !!opts.shared;
    this.place(actor, shared, (db) => this.checkNewEndpoint(db, input.name));
    const apiKey = checkClaudeConsoleKey(input.apiKey);
    const found = await discoverClaudeConsole(apiKey);
    const ep = this.insertEndpoint(actor, { name: input.name, kind: "cloud", api: "claude-console", baseUrl: CLAUDE_CONSOLE_URL, apiKey }, shared);
    this.saveDiscovery(actor, ep, found, new Set());
    return ep;
  }

  private checkNewEndpoint(db: Db, name: string): void {
    if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(name)) throw new Error(`endpoint ${name} already exists`);
  }

  private insertEndpoint(actor: User, input: Pick<Endpoint, "name" | "kind" | "api" | "baseUrl" | "apiKey">, shared: boolean): Endpoint {
    const id = randomUUID();
    this.place(actor, shared, (db) => {
      this.checkNewEndpoint(db, input.name);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, input.name, input.kind, input.api, input.baseUrl, input.apiKey || null, new Date().toISOString());
    });
    return this.endpoint(actor.id, id)!;
  }

  private claudeConsoleKey(userId: string, id: string): string | undefined {
    const row = this.withUser(userId, (db) => {
      const sql = "SELECT api, api_key FROM endpoints WHERE id = ?";
      return (this.self().prepare(sql).get(id) ?? db.prepare(sql).get(id)) as Pick<EndpointRow, "api" | "api_key"> | undefined;
    });
    return row?.api === "claude-console" && row.api_key !== null ? checkClaudeConsoleKey(row.api_key) : undefined;
  }

  claudeConsoleFetch(ctx: CallContext, id: string): typeof fetch {
    if (isRestricted(ctx)) throw new CloudModelForbidden("Claude Console is a cloud endpoint");
    return claudeMessagesFetch(() => this.claudeConsoleKey(ctx.userId, id));
  }

  /** Renames an endpoint, changes its URL or key, or pauses or resumes it. Its IDs, and its models' IDs, never change. A null key removes it. */
  editEndpoint(actor: User, id: string, change: { name?: string; baseUrl?: string; apiKey?: string | null; paused?: boolean }): Endpoint {
    if (change.name !== undefined) checkName(change.name);
    const ep = this.endpoint(actor.id, id);
    const api = ep?.api;
    if (change.paused !== undefined && api === "host") throw new Error("a model host pauses itself: use its Pause");
    if ((change.baseUrl !== undefined || change.apiKey !== undefined) && api === "host") throw new Error("a model host has addresses and a pinned key, not a URL or an API key");
    if ((change.baseUrl !== undefined || change.apiKey !== undefined) && isPlan(api)) throw new Error(`a ${PLAN_NAMES[api]} plan signs in with ${PLAN_NAMES[api]}; it has no URL or API key to change`);
    if (api === "claude-console" && change.baseUrl !== undefined) throw new Error("A Claude Console endpoint uses Anthropic's fixed API URL.");
    const apiKey = api === "claude-console" && change.apiKey != null ? checkClaudeConsoleKey(change.apiKey) : change.apiKey;
    const baseUrl = change.baseUrl === undefined ? undefined : checkUrl(change.baseUrl, ep?.kind ?? "local");
    this.write(actor, id, (db) => {
      const current = db.prepare("SELECT * FROM endpoints WHERE id = ?").get(id) as EndpointRow;
      if (change.name !== undefined && change.name !== current.name && db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(change.name)) {
        throw new Error(`endpoint ${change.name} already exists`);
      }
      db.prepare("UPDATE endpoints SET name = ?, base_url = ?, api_key = ?, paused_at = ? WHERE id = ?").run(
        change.name ?? current.name, baseUrl ?? current.base_url, apiKey === undefined ? current.api_key : apiKey || null,
        change.paused === undefined ? current.paused_at ?? null : change.paused ? new Date().toISOString() : null, id);
    });
    this.health.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Removes an endpoint. Each of its models leaves a tombstone, so lists that named them drop them. */
  removeEndpoint(actor: User, id: string): void {
    this.retire(actor, this.isShared(id), (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(id)) throw new Error(`no endpoint ${id}`);
      return (db.prepare("SELECT id FROM offerings WHERE endpoint = ?").all(id) as { id: string }[]).map((r) => [r.id, null]);
    }, (db) => {
      db.prepare("DELETE FROM endpoints WHERE id = ?").run(id);
      db.prepare("DELETE FROM settings WHERE key = ?").run(`${PLAIN_PROMPT}${id}`);
    });
  }

  /**
   * After a host's endpoint is removed: unpairs this server on the host
   * (host/PAIRING.md, DELETE /pair/v1) unless another endpoint, shared or any
   * user's own, still pins the same host key. A user whose user.db hasn't been
   * indexed might, so the host stays paired then. A host that can't be reached,
   * or is too old to unpair a client, stays paired and the answer says so
   * ("failed"): the endpoint is gone either way.
   */
  async releaseHost(ep: Endpoint): Promise<"unpaired" | "in_use" | "failed"> {
    if (ep.api !== "host") throw new Error(`${ep.name} isn't a model host`);
    try {
      if (this.hostInUse(ep.fingerprint ?? "")) return "in_use";
      try {
        await this.hostCall(ep, "DELETE", "/pair/v1", undefined, undefined, 10_000);
      } catch (err) {
        // Already unpaired there (revoked on its dashboard) is the same outcome.
        if (err instanceof HostRefused && err.code === "unpaired") return "unpaired";
        return "failed";
      }
      return "unpaired";
    } finally {
      for (const key of this.fetches.keys()) if (key.startsWith(`${ep.id}\u0000`)) this.fetches.delete(key);
      this.health.delete(ep.id);
      this.unpaired.delete(ep.id);
      this.reached.delete(ep.id);
      this.awayStatus.delete(ep.id);
    }
  }

  private hostInUse(pin: string): boolean {
    const self = this.self();
    if (!pin || self.prepare("SELECT 1 FROM endpoints WHERE api = 'host' AND pin = ?").get(pin)) return true;
    return this.users.all().some((u) => {
      const row = self.prepare("SELECT pins FROM host_pins WHERE user = ?").get(u.id) as { pins: string } | undefined;
      return !row || (JSON.parse(row.pins) as string[]).includes(pin);
    });
  }

  // --- Subscription plans ---

  /** ChatGPT Images runs the user's own Codex; the daemon installs the runner, which knows where their encrypted home is. */
  setCodexImages(run: (userId: string, request: ImageRequest, signal?: AbortSignal) => Promise<GeneratedImage[]>): void {
    this.codexImages = run;
  }

  /** Throws when a name can't name an endpoint, so a sign-in isn't started for one that would be refused after it. */
  checkEndpointName(name: string): void { checkName(name); }

  /**
   * Adds a plan from a finished sign-in: always cloud, always the user's own (a plan belongs to one person),
   * calling its PLAN_URLS entry. Its sign-in is kept in the user's user.db, in the api_key column; a Claude
   * plan's holds only ClaudeSignedIn, since Claude Code keeps the credential.
   */
  addPlan(actor: User, input: { name: string; plan: PlanKind; credential: PlanCredential | ClaudeSignedIn }): Endpoint {
    checkName(input.name);
    if (!isPlan(input.plan)) throw new Error("a plan is ChatGPT, Codex, Grok or Claude");
    const id = randomUUID();
    this.place(actor, false, (db) => {
      if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(input.name)) throw new Error(`endpoint ${input.name} already exists`);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at) VALUES (?, ?, 'cloud', ?, ?, ?, ?)")
        .run(id, input.name, input.plan, PLAN_URLS[input.plan], JSON.stringify(checkSignIn(input.plan, input.credential)), new Date().toISOString());
    });
    return this.endpoint(actor.id, id)!;
  }

  /** A plan's sign-in, or undefined when it is signed out. Only its owner's user.db has it. A Claude plan has none: Claude Code holds it. */
  planCredential(userId: string, endpointId: string): PlanCredential | undefined {
    const c = this.planSignIn(userId, endpointId);
    return c && !("claude" in c) ? c : undefined;
  }

  /** What a plan's api_key column holds: its sign-in, or for Claude only that it is signed in. */
  private planSignIn(userId: string, endpointId: string): PlanCredential | ClaudeSignedIn | undefined {
    return this.withUser(userId, (db) => {
      const r = db.prepare(`SELECT api_key FROM endpoints WHERE id = ? AND api IN (${PLAN_APIS})`).get(endpointId) as { api_key: string | null } | undefined;
      return r?.api_key ? JSON.parse(r.api_key) as PlanCredential | ClaudeSignedIn : undefined;
    });
  }

  /** Only an explicit account label from sign-in; never decode or return tokens. */
  planAccount(userId: string, endpointId: string): string | undefined {
    const c = this.planSignIn(userId, endpointId) as Record<string, unknown> | undefined;
    const account = c?.email ?? c?.accountId;
    return typeof account === "string" && account.trim() ? account : undefined;
  }

  /**
   * Saves a plan's refreshed or new sign-in, keeping every ID. Null signs it
   * out: the router skips it until it signs in again.
   */
  setPlanCredential(userId: string, endpointId: string, credential: PlanCredential | ClaudeSignedIn | null): void {
    this.withUser(userId, (db) => {
      const row = db.prepare(`SELECT api FROM endpoints WHERE id = ? AND api IN (${PLAN_APIS})`).get(endpointId) as { api: PlanKind } | undefined;
      if (!row) throw new Error(`no plan ${endpointId}`);
      db.prepare("UPDATE endpoints SET api_key = ? WHERE id = ?").run(credential ? JSON.stringify(checkSignIn(row.api, credential)) : null, endpointId);
    });
    if (credential) this.health.delete(endpointId);
  }

  /**
   * A Claude plan's plain prompt option (docs/models.md, "Claude on the user's plan"): threads on it send
   * Claude Code none of the agent's own prompt, and each turn's message only the time. Off unless set.
   */
  plainPrompt(userId: string, endpointId: string): boolean {
    return this.setting(userId, `${PLAIN_PROMPT}${endpointId}`) === "1";
  }

  setPlainPrompt(userId: string, endpointId: string, on: boolean): void {
    if (this.endpoint(userId, endpointId)?.api !== "claude") throw new Error("only a Claude plan has a plain prompt option");
    if (on) this.setSetting(userId, `${PLAIN_PROMPT}${endpointId}`, "1");
    else this.withUser(userId, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(`${PLAIN_PROMPT}${endpointId}`));
  }

  /** This installation's ID for Sign in with ChatGPT, which OpenAI asks for: made on first use and kept in self.db. */
  installationId(): string {
    const db = this.self();
    const row = db.prepare("SELECT value FROM settings WHERE key = 'chatgpt.installation'").get() as { value: string } | undefined;
    if (row) return row.value;
    const id = randomUUID();
    db.prepare("INSERT INTO settings (key, value) VALUES ('chatgpt.installation', ?)").run(id);
    return id;
  }

  /** The models each plan offers, from Pi's catalogue (core has no Pi). Set once at start. */
  setPlanCatalog(list: (kind: PlanKind) => DiscoveredModel[]): void {
    this.planCatalog = list;
  }

  /** The user's own endpoints, then the shared ones. */
  endpoints(userId: string): Endpoint[] {
    return [...this.catalog(userId).endpoints.values()];
  }

  endpoint(userId: string, id: string): Endpoint | undefined {
    return this.catalog(userId).endpoints.get(id);
  }

  /** An endpoint's models, disabled ones included: the one list that still shows them. */
  offerings(userId: string, endpointId: string): Offering[] {
    const c = this.catalog(userId);
    return [...c.offerings.values(), ...c.disabled.values()].filter((o) => o.endpointId === endpointId).sort((a, b) => a.modelId.localeCompare(b.modelId));
  }

  /**
   * Switches models off or on in their endpoint's list. A disabled model
   * leaves every task list in this user's presets and columns, and the rest of Lyrica
   * never sees it: not the router, the pickers, the libraries, groups or the
   * models the agent may name. An administrator decides for a shared endpoint, its
   * owner for a personal one.
   */
  setDisabled(actor: User, offeringIds: string[], disabled: boolean): void {
    const c = this.catalog(actor.id);
    for (const id of offeringIds) {
      const o = c.offerings.get(id) ?? c.disabled.get(id);
      if (!o) throw new NoModel(`no model ${id}`);
      this.write(actor, o.endpointId, (db) => {
        const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(id) as { hand: string };
        const hand = JSON.parse(row.hand) as Record<string, unknown>;
        if (disabled) hand.disabled = true; else delete hand.disabled;
        db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), id);
      });
      if (disabled) this.dropFromLists(actor.id, id, [...TASKS]);
    }
  }

  /** An offering and its endpoint, if this user can see it. */
  offering(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } | undefined {
    const c = this.catalog(userId);
    const offering = c.offerings.get(offeringId);
    return offering && { endpoint: c.endpoints.get(offering.endpointId)!, offering };
  }

  /** An offering, a switched-off one included — for tidying a model away, which its endpoint's list still offers when nothing else sees it. */
  private offeringOrOff(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } | undefined {
    const c = this.catalog(userId);
    const offering = c.offerings.get(offeringId) ?? c.disabled.get(offeringId);
    return offering && { endpoint: c.endpoints.get(offering.endpointId)!, offering };
  }

  /**
   * How a model is named to people and to Lyrica: `<endpoint>/<model>`, with
   * shared endpoints as `shared.<name>` so the two never collide. A group is
   * named by its name.
   */
  label(userId: string, id: string): string | undefined {
    const c = this.catalog(userId);
    const o = c.offerings.get(id);
    if (o) return labelOf(c.endpoints.get(o.endpointId)!, o);
    const g = c.groups.get(id);
    return g && `${g.shared ? SHARED : ""}${g.name}`;
  }

  /** Finds an offering by its ID or its label, or a group by its ID. */
  find(userId: string, idOrLabel: string): ModelRef | undefined {
    const c = this.catalog(userId);
    if (c.offerings.has(idOrLabel)) return { offeringId: idOrLabel };
    if (c.groups.has(idOrLabel)) return { groupId: idOrLabel };
    const i = idOrLabel.indexOf("/");
    if (i <= 0) return undefined;
    const ep = this.findEndpoint(userId, idOrLabel.slice(0, i));
    const model = idOrLabel.slice(i + 1);
    const on = ep ? [...c.offerings.values()].filter((x) => x.endpointId === ep.id) : [];
    // A recipe's label uses its name; its `recipe/<id>` model ID still works.
    const o = on.find((x) => x.modelId === model) ?? on.find((x) => x.recipe === model);
    return o && { offeringId: o.id };
  }

  /** Finds an endpoint by its ID or its label: its name, or `shared.<name>` for a shared one. */
  findEndpoint(userId: string, idOrLabel: string): Endpoint | undefined {
    return this.endpoints(userId).find((e) => e.id === idOrLabel || (e.shared ? SHARED + e.name : e.name) === idOrLabel);
  }

  /** Records a model by hand, for servers whose /v1/models says too little. Returns its offering. */
  addModel(actor: User, endpointId: string, m: { modelId: string } & Capabilities): Offering {
    if (!m.modelId) throw new Error("a model needs its ID");
    const { modelId, ...caps } = m;
    if (m.useFor !== undefined && !["fast", "quality", "both"].includes(m.useFor)) throw new Error("useFor is fast, quality or both");
    let id = "";
    this.write(actor, endpointId, (db) => {
      const row = db.prepare("SELECT id, hand FROM offerings WHERE endpoint = ? AND model = ?").get(endpointId, modelId) as { id: string; hand: string } | undefined;
      const hand = JSON.stringify(clean({ ...(row ? JSON.parse(row.hand) : {}), ...caps }));
      id = row?.id ?? randomUUID();
      if (row) db.prepare("UPDATE offerings SET hand = ?, missing_since = NULL WHERE id = ?").run(hand, id);
      else db.prepare("INSERT INTO offerings (id, endpoint, model, hand, manual, created_at) VALUES (?, ?, ?, ?, 1, ?)").run(id, endpointId, modelId, hand, new Date().toISOString());
    });
    return this.offering(actor.id, id)!.offering;
  }

  /** Sets capabilities by hand. They win over what discovery reports; undefined leaves one as it is, null clears it. */
  setCapabilities(actor: User, offeringId: string, caps: { [K in keyof Capabilities]?: Capabilities[K] | null }): Offering {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    if (caps.useFor != null && !["fast", "quality", "both"].includes(caps.useFor)) throw new Error("useFor is fast, quality or both");
    if (caps.reasoning?.some((l) => !THINKING_LEVELS.includes(l) || (l as string) === "off")) throw new Error("reasoning levels are low, medium and high");
    if (caps.transcribe !== undefined && caps.transcribe !== null && typeof caps.transcribe !== "boolean") throw new Error("transcribe is true or false");
    if (caps.speak) caps = { ...caps, speak: { voices: checkVoices(caps.speak.voices), ...(caps.speak.instruct === true ? { instruct: true as const } : {}) } };
    this.write(actor, o.endpoint.id, (db) => {
      const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(offeringId) as { hand: string };
      const hand: Record<string, unknown> = JSON.parse(row.hand);
      for (const k of CAPABILITIES) if (caps[k] === null) delete hand[k]; else if (caps[k] !== undefined) hand[k] = caps[k];
      db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), offeringId);
    });
    const after = this.offering(actor.id, offeringId)!.offering;
    const lost = DROPPABLE.filter(([, has]) => has(o.offering) && !has(after)).map(([task]) => task);
    if (lost.length) this.dropFromLists(actor.id, offeringId, lost);
    return after;
  }

  /**
   * A model that can no longer do a task leaves that task's lists in this
   * user's presets and columns, so a list never holds an entry the router
   * would skip and the user couldn't remove. Groups stay: other copies may fit.
   */
  private dropFromLists(userId: string, offeringId: string, tasks: Task[]): void {
    this.editLists(userId, (table) => {
      let changed = false;
      for (const task of tasks) {
        const e = table[task];
        if (!isList(e) || !e.some((r) => "offeringId" in r && r.offeringId === offeringId)) continue;
        const kept = e.filter((r) => !("offeringId" in r && r.offeringId === offeringId));
        if (kept.length) table[task] = kept; else delete table[task];
        changed = true;
      }
      return changed;
    });
  }

  /** Changes this user's presets and columns in one transaction; `edit` changes a table in place and says whether it did. */
  private editLists(userId: string, edit: (table: Profiles, scope: PresetScope) => boolean): void {
    const prune = (raw: string, scope: PresetScope): string | undefined => {
      const table = JSON.parse(raw) as Profiles;
      return edit(table, scope) ? JSON.stringify(table) : undefined;
    };
    this.withUser(userId, (db) => {
      db.transaction(() => {
        for (const r of db.prepare("SELECT id, scope, entries FROM model_presets").all() as { id: string; scope: PresetScope; entries: string }[]) {
          const next = prune(r.entries, r.scope);
          if (next) db.prepare("UPDATE model_presets SET entries = ?, updated_at = ? WHERE id = ?").run(next, new Date().toISOString(), r.id);
        }
        for (const r of db.prepare("SELECT column, entries FROM model_columns").all() as { column: Column; entries: string }[]) {
          const next = prune(r.entries, r.column);
          if (next) db.prepare("UPDATE model_columns SET entries = ? WHERE column = ?").run(next, r.column);
        }
      })();
      this.index(userId, db);
    });
  }

  /**
   * Re-reads what the endpoint lists. A new model gets an offering; one no
   * longer listed keeps its offering, marked missing; one listed again is
   * no longer missing. IDs never change.
   */
  async discover(actor: User, endpointId: string): Promise<Offering[]> {
    const ep = this.endpoint(actor.id, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const before = this.hostRemovals.get(endpointId);
    let found: DiscoveredModel[];
    // A router's models it wasn't asked about (not loaded): they keep what /props said of them last time.
    const unasked = new Set<string>();
    try {
      if (ep.signedOut) throw new Error(`${ep.name} is signed out; sign in again`);
      found = ep.api === "host" ? await this.hostModels(ep) : isPlan(ep.api) ? this.planCatalog(ep.api)
        : ep.api === "claude-console" ? await discoverClaudeConsole(this.claudeConsoleKey(actor.id, ep.id)) : await discoverModels(ep.baseUrl, ep.apiKey);
      // LM Studio says which models are loaded and with what context: plan by that, like a host's.
      // An unloaded one keeps the hand-set or default window: LM Studio loads it on demand at its own default, not its maximum.
      const lm = ep.kind === "local" && ep.api !== "host" && !isPlan(ep.api) ? await lmStudioModels(ep.baseUrl, ep.apiKey) : null;
      if (lm) found = found.map((m) => {
        const l = lmStudioModel(lm, m.modelId);
        const served = l?.instances[0]?.context;
        const parallel = l?.instances[0]?.parallel;
        // Its OpenAI-compatible list says nothing about images, thinking, embeddings or tools; its own API says.
        return { ...m, ...(served ? { servedContext: served } : {}), ...(parallel ? { servedParallel: parallel } : {}), ...(l ? { lmStudio: true } : {}), ...(m.vision === undefined && l?.vision !== undefined ? { vision: l.vision } : {}),
          ...(m.embedding === undefined && l?.embedding ? { embedding: true } : {}), ...(m.tools === undefined && l?.tools ? { tools: true } : {}),
          ...(m.reasoning === undefined && l?.reasoning ? { reasoning: l.reasoning.levels, ...(l.reasoning.canTurnOff ? {} : { alwaysThinks: true }) } : {}) };
      });
      // A plain llama-server lists only IDs and context; its /props has the chat template, a projector and the slots.
      // A router (its list gives each model's state) is asked only about loaded models, one at a time: it may load what it's asked about.
      // A server serving one model is asked once, without naming it.
      else if (ep.kind === "local" && ep.api !== "host" && !isPlan(ep.api)) {
        const router = found.some((m) => m.routerState !== undefined);
        const props = new Map<string, LlamaServerModel>();
        if (router) {
          for (const m of found) {
            if (m.routerState !== "loaded") { unasked.add(m.modelId); continue; }
            const l = await llamaServerModel(ep.baseUrl, ep.apiKey, m.modelId);
            if (l) props.set(m.modelId, l);
          }
        } else if (found.length === 1) {
          const l = await llamaServerModel(ep.baseUrl, ep.apiKey);
          if (l) props.set(found[0]!.modelId, l);
        }
        found = found.map((m) => {
          const l = props.get(m.modelId);
          if (!l) return m;
          return { ...m, llamaServer: true, ...(l.parallel ? { servedParallel: l.parallel } : {}), ...(l.opensThinking ? { opensThinking: true } : {}),
            ...(m.reasoning === undefined && l.reasoning ? { reasoning: l.reasoning } : {}), ...(m.tools === undefined && l.tools ? { tools: true } : {}),
            ...(m.vision === undefined && l.vision !== undefined ? { vision: l.vision } : {}) };
        });
      }
      found = found.map(({ routerState: _, ...m }) => m);
      // A plain endpoint's transcription models are known by name; a host and a plan say what theirs do.
      if (ep.api === "openai-compatible") found = found.map((m) => m.transcribe === undefined && namesTranscriber(m.modelId) ? { ...m, transcribe: true } : m);
      // A ChatGPT plan's image tool is one model of its own, not a switch on each chat model.
      if (ep.api === "chatgpt") found = [...found, PLAN_IMAGE];
    } catch (err) {
      this.seen(ep, false, actor.id);
      throw err;
    }
    if (before !== this.hostRemovals.get(endpointId)) return this.discover(actor, endpointId);
    return this.saveDiscovery(actor, ep, found, unasked);
  }

  /**
   * Reads an endpoint's model list again after something changed it (an install, copy, rename, saved settings, the
   * daily reread). A failure doesn't fail what changed it, which worked; it is kept for the endpoint's row
   * (listError) until a read succeeds, so a stale list says why.
   */
  private async rediscover(actor: User, endpointId: string): Promise<void> {
    try {
      await this.discover(actor, endpointId);
    } catch (err) {
      this.listErrors.set(endpointId, (err as Error).message || (err as Error).name);
    }
  }
  private readonly listErrors = new Map<string, string>();

  /** Whether the user may change the endpoint's models: their own, or a shared one as an administrator. */
  mayChange(userId: string, endpointId: string): boolean {
    return !this.isShared(endpointId) || !!this.users.get(userId)?.admin;
  }

  /** Why the endpoint's model list couldn't be read again after a change, until a read succeeds. */
  listError(endpointId: string): string | undefined {
    return this.listErrors.get(endpointId);
  }

  private saveDiscovery(actor: User, ep: Endpoint, found: DiscoveredModel[], unasked: Set<string>): Offering[] {
    const endpointId = ep.id;
    this.listErrors.delete(endpointId);
    this.seen(ep, true, actor.id);
    this.readAt.set(ep.id, Date.now());
    const now = new Date().toISOString();
    let planImage: string | undefined;
    this.write(actor, endpointId, (db) => {
      db.transaction(() => {
        const have = new Map((db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(endpointId) as { id: string; model: string }[]).map((r) => [r.model, r.id]));
        for (let m of found) {
          const id = have.get(m.modelId);
          if (id && unasked.has(m.modelId)) {
            const prev = JSON.parse((db.prepare("SELECT found FROM offerings WHERE id = ?").get(id) as { found: string }).found) as DiscoveredModel;
            if (prev.llamaServer) m = { ...m, llamaServer: true, ...Object.fromEntries((["reasoning", "tools", "vision", "opensThinking", "servedParallel"] as const)
              .filter((k) => m[k] === undefined && prev[k] !== undefined).map((k) => [k, prev[k]])) };
          }
          if (id) db.prepare("UPDATE offerings SET found = ?, missing_since = NULL WHERE id = ?").run(JSON.stringify(factsOf(m)), id);
          else {
            const added = randomUUID();
            db.prepare("INSERT INTO offerings (id, endpoint, model, found, manual, created_at) VALUES (?, ?, ?, ?, 0, ?)").run(added, endpointId, m.modelId, JSON.stringify(factsOf(m)), now);
            if (m.modelId === PLAN_IMAGE_MODEL) planImage = added;
          }
        }
        const listed = new Set(found.map((m) => m.modelId));
        const missing = db.prepare("UPDATE offerings SET missing_since = ? WHERE id = ? AND missing_since IS NULL AND manual = 0");
        for (const [model, id] of have) if (!listed.has(model)) missing.run(now, id);
      })();
    });
    // Once, when it is first found: image lists that named one of the plan's chat
    // models move to its image model, and an empty Image edits list that may use
    // cloud models gets it.
    if (planImage) {
      const to = planImage, before = new Set(this.offerings(actor.id, endpointId).filter((o) => o.id !== to).map((o) => o.id));
      this.editLists(actor.id, (table, scope) => {
        let changed = false;
        const edit = table["image.edit"];
        if (scope === "general" && (edit === undefined || (isList(edit) && !edit.length))) {
          table["image.edit"] = [{ offeringId: to }];
          changed = true;
        }
        for (const task of ["image.fast", "image.create", "image.edit"] as const) {
          const e = table[task];
          if (!isList(e) || !e.some((r) => "offeringId" in r && before.has(r.offeringId))) continue;
          const seen = new Set<string>();
          table[task] = e.map((r) => ("offeringId" in r && before.has(r.offeringId) ? { offeringId: to } : r)).filter((r) => !("offeringId" in r) || (!seen.has(r.offeringId) && !!seen.add(r.offeringId)));
          changed = true;
        }
        return changed;
      });
    }
    return this.offerings(actor.id, endpointId);
  }

  /**
   * Whether the endpoint answers. For a local endpoint, also a warning when its
   * host resolves outside the operator's own network. It only warns: the kind stays as declared.
   */
  async probe(userId: string, endpointId: string, timeoutMs?: number): Promise<{ state: "up" | "down"; warning?: string }> {
    const ep = this.endpoint(userId, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const [state, warning] = await Promise.all([
      this.answers(userId, ep, timeoutMs),
      ep.kind === "local" ? localWarning(ep) : undefined,
    ]);
    this.seen(ep, state === "up", userId);
    return warning ? { state, warning } : { state };
  }

  // --- The text model library ---

  /**
   * The text library: one entry per model with its copies on every endpoint,
   * the groups they're in, and whether the user starred it. Search matches
   * names and raw names; filters by kind, endpoint, capability, groups only.
   * Starred entries come first. Image recipes are in the image library.
   */
  textLibrary(userId: string, q: { search?: string; kind?: "cloud" | "local"; endpointId?: string; capability?: "tools" | "vision" | "embedding" | "image" | "transcribe" | "speak"; groupsOnly?: boolean; offset?: number; limit?: number } = {}): { total: number; entries: LibraryEntry[] } {
    const c = this.catalog(userId);
    const starred = this.starredIds(userId);
    const inGroups = new Map<string, string[]>();
    for (const g of c.groups.values()) for (const m of g.members) inGroups.set(m, [...(inGroups.get(m) ?? []), g.id]);
    const entries = new Map<string, LibraryEntry>();
    const measured = this.speedsByOffering(userId);
    for (const o of c.offerings.values()) {
      if (o.recipe) continue;
      const ep = c.endpoints.get(o.endpointId)!;
      const id = copyIdentity(o);
      const e = entries.get(id.key) ?? { key: id.key, name: id.name, ...(id.base ? { base: id.base } : {}), starred: false, copies: [], groups: [] };
      e.copies.push({
        offeringId: o.id, label: labelOf(ep, o), rawName: o.modelId, endpointId: ep.id, endpointName: ep.name, kind: ep.kind, shared: ep.shared,
        status: o.status, downloaded: !!o.downloaded, capabilities: Object.fromEntries(CAPABILITIES.filter((k) => o[k] !== undefined).map((k) => [k, o[k]])) as Capabilities,
        groups: inGroups.get(o.id) ?? [], ...(id.flagged ? { flagged: id.flagged } : {}), ...(o.size ? { size: o.size } : {}),
        ...(measured.get(o.id) ? { speed: measured.get(o.id) } : {}),
      });
      for (const g of inGroups.get(o.id) ?? []) if (!e.groups.includes(g)) e.groups.push(g);
      if (starred.has(o.id)) e.starred = true;
      entries.set(id.key, e);
    }
    const needle = q.search?.toLowerCase().trim();
    const list = [...entries.values()].filter((e) => {
      if (needle && !e.name.includes(needle) && !e.copies.some((x) => x.rawName.toLowerCase().includes(needle) || x.label.toLowerCase().includes(needle))) return false;
      if (q.kind && !e.copies.some((x) => x.kind === q.kind)) return false;
      if (q.endpointId && !e.copies.some((x) => x.endpointId === q.endpointId)) return false;
      if (q.capability && !e.copies.some((x) => x.capabilities[q.capability!])) return false;
      if (q.groupsOnly && !e.groups.length) return false;
      return true;
    }).sort((a, b) => Number(b.starred) - Number(a.starred) || a.name.localeCompare(b.name));
    const offset = Math.max(0, q.offset ?? 0);
    return { total: list.length, entries: list.slice(offset, offset + Math.min(200, Math.max(1, q.limit ?? 50))) };
  }

  /** The models this user starred, by offering ID. */
  starredIds(userId: string): Set<string> {
    return this.withUser(userId, (db) => new Set((db.prepare("SELECT offering FROM starred_offerings").all() as { offering: string }[]).map((r) => r.offering)));
  }

  /** Stars (or unstars) a model for this user; pickers show starred models first. */
  star(userId: string, offeringId: string, on: boolean): void {
    if (!this.offering(userId, offeringId)) throw new NoModel(`no model ${offeringId}`);
    this.withUser(userId, (db) => {
      if (on) db.prepare("INSERT OR IGNORE INTO starred_offerings (offering) VALUES (?)").run(offeringId);
      else db.prepare("DELETE FROM starred_offerings WHERE offering = ?").run(offeringId);
    });
  }

  /**
   * "Not this model": moves a copy to an entry of its own (or back, with
   * false). An administrator decides for a shared endpoint, its owner for a
   * personal one.
   */
  notThisModel(actor: User, offeringId: string, separate = true): void {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    this.write(actor, o.endpoint.id, (db) => {
      const row = db.prepare("SELECT hand FROM offerings WHERE id = ?").get(offeringId) as { hand: string };
      const hand = JSON.parse(row.hand) as Record<string, unknown>;
      if (separate) hand.separate = true; else delete hand.separate;
      db.prepare("UPDATE offerings SET hand = ? WHERE id = ?").run(JSON.stringify(hand), offeringId);
    });
  }

  // --- Hub tokens ---

  /** The hub tokens this user can use, as the last four characters only: their own, and a shared one an administrator saved. */
  hubTokens(userId: string): { hub: Hub; shared: boolean; last4: string }[] {
    const read = (db: Db, shared: boolean) => (db.prepare("SELECT hub, token FROM hub_tokens ORDER BY hub").all() as { hub: Hub; token: string }[])
      .map((r) => ({ hub: r.hub, shared, last4: r.token.slice(-4) }));
    return [...this.withUser(userId, (db) => read(db, false)), ...read(this.self(), true)];
  }

  /** Saves or replaces a token for Hugging Face, ModelScope or Civitai: the user's own, or (administrators) one shared with every user. */
  setHubToken(actor: User, hub: Hub, token: string, opts: { shared?: boolean } = {}): void {
    if (hub !== "huggingface" && hub !== "modelscope" && hub !== "civitai") throw new Error("tokens are for huggingface, modelscope or civitai");
    const t = String(token ?? "").trim();
    if (t.length < 8 || /\s/.test(t)) throw new Error("that doesn't look like an access token");
    this.place(actor, !!opts.shared, (db) => db.prepare("INSERT OR REPLACE INTO hub_tokens (hub, token) VALUES (?, ?)").run(hub, t));
  }

  removeHubToken(actor: User, hub: Hub, opts: { shared?: boolean } = {}): void {
    this.place(actor, !!opts.shared, (db) => db.prepare("DELETE FROM hub_tokens WHERE hub = ?").run(hub));
  }

  /** The token sent with a request to `hub`: the user's own, else the shared one. Never returned by the API. */
  private tokenFor(userId: string, hub: string): string | undefined {
    const sql = "SELECT token FROM hub_tokens WHERE hub = ?";
    return (this.withUser(userId, (db) => db.prepare(sql).get(hub)) as { token: string } | undefined)?.token
      ?? (this.self().prepare(sql).get(hub) as { token: string } | undefined)?.token;
  }

  // --- Downloads, deleting, and the image library, through a host's management API ---

  /** A repository's files on a host: which are there already and which are too big for its free space. */
  async hubFiles(actor: User, hostId: string, q: { source: Hub; repo: string; revision?: string }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const params = new URLSearchParams({ source: q.source, repo: q.repo, ...(q.revision ? { revision: q.revision } : {}) });
    return this.hostCall(ep, "GET", `/host/v1/hub/files?${params}`, undefined, this.hubHeader(actor.id, q.source));
  }

  /** Starts downloads on a host (host/API.md): files from a repository, or one https link. */
  async startDownload(actor: User, hostId: string, body: { source: Hub; repo: string; revision?: string; files: string[] } | { source: "url"; url: string; sha256?: string }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const checked = downloadBody(body);
    return this.hostCall(ep, "POST", "/host/v1/downloads", checked, checked.source === "url" ? undefined : this.hubHeader(actor.id, checked.source));
  }

  /**
   * A host's downloads. A download that finished since the last look is read
   * as a new offering at once, and the group suggestions pick it up.
   */
  async downloads(actor: User, hostId: string): Promise<{ downloads: { id: string; state: string }[] }> {
    const ep = this.manageable(actor, hostId);
    const listed = listIn<{ id: string; state: string }>(await this.hostCall(ep, "GET", "/host/v1/downloads"), "downloads") ?? [];
    // A file lyricad carries from another host says which, and why it stopped if it did.
    const downloads = listed.map((d) => {
      const c = this.carrying.get(`${hostId}/${d.id}`);
      return c ? { ...d, copyFrom: c.from, ...(c.error ? { copyStopped: c.error } : {}) } : d;
    });
    const fresh = downloads.filter((d) => d.state === "done" && !this.discovered.has(`${hostId}/${d.id}`));
    if (fresh.length) {
      await this.discover(actor, hostId);
      for (const d of fresh) this.discovered.add(`${hostId}/${d.id}`);
    }
    return { downloads };
  }

  /** Starts an upload of one file from the user's computer on a host, or answers the unfinished one with that name and size (host/API.md, "Uploads"). */
  async startUpload(actor: User, hostId: string, body: { name: string; size: number }): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const b = (body && typeof body === "object" ? body : {}) as Record<string, unknown>;
    if (typeof b.name !== "string" || !b.name || b.name.length > 255) throw new Error("say the file's name");
    if (typeof b.size !== "number" || !Number.isSafeInteger(b.size) || b.size <= 0) throw new Error("say the file's size in bytes");
    return this.hostCall(ep, "POST", "/host/v1/uploads", { name: b.name, size: b.size });
  }

  /** Passes one piece of an upload on to its host, as it came. */
  async uploadPiece(actor: User, hostId: string, uploadId: string, offset: number, piece: Uint8Array): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    if (!/^[0-9a-f-]{36}$/.test(uploadId)) throw new Error("that isn't an upload");
    // A piece on a slow link to the host may take a while, and waits behind the two before it (web/src/uploads.ts):
    // five minutes, so three 32 MiB pieces still pass at about 0.35 MiB/s.
    return this.hostCall(ep, "PUT", `/host/v1/uploads/${uploadId}?offset=${offset}`, piece, { "content-type": "application/octet-stream" }, 300_000);
  }

  /** Cancels an unfinished download (its partial file goes), or clears a finished one from the list. */
  async cancelDownload(actor: User, hostId: string, downloadId: string): Promise<unknown> {
    return this.hostCall(this.manageable(actor, hostId), "DELETE", `/host/v1/downloads/${encodeURIComponent(downloadId)}`);
  }

  /**
   * Deletes a copy Lyrica downloaded, from its host. Without `confirm`, it
   * only says where the copy is used. Only files in the host's download
   * record go; anything else (a shared models folder) is refused. The
   * offering leaves a tombstone, so every list skips it.
   */
  async deleteCopy(actor: User, offeringId: string, opts: { confirm?: boolean } = {}): Promise<{ usedIn: Use[]; deleted?: string[]; left?: { files: string[]; reason: string } }> {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const ep = this.manageable(actor, o.endpoint.id);
    const usedIn = [...(this.uses(actor.id).get(offeringId) ?? []), ...(collectRefs(this.self()).get(offeringId) ?? [])];
    if (!opts.confirm) return { usedIn };
    const record = listIn<{ path: string; size: number }>(await this.hostCall(ep, "GET", "/host/v1/files"), "files") ?? [];
    const files = record.filter((f) => copyFile(o.offering.modelId, f.path));
    if (!files.length) throw new HostRefused("refused", "Only files Lyrica downloaded can be deleted.");
    if (this.deletingCopies.has(offeringId)) throw new HostRefused("in_use", "Deletion already in progress.");
    // A split GGUF is offered as its first shard; every shard goes. If one can't, the copy is gone anyway: say what's left.
    // Check the first shard for active requests before touching any other shard, regardless of download order.
    const first = files.findIndex((f) => f.path === o.offering.modelId);
    if (first > 0) files.unshift(...files.splice(first, 1));
    const of = files.reduce((n, f) => n + f.size, 0);
    let read = 0;
    const deleted: string[] = [];
    let left: { files: string[]; reason: string } | undefined;
    for (const [i, { path, size }] of files.entries()) {
      this.deletingCopies.set(offeringId, { path, file: i + 1, files: files.length, read, of });
      try {
        await this.hostCall(ep, "DELETE", `/host/v1/files?${new URLSearchParams({ path })}`, undefined, undefined, DELETE_TIMEOUT);
        deleted.push(path);
        read += size;
      } catch (e) {
        if (!deleted.length) throw e;
        left = { files: files.slice(i).map((f) => f.path), reason: (e as Error).message };
        break;
      } finally {
        this.deletingCopies.delete(offeringId);
      }
    }
    this.removeOffering(actor, offeringId);
    return { usedIn, deleted, ...(left ? { left } : {}) };
  }

  /** Bytes already deleted plus the host's progress verifying the current file. Older hosts give file counts only. */
  async deletingCopy(actor: User, offeringId: string) {
    const current = this.deletingCopies.get(offeringId);
    const o = current && this.offeringOrOff(actor.id, offeringId);
    if (!current || !o) return {};
    const ep = this.manageable(actor, o.endpoint.id);
    const checks = await this.hostCall(ep, "GET", "/host/v1/files/deleting", undefined, undefined, 3000).catch(() => null);
    const checking = listIn<{ path: string; read: number }>(checks, "files")?.find((f) => f.path === current.path);
    const { file, files, read, of } = current;
    return { file, files, ...(checking && of > 0 ? { read: read + checking.read, of } : {}) };
  }

  /** A host's image library: its recipes (with proposals and missing parts) and its parts by role. */
  async imageLibrary(userId: string, hostId: string): Promise<{ recipes: unknown[]; parts: Record<string, unknown[]> }> {
    const ep = this.needHost(userId, hostId);
    const recipes = listIn<unknown>(await this.hostCall(ep, "GET", "/host/v1/recipes"), "recipes") ?? [];
    const parts = listIn<{ role?: string }>(await this.hostCall(ep, "GET", "/host/v1/parts"), "parts") ?? [];
    const byRole: Record<string, unknown[]> = {};
    for (const p of parts) (byRole[p.role ?? "unknown"] ??= []).push(p);
    return { recipes, parts: byRole };
  }

  /** The starter recipes a host ships, each part marked `present` when it is already on the host (host/API.md). */
  async starters(userId: string, hostId: string): Promise<unknown[]> {
    return listIn<unknown>(await this.hostCall(this.needHost(userId, hostId), "GET", "/host/v1/starters"), "starters") ?? [];
  }

  /**
   * The text, embedding, voice and dictation starters a host lists for its servers, each with its state there
   * (host/API.md, "Text starters").
   */
  async textStarters(userId: string, hostId: string): Promise<{ starters: unknown[] }> {
    return { starters: listIn<unknown>(await this.hostCall(this.needHost(userId, hostId), "GET", "/host/v1/text-starters"), "starters") ?? [] };
  }

  /** Downloads a text starter at its pinned revision, with the user's Hugging Face token when one is saved. A shared host needs an administrator. */
  async downloadTextStarter(actor: User, hostId: string, starterId: string): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    return this.hostCall(ep, "POST", `/host/v1/text-starters/${encodeURIComponent(starterId)}/download`, {}, this.hubHeader(actor.id, "huggingface"));
  }

  /**
   * Makes a starter recipe on a host: it downloads the parts not there yet,
   * with the user's hub token when one is saved, and confirms the recipe,
   * which becomes an offering. Again, it gives back the same recipe. A
   * shared host needs an administrator.
   */
  async installStarter(actor: User, hostId: string, starterId: string): Promise<unknown> {
    const ep = this.manageable(actor, hostId);
    const all = listIn<{ id?: string; parts?: { source?: string; present?: boolean }[] }>(await this.hostCall(ep, "GET", "/host/v1/starters"), "starters") ?? [];
    const starter = all.find((s) => s.id === starterId);
    if (!starter) throw new Error(`${ep.name} has no starter ${starterId}`);
    const hubs = new Set((starter.parts ?? []).filter((p) => !p.present).map((p) => p.source));
    const result = await this.hostCall(ep, "POST", `/host/v1/starters/${encodeURIComponent(starterId)}/install`, undefined, this.partsTokens(actor.id, hubs));
    await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * Changes a host's image library: confirm or ignore a proposal, download
   * its missing parts, change it (swap a part within its role and slot, add
   * or remove a LoRA, defaults, rename, create tiers), copy it, or delete it, which keeps
   * every part another recipe uses. A shared host needs an administrator.
   * Confirmed recipes become image offerings at once.
   */
  async recipe(actor: User, hostId: string, recipeId: string, action: { do: "confirm" | "ignore" | "download-parts" | "delete" } | { do: "change"; change: Record<string, unknown> } | { do: "copy"; name: string } | { do: "copy-to"; host: string; check?: boolean }): Promise<unknown> {
    if (action.do === "copy-to") return this.copyRecipe(actor, hostId, recipeId, String(action.host ?? ""), { check: action.check === true });
    const ep = this.manageable(actor, hostId);
    const path = `/host/v1/recipes/${encodeURIComponent(recipeId)}`;
    const result = action.do === "delete" ? await this.hostCall(ep, "DELETE", path, undefined, undefined, DELETE_TIMEOUT)
      : action.do === "change" ? await this.hostCall(ep, "PATCH", path, action.change)
        : action.do === "copy" ? await this.hostCall(ep, "POST", `${path}/copy`, { name: action.name })
          : action.do === "download-parts" ? await this.hostCall(ep, "POST", `${path}/download-parts`, undefined, await this.partsHeader(actor.id, ep, path))
            : await this.hostCall(ep, "POST", `${path}/${action.do}`);
    // A recipe deleted here leaves a tombstone, like a deleted copy, so lists skip it at once.
    const gone = action.do === "delete" ? this.offerings(actor.id, hostId).find((o) => o.modelId === `recipe/${recipeId}`) : undefined;
    if (gone) this.removeOffering(actor, gone.id);
    await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * Copies an image model to another host (host/API.md, "Copying a model to another host"): the source host
   * exports it, the target makes it and downloads the files it can from their hubs, and the rest are carried here,
   * one 32 MiB piece at a time and never written to disk, from the source's models folder into the target's
   * uploads. `check` only asks the target where each file would come from. Copying again carries on. Both hosts
   * must be ones the actor manages.
   */
  async copyRecipe(actor: User, fromId: string, recipeId: string, toId: string, opts: { check?: boolean } = {}): Promise<unknown> {
    const from = this.manageable(actor, fromId);
    const to = this.manageable(actor, toId);
    if (from.id === to.id) throw new Error("choose another host to copy it to");
    const bundle = await this.hostCall(from, "GET", `/host/v1/recipes/${encodeURIComponent(recipeId)}/export`).catch((e: HostRefused) => {
      throw e.code === "not_found" && !/recipe/i.test(e.message) ? new HostRefused("refused", `Update ${from.name} to copy its models.`) : e;
    }) as { files?: { origin?: { source?: string } | null }[] };
    const hubs = new Set((bundle.files ?? []).map((f) => f.origin?.source));
    const result = await this.hostCall(to, "POST", "/host/v1/recipes/import", { ...bundle, ...(opts.check ? { check: true } : {}) }, this.partsTokens(actor.id, hubs), 120_000).catch((e: HostRefused) => {
      throw e.code === "not_found" ? new HostRefused("refused", `Update ${to.name} to copy models to it.`) : e;
    }) as { copies?: { file: string; name: string; size: number; to: string }[] };
    if (opts.check) return result;
    for (const c of result.copies ?? []) void this.carry(from, to, c);
    await this.rediscover(actor, toId);
    return result;
  }

  /** Files lyricad carries, or carried, from one host to another, by the target's upload: the source's name, and why it stopped. */
  private readonly carrying = new Map<string, { from: string; error?: string }>();

  /**
   * Carries one file from a host's models folder to another host's uploads: each piece read from the source and
   * passed on as it came, five tries a piece. Stopped, the upload waits on the target: copying again carries on.
   */
  private async carry(from: Endpoint, to: Endpoint, c: { file: string; name: string; size: number }): Promise<void> {
    let d: { id: string; received: number; state: string };
    try {
      d = (await this.hostCall(to, "POST", "/host/v1/uploads", { name: c.name, size: c.size })) as typeof d;
    } catch {
      return;
    }
    const key = `${to.id}/${d.id}`;
    if (this.carrying.has(key) && !this.carrying.get(key)!.error && d.state === "uploading") return;
    this.carrying.set(key, { from: from.name });
    let tries = 0;
    while (d.state === "uploading" && d.received < c.size) {
      try {
        const q = new URLSearchParams({ file: c.file, offset: String(d.received), length: String(CARRY_PIECE) });
        const piece = await this.hostBytes(from, `/host/v1/parts/content?${q}`);
        d = (await this.hostCall(to, "PUT", `/host/v1/uploads/${d.id}?offset=${d.received}`, piece, { "content-type": "application/octet-stream" }, 120_000)) as typeof d;
        tries = 0;
      } catch (e) {
        if (++tries >= 5) {
          this.carrying.set(key, { from: from.name, error: (e as Error).message });
          return;
        }
        // The target says where it stands, so the next try starts from there.
        const now = listIn<typeof d>(await this.hostCall(to, "GET", "/host/v1/downloads").catch(() => ({})), "downloads")?.find((x) => x.id === d.id);
        if (now) d = now;
      }
    }
    this.carrying.set(key, { from: from.name });
  }

  /** A host's answer as bytes: a piece of a file it reads out. */
  private async hostBytes(ep: Endpoint, path: string): Promise<Uint8Array> {
    const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}${path}`, { signal: AbortSignal.timeout(120_000) }).catch(() => {
      throw new HostRefused("unreachable", `${ep.name} can't be reached.`);
    });
    const err = await hostError(res);
    if (err) throw new HostRefused(err.code, err.message);
    if (!res.ok) throw new HostRefused("error", `${ep.name} answered ${res.status}`);
    return new Uint8Array(await res.arrayBuffer());
  }

  /**
   * Host management passed through as the host defines it: loading,
   * unloading and pinning models, GPU settings and placements, scanning.
   * Only these paths; a shared host needs an administrator.
   */
  async manageHost(actor: User, hostId: string, method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<unknown> {
    if (!MANAGE.some((re) => re.test(path.split("?")[0]!))) throw new Error(`${path} isn't host management Lyrica passes on`);
    const removeTranslation = method === "DELETE" && path.split("?")[0] === "/host/v1/starters/headless-koharu";
    const result = await this.hostCall(this.manageable(actor, hostId), method, path, body, undefined, removeTranslation ? DELETE_TIMEOUT : undefined);
    // Koharu requires every part. If the host kept all of them (e.g. installed by hand), it still serves the model.
    if (removeTranslation && listIn<string>(result, "deleted")?.length) {
      const removed = this.offerings(actor.id, hostId).find((o) => o.modelId === "koharu");
      if (removed) this.removeOffering(actor, removed.id);
    }
    // A saved, changed or restored workflow changes its recipes: the image lists read them again.
    if (method !== "GET" && WORKFLOWS.test(path.split("?")[0]!) && !path.endsWith("/import")) await this.rediscover(actor, hostId);
    return result;
  }

  /**
   * A host model's placement and serving settings (host/API.md), with the
   * context length it is served with, its maximum, the KV cache at that
   * context, and what the model's card recommends. Anyone who can use the
   * host may read them.
   */
  async servingSettings(userId: string, offeringId: string): Promise<ServingEntry> {
    const { endpoint, offering } = this.hostOffering(userId, offeringId);
    return this.hostCall(endpoint, "GET", `/host/v1/models/settings?${new URLSearchParams({ model: offering.modelId })}`) as Promise<ServingEntry>;
  }

  /**
   * Saves a host model's settings, whole; the host refuses a placement that
   * can't work, with the reason, and a stretch above the one the card
   * documents unless `anyway`. The served context becomes the offering's
   * context window at once. A shared host needs an administrator.
   */
  async setServingSettings(actor: User, offeringId: string, settings: Record<string, unknown>, opts: { anyway?: boolean } = {}): Promise<unknown> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    const entry = await this.hostCall(endpoint, "PUT", "/host/v1/models/settings", { model: offering.modelId, settings, ...(opts.anyway ? { anyway: true } : {}) });
    await this.rediscover(actor, endpoint.id);
    return entry;
  }

  /**
   * Looks up a host model's recommended settings on its card, through the
   * host's fetch service: from the repository it was downloaded from, the
   * one its GGUF names, or `repo` (owner/name, modelscope:owner/name or a
   * link). Only the repository's name leaves the host, with the user's hub
   * token for that hub. A shared host needs an administrator.
   */
  async lookupRecommended(actor: User, offeringId: string, repo?: string): Promise<ServingEntry> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    const hub: Hub = repo && /^(modelscope:|https?:\/\/(www\.)?modelscope\.cn\/)/.test(repo.trim()) ? "modelscope" : "huggingface";
    // The token says which hub it is for, so the host never sends it to the other.
    const token = this.hubHeader(actor.id, hub);
    return this.hostCall(endpoint, "POST", "/host/v1/models/lookup", { model: offering.modelId, ...(repo ? { repo } : {}) },
      token ? { ...token, "x-hub": hub } : undefined, 60_000) as Promise<ServingEntry>;
  }

  /**
   * The hosts a thread's download tools may download to: the ones the user
   * can manage, and none at all for a private or local-only thread, since a
   * download is an outside call.
   */
  downloadHosts(actor: User, ctx: CallContext): { id: string; name: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.api === "host" && (!endpoint.shared || admin))
      .map(({ endpoint }) => ({ id: endpoint.id, name: endpoint.name }));
  }

  /**
   * The host text models a thread's `models` tool may name: on hosts the
   * user can manage, and none at all for a private or local-only thread,
   * since a lookup is an outside call.
   */
  hostCopies(actor: User, ctx: CallContext): { offering: string; name: string; host: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.api === "host" && (!endpoint.shared || admin))
      .flatMap(({ endpoint, offerings }) => offerings
        .filter((o) => o.status === "listed" && !o.recipe && !o.embedding && !o.rerank && !o.transcribe && !o.speak && !o.image && !o.translates)
        .map((o) => ({ offering: o.id, name: o.identity?.basename ?? o.modelId.split("/").pop()!.replace(/\.gguf$/, ""), host: endpoint.name })));
  }

  /**
   * LM Studio models on the user's own network, which a thread's `models`
   * tool may load again with another context: none for a private or
   * local-only thread, like hostCopies.
   */
  /**
   * The model hosts whose custom workflows a thread's `models` tool may read and change: those the actor
   * manages (an administrator for a shared one) that run ComfyUI workflows; none for a private or local-only thread.
   */
  workflowHosts(actor: User, ctx: CallContext): { id: string; name: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint, offerings }) => endpoint.api === "host" && (!endpoint.shared || admin) && offerings.some((o) => o.recipe))
      .map(({ endpoint }) => ({ id: endpoint.id, name: endpoint.name }));
  }

  localCopies(actor: User, ctx: CallContext): { offering: string; name: string; host: string }[] {
    if (isRestricted(ctx)) return [];
    const admin = !!this.users.get(actor.id)?.admin;
    return this.allowed(ctx)
      .filter(({ endpoint }) => endpoint.kind === "local" && endpoint.api !== "host" && !isPlan(endpoint.api) && (!endpoint.shared || admin))
      .flatMap(({ endpoint, offerings }) => offerings
        .filter((o) => o.status === "listed" && o.lmStudio && !o.embedding && !o.rerank && !o.transcribe && !o.speak && !o.image && !o.translates)
        .map((o) => ({ offering: o.id, name: o.modelId, host: endpoint.name })));
  }

  /** An LM Studio model's loaded context and its maximum; null when its server isn't LM Studio. */
  async localContext(userId: string, offeringId: string): Promise<{ served?: number; max?: number } | null> {
    const o = this.offering(userId, offeringId);
    if (!o || o.endpoint.kind !== "local" || o.endpoint.api === "host" || isPlan(o.endpoint.api)) return null;
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    return m ? { ...(m.instances[0]?.context ? { served: m.instances[0].context } : {}), ...(m.maxContext ? { max: m.maxContext } : {}) } : null;
  }

  /**
   * Reads again what LM Studio says of a model before a request: the context
   * it is loaded with, whether it has vision, and how it thinks. Each is kept
   * when it changed, so a load made in LM Studio itself is planned by from the
   * next request, and a model stored before discovery read vision or thinking
   * sees and thinks from then on. An unloaded model keeps its context. Nothing happens for other
   * servers, or when LM Studio doesn't answer within `timeoutMs`.
   */
  async refreshServed(userId: string, offeringId: string, timeoutMs = 1500): Promise<void> {
    const o = this.offering(userId, offeringId);
    if (!o?.offering.lmStudio) return;
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey, timeoutMs);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    if (!m) return;
    const served = m.instances[0]?.context;
    const parallel = m.instances[0]?.parallel;
    const update = (db: Db) => {
      const row = db.prepare("SELECT found FROM offerings WHERE id = ?").get(offeringId) as { found: string } | undefined;
      const found = row && JSON.parse(row.found) as DiscoveredModel;
      if (!found) return;
      const next: DiscoveredModel = { ...found, ...(served ? { servedContext: served } : {}), ...(parallel ? { servedParallel: parallel } : {}), ...(m.vision !== undefined ? { vision: m.vision } : {}) };
      if (m.reasoning) {
        next.reasoning = m.reasoning.levels;
        if (m.reasoning.canTurnOff) delete next.alwaysThinks;
        else next.alwaysThinks = true;
      }
      if (next.servedContext !== found.servedContext || next.servedParallel !== found.servedParallel || next.vision !== found.vision || String(next.reasoning) !== String(found.reasoning) || next.alwaysThinks !== found.alwaysThinks) db.prepare("UPDATE offerings SET found = ? WHERE id = ?").run(JSON.stringify(next), offeringId);
    };
    if (o.endpoint.shared) update(this.self());
    else this.withUser(userId, update);
  }

  /** Local endpoints read again since this daemon started (`rereadLocal`). */
  private reread = new Set<string>();

  /**
   * Reads the user's local endpoints again, once per daemon run, so what
   * discovery has learned to read since an offering was stored reaches it.
   * A shared endpoint is read as an administrator. Cloud and plan endpoints
   * aren't: their lists are long and rate limited. A server that doesn't
   * answer is tried again at the next user's unlock.
   */
  async rereadLocal(actor: User): Promise<void> {
    const admin = this.users.all().find((u) => u.admin);
    for (const ep of this.endpoints(actor.id)) {
      if (ep.kind !== "local" || isPlan(ep.api) || this.reread.has(ep.id)) continue;
      const as = ep.shared ? admin : actor;
      if (!as) continue;
      this.reread.add(ep.id);
      await this.discover(as, ep.id).catch(() => this.reread.delete(ep.id));
    }
  }

  /** When each endpoint's list was last read this run, by discovery or `rereadDaily`. */
  private readonly readAt = new Map<string, number>();
  private readingDaily?: Promise<void>;

  /**
   * Reads again, one at a time, every endpoint whose list hasn't been read
   * for a day, for each unlocked user with Read model lists daily on: their
   * own endpoints, and the shared ones when they are an administrator. Only
   * the list is read, never a model: one no longer listed is marked missing,
   * as by Refresh, and goes to Clean up when it's gone. Paused and signed-out
   * endpoints wait. One that doesn't answer is tried again a day later.
   */
  rereadDaily(now = Date.now()): Promise<void> {
    this.readingDaily ??= (async () => {
      for (const u of this.users.all()) {
        if (!this.keyring.hasUserKey(u.id) || !this.readDaily(u.id)) continue;
        for (const ep of this.endpoints(u.id)) {
          if (ep.pausedAt || ep.signedOut || (ep.shared && !u.admin) || now - (this.readAt.get(ep.id) ?? 0) < DAY) continue;
          this.readAt.set(ep.id, now);
          await this.rediscover(u, ep.id);
        }
      }
    })().finally(() => { this.readingDaily = undefined; });
    return this.readingDaily;
  }

  /**
   * Loads an LM Studio model again with another context, for everyone using
   * it, then reads the endpoint again so the offering plans by it. A shared
   * endpoint needs an administrator; LM Studio's own refusal is the error.
   */
  async loadLocalContext(actor: User, offeringId: string, contextLength: number): Promise<void> {
    const o = this.offering(actor.id, offeringId);
    if (!o || o.endpoint.kind !== "local" || o.endpoint.api === "host" || isPlan(o.endpoint.api)) throw new NoModel(`no model ${offeringId} on LM Studio`);
    if (o.endpoint.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can reload a model on a shared endpoint");
    const lm = await lmStudioModels(o.endpoint.baseUrl, o.endpoint.apiKey);
    const m = lm && lmStudioModel(lm, o.offering.modelId);
    if (!m) throw new Error(`${o.endpoint.name} isn't LM Studio, so its context can't be changed from here`);
    await lmStudioLoad(o.endpoint.baseUrl, o.endpoint.apiKey, m, contextLength);
    await this.rediscover(actor, o.endpoint.id);
  }

  /** Applies a host model's saved settings now (Reload now). A shared host needs an administrator. */
  async reloadModel(actor: User, offeringId: string): Promise<unknown> {
    const { endpoint, offering } = this.hostOffering(actor.id, offeringId);
    this.manageable(actor, endpoint.id);
    return this.hostCall(endpoint, "POST", "/host/v1/models/reload", { model: offering.modelId });
  }

  private hostOffering(userId: string, offeringId: string): { endpoint: Endpoint; offering: Offering } {
    const o = this.offering(userId, offeringId);
    if (!o || o.endpoint.api !== "host") throw new NoModel(`no model ${offeringId} on a model host`);
    if (o.offering.recipe) throw new Error("an image recipe has no serving settings");
    return o;
  }

  /** A host's dashboard (a shared host's only for an administrator), opened directly (it has its own password away from the machine), at the address it last answered on. */
  hostDashboard(actor: User, hostId: string): string {
    const origins = (this.manageable(actor, hostId).addresses ?? []).map(hostOrigin);
    const last = this.reached.get(hostId);
    return `${last && origins.includes(last) ? last : origins[0]}/`;
  }

  /** A host the actor may manage: any they can see, but a shared one only as an administrator. */
  private manageable(actor: User, hostId: string): Endpoint {
    const ep = this.needHost(actor.id, hostId);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    return ep;
  }

  /** The tokens for a recipe's missing parts: the hubs they come from. */
  private async partsHeader(userId: string, ep: Endpoint, path: string): Promise<Record<string, string> | undefined> {
    const r = (await this.hostCall(ep, "GET", path)) as { parts?: { missing?: { source?: string } | null }[] };
    return this.partsTokens(userId, new Set((r.parts ?? []).map((p) => p.missing?.source)));
  }

  /**
   * Parts from several hubs: Hugging Face's token (else ModelScope's) as x-hub-token, and Civitai's apart as
   * x-civitai-token, so the host sends each only to its own hub's parts.
   */
  private partsTokens(userId: string, hubs: Set<string | undefined>): Record<string, string> | undefined {
    const hub = hubs.has("huggingface") ? "huggingface" : hubs.has("modelscope") ? "modelscope" : undefined;
    const civitai = hubs.has("civitai") ? this.tokenFor(userId, "civitai") : undefined;
    const headers = { ...(hub ? this.hubHeader(userId, hub) : {}), ...(civitai ? { "x-civitai-token": civitai } : {}) };
    return Object.keys(headers).length ? headers : undefined;
  }

  private hubHeader(userId: string, hub: string): Record<string, string> | undefined {
    const token = this.tokenFor(userId, hub);
    return token ? { "x-hub-token": token } : undefined;
  }

  // --- Sampling ---

  /**
   * An offering's settings for one user, with where each comes from: the
   * shared offering's values (self.db), then the user's own (user.db), which
   * win. Unset values are absent and never sent. Also its context window and
   * where that comes from.
   */
  offeringSettings(userId: string, offeringId: string): {
    values: AnswerSettings; sources: Partial<Record<keyof AnswerSettings, SettingSource>>;
    /** Saved values this endpoint's API doesn't take, so they aren't sent. */
    dropped: (keyof AnswerSettings)[];
    /** The sampling the model reports as its own, which applies where nothing is set; absent where it reports none. */
    defaults: ModelDefaults;
    /** "assumed" when nothing says how long the window is (DEFAULT_CONTEXT). */
    contextWindow: { value: number; source: "host" | "hand" | "discovered" | "assumed" };
  } {
    const o = this.offering(userId, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const read = (db: Db) => {
      const row = db.prepare("SELECT settings FROM offering_settings WHERE offering = ?").get(offeringId) as { settings: string } | undefined;
      return row ? (JSON.parse(row.settings) as AnswerSettings) : {};
    };
    const shared = o.endpoint.shared ? read(this.self()) : {};
    const yours = this.withUser(userId, read);
    const values: AnswerSettings = { ...shared, ...yours };
    // A voice is chosen per language: yours for one language leaves the shared one for another.
    if (shared.voices && yours.voices) values.voices = { ...shared.voices, ...yours.voices };
    const sources = Object.fromEntries(ANSWER_SETTINGS.filter((k) => values[k] !== undefined).map((k) => [k, k in yours ? "yours" : "shared"]));
    const db = o.endpoint.shared ? this.self() : undefined;
    const raw = (db ? db.prepare("SELECT found, hand FROM offerings WHERE id = ?").get(offeringId)
      : this.withUser(userId, (u) => u.prepare("SELECT found, hand FROM offerings WHERE id = ?").get(offeringId))) as { found: string; hand: string };
    const hand = JSON.parse(raw.hand).contextWindow as number | undefined;
    const found = JSON.parse(raw.found).contextWindow as number | undefined;
    const served = JSON.parse(raw.found).servedContext as number | undefined;
    const accepted = acceptedSettings(o.endpoint);
    return {
      values, sources, dropped: ANSWER_SETTINGS.filter((k) => values[k] !== undefined && !accepted.includes(k)),
      defaults: (JSON.parse(raw.found).defaults as ModelDefaults | undefined) ?? {},
      contextWindow: served ? { value: served, source: "host" } : hand ? { value: hand, source: "hand" } : found ? { value: found, source: "discovered" } : { value: DEFAULT_CONTEXT, source: "assumed" },
    };
  }

  /**
   * Saves settings for an offering. `shared` sets a shared offering's values
   * for everyone (administrators only); `mine` sets the user's own: for their
   * offering, or over a shared one's for them alone. null clears a value.
   */
  setOfferingSettings(actor: User, offeringId: string, change: Record<string, unknown>, scope: "shared" | "mine" = "mine"): void {
    const o = this.offering(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    const checked = checkSettings(change);
    if (scope === "shared" && !o.endpoint.shared) throw new Error("only a shared model has shared settings");
    if (scope === "shared" && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change a shared model's settings");
    const apply = (db: Db) => {
      const row = db.prepare("SELECT settings FROM offering_settings WHERE offering = ?").get(offeringId) as { settings: string } | undefined;
      const next: Record<string, unknown> = row ? JSON.parse(row.settings) : {};
      for (const [k, v] of Object.entries(checked)) if (v === null) delete next[k]; else next[k] = v;
      if (Object.keys(next).length) db.prepare("INSERT OR REPLACE INTO offering_settings (offering, settings) VALUES (?, ?)").run(offeringId, JSON.stringify(next));
      else db.prepare("DELETE FROM offering_settings WHERE offering = ?").run(offeringId);
    };
    if (scope === "shared") apply(this.self()); else this.withUser(actor.id, apply);
  }

  // --- Model hosts ---

  /**
   * Pairs a model host (host/PAIRING.md) from its addresses and the code its
   * dashboard shows, and pins its key. Hosts are always local. A shared host
   * needs an administrator; a personal one is visible to its user only.
   * With `endpointId`, pairs an existing host again (its key changed),
   * keeping every ID.
   */
  async pairHost(actor: User, input: { name: string; addresses: string[]; code: string }, opts: { shared?: boolean; endpointId?: string } = {}): Promise<Endpoint> {
    checkName(input.name);
    const addresses = checkAddresses(input.addresses);
    const existing = opts.endpointId ? this.endpoint(actor.id, opts.endpointId) : undefined;
    if (opts.endpointId && existing?.api !== "host") throw new Error(`no model host ${opts.endpointId}`);
    const shared = existing ? existing.shared : !!opts.shared;
    if (shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can pair a shared model host");
    // Before pairing, so a taken name doesn't use up the code and leave the host pinned while Lyrica pins nothing.
    if (!existing && this.endpoints(actor.id).some((e) => e.name === input.name && e.shared === shared)) throw new Error(`endpoint ${input.name} already exists`);
    const name = selfName(this.self());
    const paired = await pair(lyricaIdentity(this.self(), name), addresses, input.code, `${name} (${input.name})`);
    const baseUrl = `${hostOrigin(addresses[0]!)}/v1`;
    const id = existing?.id ?? randomUUID();
    this.place(actor, shared, (db) => {
      if (existing) {
        db.prepare("UPDATE endpoints SET addresses = ?, pin = ?, base_url = ?, down_since = NULL WHERE id = ?").run(JSON.stringify(addresses), paired.fingerprint, baseUrl, id);
        return;
      }
      if (db.prepare("SELECT 1 FROM endpoints WHERE name = ?").get(input.name)) throw new Error(`endpoint ${input.name} already exists`);
      db.prepare("INSERT INTO endpoints (id, name, kind, api, base_url, api_key, created_at, addresses, pin) VALUES (?, ?, 'local', 'host', ?, NULL, ?, ?, ?)")
        .run(id, input.name, baseUrl, new Date().toISOString(), JSON.stringify(addresses), paired.fingerprint);
    });
    if (!shared) this.withUser(actor.id, (db) => this.index(actor.id, db));
    this.health.delete(id);
    this.unpaired.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Changes a host's addresses. Trust stays with its key, and its IDs stay as they are. */
  setHostAddresses(actor: User, id: string, addresses: string[]): Endpoint {
    const list = checkAddresses(addresses);
    this.write(actor, id, (db) => {
      if ((db.prepare("SELECT api FROM endpoints WHERE id = ?").get(id) as { api: string }).api !== "host") throw new Error("only a model host has addresses");
      db.prepare("UPDATE endpoints SET addresses = ?, base_url = ? WHERE id = ?").run(JSON.stringify(list), `${hostOrigin(list[0]!)}/v1`, id);
    });
    this.health.delete(id);
    return this.endpoint(actor.id, id)!;
  }

  /** Makes this server's identity now if it has none yet, so a settings backup can carry it. */
  ensureIdentity(): void {
    lyricaIdentity(this.self(), selfName(this.self()));
  }

  /** Lets go of every host's connection and health, after a settings import changed endpoints or this server's identity: each is made again at its next call. */
  forgetHosts(): void {
    this.fetches.clear();
    this.health.clear();
    this.unpaired.clear();
  }

  /** The fetch that reaches a host over mutual TLS with its pinned key; undefined for a plain endpoint. */
  fetchFor(ep: Endpoint): typeof fetch | undefined {
    if (ep.api !== "host") return undefined;
    const key = `${ep.id}\u0000${ep.fingerprint}\u0000${(ep.addresses ?? []).join(",")}`;
    let f = this.fetches.get(key);
    if (!f) {
      f = hostFetch(lyricaIdentity(this.self(), selfName(this.self())), { addresses: ep.addresses ?? [], pin: ep.fingerprint ?? "" }, (_, code) => {
        this.reportDown(ep.id);
        if (code === "unpaired") this.unpaired.add(ep.id);
      }, (origin) => this.reached.set(ep.id, origin));
      this.fetches.set(key, f);
    }
    return f;
  }

  /** A host's status (host/API.md): GPUs, roles, loaded and pinned models, VRAM, queue. Anyone who can use the host may read it. */
  async hostStatus(userId: string, id: string): Promise<unknown> {
    return this.hostCall(this.needHost(userId, id), "GET", "/host/v1/status");
  }

  /**
   * An endpoint's state for the Models page, within a budget: one the router
   * saw down in the last HEALTH_MS isn't asked again, and nothing waits more
   * than `budgetMs`, so a host that's off doesn't hold the page; a host
   * that is updating is asked anyway: every look marks it down, so the
   * cache would hold the page on one step of the update. A cloud
   * endpoint whose provider would be probed is asked at most every
   * CLOUD_PAGE_PROBE_MS — its last answer stands in between — so the shell's
   * 30 s poll of this page doesn't spend a real request on it more often;
   * local endpoints and plans (which answer from their sign-in, no request)
   * keep HEALTH_MS.
   */
  async pageStatus(userId: string, endpointId: string, budgetMs = 3000): Promise<{ state: "up" | "down"; warning?: string; status?: unknown; error?: string; unpaired?: true }> {
    const ep = this.endpoint(userId, endpointId);
    if (!ep) throw new Error(`no endpoint ${endpointId}`);
    const unpaired = () => (this.unpaired.has(ep.id) ? { unpaired: true as const } : {});
    const h = this.health.get(ep.id);
    // A host that is updating or moving its models folder is asked every time, so the page follows its steps and sees it back.
    const away = this.awayStatus.get(ep.id);
    if (h && !h.up && Date.now() - h.at < HEALTH_MS && !(away && updating(away))) {
      return away ? { state: "down", status: away } : { state: "down", error: `${ep.name} is down`, ...unpaired() };
    }
    // A cloud endpoint that would be probed over the network keeps its last answer, up or down, for CLOUD_PAGE_PROBE_MS.
    if (h && ep.kind === "cloud" && !isPlan(ep.api) && Date.now() - h.at < CLOUD_PAGE_PROBE_MS) {
      return h.up ? { state: "up", ...unpaired() } : { state: "down", error: `${ep.name} is down`, ...unpaired() };
    }
    const warning = ep.kind === "local" ? Promise.race([localWarning(ep), new Promise<undefined>((r) => setTimeout(() => r(undefined), budgetMs).unref())]) : undefined;
    if (ep.api !== "host") {
      const state = await this.answers(userId, ep, budgetMs);
      this.seen(ep, state === "up", userId);
      const w = await warning;
      return w ? { state, warning: w } : { state };
    }
    try {
      const status = await this.hostCall(ep, "GET", "/host/v1/status", undefined, undefined, budgetMs);
      this.unpaired.delete(ep.id);
      // Updating counts as down: it pauses and restarts on its way.
      const state = (status as { state?: string }).state === "running" && !updating(status) ? "up" : "down";
      if (state === "up") this.awayStatus.delete(ep.id); else this.awayStatus.set(ep.id, status);
      this.seen(ep, state === "up", userId);
      const w = await warning;
      return { state, status, ...(w ? { warning: w } : {}) };
    } catch (e) {
      this.seen(ep, false, userId);
      // A host restarts while it updates: the page keeps showing the update.
      const prior = this.awayStatus.get(ep.id);
      if (prior && updating(prior)) return { state: "down", status: prior };
      this.awayStatus.delete(ep.id);
      return { state: "down", error: (e as Error).message, ...unpaired() };
    }
  }

  /** Pauses, resumes or restarts a host, and answers its whole status after. A shared host needs an administrator. */
  async hostControl(actor: User, id: string, action: "pause" | "resume" | "restart"): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (!["pause", "resume", "restart"].includes(action)) throw new Error("a host can be paused, resumed or restarted");
    await this.hostCall(ep, "POST", `/host/v1/${action}`);
    // The host answers only its state; the page needs its GPUs and models too.
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    if ((status as { state?: string }).state === "running") {
      this.awayStatus.delete(ep.id);
      this.health.delete(ep.id);
    } else {
      this.awayStatus.set(ep.id, status);
      this.reportDown(ep.id);
    }
    return status;
  }

  /**
   * Asks a model host to update itself to a release, Lyrica's own running one
   * (host/README.md, "Updates"). The host's updater checks the tag again; the
   * host pauses while it updates and reports its progress in its status.
   */
  async hostUpdate(actor: User, id: string, release: { tag?: string; commit: string }): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (release.tag !== undefined && !/^update\/[A-Za-z0-9._-]{1,64}$/.test(release.tag)) throw new Error("a host updates to an update/… tag");
    if (!/^[0-9a-f]{40}$/.test(release.commit)) throw new Error("a host updates to a full commit");
    // The commit pins what the tag must point at; alone, it is Lyrica's latest merge.
    await this.hostCall(ep, "POST", "/host/v1/update", { ...(release.tag ? { tag: release.tag } : {}), commit: release.commit });
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    // It pauses and restarts as it updates: chats go elsewhere meanwhile.
    this.awayStatus.set(ep.id, status);
    this.reportDown(ep.id);
    return status;
  }

  /**
   * Asks a model host to move to another models folder, a path on the host
   * machine (host/README.md, "The models folder"). The host's updater checks
   * the folder as root, pauses the host and restarts it on the new folder.
   */
  async hostModelsFolder(actor: User, id: string, path: string): Promise<unknown> {
    const ep = this.needHost(actor.id, id);
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can manage a shared model host");
    if (!path.startsWith("/")) throw new Error("the models folder is an absolute path on the host machine");
    await this.hostCall(ep, "POST", "/host/v1/models-folder", { path });
    const status = await this.hostCall(ep, "GET", "/host/v1/status");
    // It pauses and restarts as it moves: chats go elsewhere meanwhile.
    this.awayStatus.set(ep.id, status);
    this.reportDown(ep.id);
    return status;
  }

  private needHost(userId: string, id: string): Endpoint {
    const ep = this.endpoint(userId, id);
    if (!ep || ep.api !== "host") throw new NoModel(`no model host ${id}`);
    return ep;
  }

  /** One call to a host's API, with its error as a plain reason. */
  /** A call to a host's management API: a JSON body, or bytes (an upload's piece) sent as they are. */
  private async hostCall(ep: Endpoint, method: string, path: string, body?: unknown, headers?: Record<string, string>, timeoutMs = 30_000): Promise<unknown> {
    const raw = body instanceof Uint8Array;
    const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}${path}`, {
      method, signal: AbortSignal.timeout(timeoutMs),
      headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: raw ? (body as unknown as NonNullable<RequestInit["body"]>) : JSON.stringify(body) }),
    }).catch((e: Error) => {
      // A host that can't be reached, or doesn't answer in time, is a plain reason, not an internal error.
      throw new HostRefused("unreachable", `${ep.name} can't be reached${e.name === "TimeoutError" ? " (it didn't answer in time)" : ""}.`);
    });
    const err = await hostError(res);
    if (err) throw new HostRefused(err.code, err.message);
    if (!res.ok) throw new HostRefused("error", `${ep.name} answered ${res.status}`);
    return res.json();
  }

  /** Up when the host answers its status and is running; paused, pausing and restarting count as down. */
  private async hostUp(ep: Endpoint, timeoutMs = 5000): Promise<"up" | "down"> {
    try {
      const res = await this.fetchFor(ep)!(`${hostOrigin(ep.addresses![0]!)}/host/v1/status`, { signal: AbortSignal.timeout(timeoutMs) });
      if (!res.ok) return "down";
      return ((await res.json()) as { state?: string }).state === "running" ? "up" : "down";
    } catch {
      return "down";
    }
  }

  /** A host's text models, from its library (host/API.md "Models"). */
  private async hostModels(ep: Endpoint): Promise<DiscoveredModel[]> {
    const list = listIn<{
      id: string; kind?: string; server?: string; sha256?: string | null; contextLength?: number | null; parallel?: number | null; size?: number; downloaded?: boolean; identity?: ModelIdentity | null; sampling?: Record<string, unknown> | null;
      loras?: { file?: unknown; strength?: unknown }[];
      capabilities?: { tools?: boolean; vision?: boolean; embedding?: boolean; reasoning?: string[] | null; opensThinking?: boolean; efforts?: Record<string, unknown>; transcribe?: boolean; speak?: { voices?: unknown; instruct?: unknown } | null };
    }>(await this.hostCall(ep, "GET", "/host/v1/models"), "models");
    if (!list) throw new Error(`${ep.name} didn't return a model list`);
    // Image and video models are recipes: only confirmed ones become offerings, so a proposal never resolves.
    // A recipe that does nothing Lyrica can ask for isn't one, so it never shows as a chat model.
    const recipes = (listIn<{ id: string; name: string; state: string; does?: string[]; useFor?: Offering["useFor"]; mask?: boolean; references?: number; takesLoras?: unknown; video?: { longestSeconds?: unknown; audio?: unknown } }>(await this.hostCall(ep, "GET", "/host/v1/recipes?state=confirmed").catch(() => []), "recipes") ?? [])
      .filter((r) => r?.state === "confirmed" && r.does?.some((a) => RECIPE_ACTIONS.includes(a))).map((r) => ({
        modelId: `recipe/${r.id}`, recipe: r.name, useFor: r.useFor ?? "both", ...(r.does?.includes("create") ? { image: true } : {}), ...(r.does?.includes("edit") ? { edit: true, ...(typeof r.mask === "boolean" ? { mask: r.mask } : {}) } : {}), ...(r.does?.includes("upscale") ? { upscale: true, ...(r.does.includes("upscale_video") ? { upscalesClips: true } : {}) } : {}),
        ...((r.does?.includes("create") || r.does?.includes("edit")) && typeof r.references === "number" ? { references: r.references } : {}),
        ...(r.does?.includes("video") ? { video: true } : {}), ...(r.does?.includes("animate") ? { animate: true } : {}),
        ...(r.does?.includes("motion") ? { motion: true } : {}), ...(r.does?.includes("edit_video") ? { videoEdit: true } : {}), ...(r.does?.includes("extend") ? { extend: true } : {}),
        ...(typeof r.video?.longestSeconds === "number" && r.video.longestSeconds > 0 ? { longestSeconds: r.video.longestSeconds } : {}),
        ...(r.video?.audio === true ? { sound: true } : {}),
        ...(Array.isArray(r.takesLoras) && r.takesLoras.length ? { loras: r.takesLoras.filter((f): f is string => typeof f === "string") } : {}),
      } as DiscoveredModel));
    return [...list.filter((m) => typeof m?.id === "string" && m.kind !== "image").map((m) => {
      const levels = (m.capabilities?.reasoning ?? []).filter((l) => l !== "off");
      // A thinking switch in the chat template is on or off: one level.
      const reasoning = levels.filter((l): l is "low" | "medium" | "high" => ["low", "medium", "high"].includes(l));
      return {
        modelId: m.id,
        ...(m.server === "llamacpp" ? { server: "llama.cpp" } : m.server === "vllm" ? { server: "vllm" } : {}),
        ...(m.contextLength ? { servedContext: m.contextLength } : {}),
        ...(m.parallel ? { servedParallel: m.parallel } : {}),
        ...(m.capabilities?.tools !== undefined ? { tools: !!m.capabilities.tools } : {}),
        ...(m.capabilities?.vision !== undefined ? { vision: !!m.capabilities.vision } : {}),
        ...(m.capabilities?.embedding || m.kind === "embedding" ? { embedding: true } : {}),
        ...(m.kind === "rerank" ? { rerank: true } : {}),
        ...(m.kind === "translate" ? { translates: true } : {}),
        ...(m.capabilities?.transcribe || m.kind === "transcribe" ? { transcribe: true } : {}),
        ...(m.capabilities?.speak ? { speak: { voices: hostVoices(m.capabilities.speak.voices), ...(m.capabilities.speak.instruct === true ? { instruct: true as const } : {}) } } : {}),
        ...(levels.length ? { reasoning: reasoning.length ? reasoning : ["medium"] as "medium"[] } : {}),
        // Effort levels with no off (GLM-5.3's template thinks at max without one): off thinks at medium, with a note.
        ...(levels.length && !m.capabilities?.reasoning?.includes("off") ? { alwaysThinks: true } : {}),
        // The template's own words for the levels, so the thinking picker names what the model is given.
        ...(m.capabilities?.efforts ? { levelNames: Object.fromEntries((["low", "medium", "high"] as const).flatMap((l) => typeof m.capabilities!.efforts![l] === "string" ? [[l, m.capabilities!.efforts![l] as string]] : [])) } : {}),
        ...(m.capabilities?.opensThinking ? { opensThinking: true } : {}),
        ...(m.sha256 ? { digest: m.sha256 } : {}),
        ...(m.identity ? { identity: m.identity } : {}),
        ...(m.downloaded !== undefined ? { downloaded: !!m.downloaded } : {}),
        ...(m.size ? { size: m.size } : {}),
        ...(m.sampling ? { defaults: modelDefaults((k) => m.sampling![k]) } : {}),
        // The LoRAs it loads (host/API.md "Models"), which a thread may set other strengths for.
        ...(Array.isArray(m.loras) && m.loras.length ? { chatLoras: m.loras.flatMap((l) => typeof l?.file === "string" && typeof l.strength === "number" ? [{ file: l.file, strength: l.strength }] : []) } : {}),
      } as DiscoveredModel;
    }), ...recipes];
  }

  /**
   * A plan answered that its usage limit is reached, until it resets
   * (`until`, or an hour). The router still picks it for every task: a model
   * set to a plan is set so for a reason, so its callers wait for the reset
   * rather than falling back, unless the user chooses to (`fallBackFromLimit`).
   * True when it wasn't already known, so the owner is told once.
   */
  reportPlanLimit(endpointId: string, until?: number): boolean {
    const known = this.planLimitedUntil(endpointId) !== undefined;
    if (!known) this.fallingBack.delete(endpointId);
    const now = Date.now();
    if (until && until > now) {
      this.guessed.delete(endpointId);
      this.limited.set(endpointId, until);
      return !known;
    }
    // No reset given: still limited right after the last guess ran out waits twice as long, so waiting threads don't retry every hour.
    const last = this.guessed.get(endpointId);
    const ms = known ? last?.ms ?? PLAN_LIMIT_MS
      : last && now - last.until < PLAN_LIMIT_AGAIN_MS ? Math.min(PLAN_LIMIT_MAX_MS, last.ms * 2) : PLAN_LIMIT_MS;
    const at = known ? this.limited.get(endpointId)! : now + ms;
    this.guessed.set(endpointId, { ms, until: at });
    this.limited.set(endpointId, at);
    return !known;
  }

  /**
   * The user chose to fall back from a limited plan: until it resets, the
   * router skips it, as for a machine that is away. False when it isn't
   * limited now.
   */
  fallBackFromLimit(endpointId: string): boolean {
    if (this.planLimitedUntil(endpointId) === undefined) return false;
    this.fallingBack.add(endpointId);
    return true;
  }

  /**
   * The user cleared a plan's limit by hand, since it wasn't true: the router
   * uses it again at once, and a later refusal starts from an hour again.
   * False when it isn't a plan the actor can see, or isn't limited now.
   */
  clearPlanLimit(actor: User, endpointId: string): boolean {
    const ep = this.endpoint(actor.id, endpointId);
    if (!ep || !isPlan(ep.api)) return false;
    if (ep.shared && !this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can clear a shared plan's limit");
    const limited = this.planLimitedUntil(endpointId) !== undefined;
    this.limited.delete(endpointId);
    this.guessed.delete(endpointId);
    this.fallingBack.delete(endpointId);
    return limited;
  }

  /** Whether the router skips a limited plan for the user's choice, until it resets. */
  planFallingBack(endpointId: string): boolean {
    if (this.planLimitedUntil(endpointId) !== undefined) return this.fallingBack.has(endpointId);
    this.fallingBack.delete(endpointId);
    return false;
  }

  /** When a plan that reached its usage limit resets, while it is limited. */
  planLimitedUntil(endpointId: string): number | undefined {
    const until = this.limited.get(endpointId);
    return until !== undefined && until > Date.now() ? until : undefined;
  }

  /** A call to the endpoint failed to connect or was refused as away: the router skips it for HEALTH_MS. */
  reportDown(endpointId: string): void {
    this.health.set(endpointId, { up: false, at: Date.now() });
  }

  /** Other offerings of the same model, by name, on endpoints of the same kind: suggested fallbacks and replacements. */
  sameModel(userId: string, offeringId: string): { offeringId: string }[] {
    const c = this.catalog(userId);
    const o = c.offerings.get(offeringId);
    if (!o) return [];
    const kind = c.endpoints.get(o.endpointId)!.kind;
    const name = baseName(o.modelId);
    return [...c.offerings.values()]
      .filter((x) => x.id !== o.id && x.endpointId !== o.endpointId && x.status !== "gone" && c.endpoints.get(x.endpointId)!.kind === kind && !c.endpoints.get(x.endpointId)!.stale && baseName(x.modelId) === name)
      .map((x) => ({ offeringId: x.id }));
  }

  // --- Groups ---

  /** The user's own groups, then the shared ones. */
  groups(userId: string): Group[] {
    return [...this.catalog(userId).groups.values()];
  }

  group(userId: string, id: string): Group | undefined {
    return this.catalog(userId).groups.get(id);
  }

  /**
   * Declares offerings from different endpoints the same model, in order.
   * A shared group (administrators only) takes shared offerings only.
   */
  addGroup(actor: User, input: { name: string; members: string[] }, opts: { shared?: boolean } = {}): Group {
    const members = this.checkMembers(actor.id, input.members, !!opts.shared);
    const name = checkGroupName(input.name);
    const id = randomUUID();
    this.place(actor, !!opts.shared, (db) => {
      db.prepare("INSERT INTO model_groups (id, name, members, created_at) VALUES (?, ?, ?, ?)").run(id, name, JSON.stringify(members), new Date().toISOString());
    });
    if (!opts.shared) this.withUser(actor.id, (db) => this.index(actor.id, db));
    return this.group(actor.id, id)!;
  }

  /** Renames a group, or reorders, adds or removes its members. */
  editGroup(actor: User, id: string, change: { name?: string; members?: string[] }): Group {
    const g = this.group(actor.id, id);
    if (!g) throw new NoModel(`no group ${id}`);
    const members = change.members && this.checkMembers(actor.id, change.members, g.shared);
    const name = change.name === undefined ? g.name : checkGroupName(change.name);
    this.place(actor, g.shared, (db) => {
      db.prepare("UPDATE model_groups SET name = ?, members = ? WHERE id = ?").run(name, JSON.stringify(members ?? g.members), id);
    });
    if (!g.shared) this.withUser(actor.id, (db) => this.index(actor.id, db));
    return this.group(actor.id, id)!;
  }

  /** Undoes a group. Lists that named it drop it, through a tombstone like a removed model. */
  removeGroup(actor: User, id: string): void {
    const g = this.group(actor.id, id);
    if (!g) throw new NoModel(`no group ${id}`);
    this.retire(actor, g.shared, () => [[id, null]], (db) => { db.prepare("DELETE FROM model_groups WHERE id = ?").run(id); });
  }

  /**
   * A group's members side by side, with warnings where they differ in a way
   * that matters: kind, context window, tools, vision, thinking, or a member
   * that is missing, gone or on a stale endpoint.
   */
  groupDetail(userId: string, id: string): { group: Group; members: (Offering & { label: string; kind: "cloud" | "local"; stale: boolean })[]; warnings: string[] } {
    const c = this.catalog(userId);
    const group = c.groups.get(id);
    if (!group) throw new NoModel(`no group ${id}`);
    const members = group.members.flatMap((m) => {
      const o = c.offerings.get(m);
      if (!o) return [];
      const ep = c.endpoints.get(o.endpointId)!;
      return [{ ...o, label: labelOf(ep, o), kind: ep.kind, stale: ep.stale }];
    });
    const warnings: string[] = [];
    const differ = (what: string, f: (m: (typeof members)[number]) => unknown) => {
      if (new Set(members.map((m) => JSON.stringify(f(m) ?? null))).size > 1) warnings.push(`Its copies differ in ${what}.`);
    };
    if (new Set(members.map((m) => m.kind)).size > 1) warnings.push("It mixes local and cloud copies, so as a whole it can only be used in a general preset or a Custom column; elsewhere only the copies of the right kind are used.");
    differ("context window", (m) => m.contextWindow);
    differ("tool support", (m) => m.tools);
    differ("vision", (m) => m.vision);
    differ("thinking", (m) => m.reasoning);
    for (const m of members) {
      if (m.status !== "listed") warnings.push(`${m.label} is ${m.status}.`);
      if (m.stale) warnings.push(`${m.label}'s endpoint hasn't answered for ${STALE_DAYS} days.`);
    }
    if (!members.length) warnings.push("It has no members left.");
    return { group, members, warnings };
  }

  /**
   * Suggested groups, never made automatically: copies on different
   * endpoints of the same kind with the same file checksum (strong) or the
   * same name (weak), not already grouped together.
   */
  groupSuggestions(userId: string): { name: string; members: string[]; strength: "strong" | "weak" }[] {
    const c = this.catalog(userId);
    const live = [...c.offerings.values()].filter((o) => o.status !== "gone" && !c.endpoints.get(o.endpointId)!.stale);
    const out: { name: string; members: string[]; strength: "strong" | "weak" }[] = [];
    const covered = (ids: string[]) => [...c.groups.values()].some((g) => ids.every((id) => g.members.includes(id)));
    const bucket = (key: (o: Offering) => string | undefined, strength: "strong" | "weak") => {
      const by = new Map<string, Offering[]>();
      for (const o of live) {
        const k = key(o);
        if (!k) continue;
        const b = `${c.endpoints.get(o.endpointId)!.kind}\u0000${k}`;
        by.set(b, [...(by.get(b) ?? []), o]);
      }
      for (const list of by.values()) {
        // One copy per endpoint: the first.
        const one = list.filter((o, i) => list.findIndex((x) => x.endpointId === o.endpointId) === i);
        const ids = one.map((o) => o.id);
        if (one.length > 1 && !covered(ids) && !out.some((s) => ids.every((id) => s.members.includes(id)))) out.push({ name: baseName(one[0]!.modelId), members: ids, strength });
      }
    };
    bucket((o) => o.digest, "strong");
    // Same entry in the library, never a flagged or separated copy: a finetune is never suggested for its base's group.
    bucket((o) => { const id = copyIdentity(o); return id.flagged || id.key.startsWith("copy:") ? undefined : id.key; }, "weak");
    return out;
  }

  // --- Clean up, redirects and tombstones ---

  /**
   * Stale endpoints, gone models and empty groups this user can see, with
   * where their own lists (and shared groups) use them and how many other
   * users' lists do.
   */
  cleanup(userId: string): CleanupItem[] {
    const c = this.catalog(userId);
    const uses = this.uses(userId);
    for (const [id, list] of collectRefs(this.self())) uses.set(id, [...(uses.get(id) ?? []), ...list]);
    const others = (ids: string[]) => {
      const shared = ids.filter((id) => c.endpoints.get(c.offerings.get(id)?.endpointId ?? "")?.shared || c.groups.get(id)?.shared);
      if (!shared.length) return 0;
      return (this.self().prepare(`SELECT count(DISTINCT user) AS n FROM shared_refs WHERE user != ? AND ref IN (${shared.map(() => "?").join(",")})`)
        .get(userId, ...shared) as { n: number }).n;
    };
    const items: CleanupItem[] = [];
    for (const endpoint of c.endpoints.values()) {
      if (!endpoint.stale) continue;
      const ids = [...c.offerings.values()].filter((o) => o.endpointId === endpoint.id).map((o) => o.id);
      items.push({ endpoint, label: endpoint.shared ? SHARED + endpoint.name : endpoint.name, usedIn: ids.flatMap((id) => uses.get(id) ?? []), otherUsers: others(ids) });
    }
    for (const offering of c.offerings.values()) {
      const endpoint = c.endpoints.get(offering.endpointId)!;
      if (offering.status !== "gone" || endpoint.stale) continue;
      const same = this.sameModel(userId, offering.id)[0];
      items.push({
        offering, label: labelOf(endpoint, offering), usedIn: uses.get(offering.id) ?? [], otherUsers: others([offering.id]),
        ...(same ? { suggestion: { offeringId: same.offeringId, label: this.label(userId, same.offeringId)! } } : {}),
      });
    }
    for (const group of c.groups.values()) {
      if (group.members.length) continue;
      items.push({ group, label: this.label(userId, group.id)!, usedIn: uses.get(group.id) ?? [], otherUsers: others([group.id]) });
    }
    return items;
  }

  /**
   * Replaces a model everywhere: it is deleted, and a redirect sends every
   * list and group that named it to the replacement. The replacement must be
   * of the same kind, and for a shared model, shared too.
   */
  replace(actor: User, fromId: string, toId: string): void {
    const from = this.offering(actor.id, fromId);
    const to = this.offering(actor.id, toId);
    if (!from) throw new NoModel(`no model ${fromId}`);
    if (!to) throw new NoModel(`no model ${toId}`);
    if (fromId === toId) throw new Error("a model can't replace itself");
    if (from.endpoint.kind !== to.endpoint.kind) throw new CloudModelForbidden(`a ${from.endpoint.kind} model can only be replaced by another ${from.endpoint.kind} model`);
    if (from.endpoint.shared && !to.endpoint.shared) throw new Error("a shared model can only be replaced by another shared model");
    this.retire(actor, from.endpoint.shared, () => [[fromId, toId]], (db) => { db.prepare("DELETE FROM offerings WHERE id = ?").run(fromId); });
  }

  /** Removes a model, a switched-off one included. A tombstone makes every list and group that named it drop it. */
  removeOffering(actor: User, offeringId: string): void {
    const o = this.offeringOrOff(actor.id, offeringId);
    if (!o) throw new NoModel(`no model ${offeringId}`);
    this.retire(actor, o.endpoint.shared, () => [[offeringId, null]], (db) => { db.prepare("DELETE FROM offerings WHERE id = ?").run(offeringId); });
    if (o.endpoint.api === "host") this.hostRemovals.set(o.endpoint.id, (this.hostRemovals.get(o.endpoint.id) ?? 0) + 1);
  }

  /** Gives an endpoint and its models fresh IDs, for a server to be treated as new. Redirects keep every list working. */
  resetIds(actor: User, endpointId: string): string {
    const fresh = randomUUID();
    const map = new Map<string, string>();
    this.retire(actor, this.isShared(endpointId), (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId)) throw new Error(`no endpoint ${endpointId}`);
      for (const r of db.prepare("SELECT id FROM offerings WHERE endpoint = ?").all(endpointId) as { id: string }[]) map.set(r.id, randomUUID());
      return [...map];
    }, (db) => {
      db.pragma("defer_foreign_keys = ON");
      db.prepare("UPDATE endpoints SET id = ?, down_since = NULL WHERE id = ?").run(fresh, endpointId);
      const move = db.prepare("UPDATE offerings SET id = ?, endpoint = ? WHERE id = ?");
      for (const [old, id] of map) move.run(id, fresh, old);
    });
    return fresh;
  }

  /**
   * Merges an endpoint into another that turned out to be the same server.
   * A model both list redirects to the one on `into`; the rest move over
   * with their IDs. `from` is then removed.
   */
  merge(actor: User, fromId: string, intoId: string): void {
    const from = this.endpoint(actor.id, fromId);
    const into = this.endpoint(actor.id, intoId);
    if (!from || !into) throw new Error(`no endpoint ${from ? intoId : fromId}`);
    if (fromId === intoId) throw new Error("an endpoint can't be merged into itself");
    if (from.shared !== into.shared) throw new Error("a shared endpoint can only be merged with another shared endpoint");
    if (from.kind !== into.kind) throw new CloudModelForbidden("a cloud endpoint and a local endpoint can't be merged");
    if ((isPlan(from.api) || isPlan(into.api)) && from.api !== into.api) throw new Error("a plan merges only with another plan of the same kind");
    if ((from.api === "claude-console" || into.api === "claude-console") && from.api !== into.api) throw new Error("A Claude Console endpoint merges only with another Claude Console endpoint.");
    const moved: string[] = [];
    this.retire(actor, from.shared, (db) => {
      const target = new Map((db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(intoId) as { id: string; model: string }[]).map((r) => [r.model, r.id]));
      const pairs: [string, string][] = [];
      for (const r of db.prepare("SELECT id, model FROM offerings WHERE endpoint = ?").all(fromId) as { id: string; model: string }[]) {
        const same = target.get(r.model);
        if (same) pairs.push([r.id, same]); else moved.push(r.id);
      }
      return pairs;
    }, (db) => {
      const move = db.prepare("UPDATE offerings SET endpoint = ? WHERE id = ?");
      for (const id of moved) move.run(intoId, id);
      db.prepare("DELETE FROM endpoints WHERE id = ?").run(fromId);
    });
  }

  /**
   * Housekeeping, run nightly: removes gone models nothing refers to. For a
   * shared model that means no user's lists and no shared group name it,
   * which needs every user to have been indexed; a user's own gone models go
   * while they are unlocked. A shared model gone for SHARED_GONE_DAYS goes
   * even while lists name it, leaving a tombstone that locked users' lists
   * catch up with at their next unlock. Call records older than 31 days are trimmed too (docs/models.md, Recent calls).
   */
  prune(now = Date.now()): void {
    const self = this.self();
    const gone = (db: Db) => (db.prepare("SELECT * FROM offerings WHERE missing_since IS NOT NULL").all() as OfferingRow[]).filter((r) => toOffering(r, now).status === "gone");
    const expired = gone(self).filter((r) => now - Date.parse(r.missing_since!) >= (GONE_DAYS + SHARED_GONE_DAYS) * DAY).map((r) => r.id);
    if (expired.length) this.retireShared(() => expired.map((id) => [id, null]), (db) => { for (const id of expired) db.prepare("DELETE FROM offerings WHERE id = ?").run(id); });
    const allIndexed = this.users.all().every((u) => self.prepare("SELECT 1 FROM shared_refs_indexed WHERE user = ?").get(u.id));
    if (allIndexed) {
      const inGroups = collectRefs(self);
      for (const r of gone(self)) if (!inGroups.has(r.id) && !self.prepare("SELECT 1 FROM shared_refs WHERE ref = ?").get(r.id)) self.prepare("DELETE FROM offerings WHERE id = ?").run(r.id);
    }
    // After the shared models are pruned, so their settings, and users' layers over them, go the same night.
    self.prepare("DELETE FROM offering_settings WHERE offering NOT IN (SELECT id FROM offerings)").run();
    const sharedIds = new Set((self.prepare("SELECT id FROM offerings").all() as { id: string }[]).map((r) => r.id));
    for (const u of this.users.all()) {
      if (!this.keyring.hasUserKey(u.id)) continue;
      this.withUser(u.id, (db) => {
        for (const r of db.prepare("SELECT offering FROM offering_settings WHERE offering NOT IN (SELECT id FROM offerings)").all() as { offering: string }[]) {
          if (!sharedIds.has(r.offering)) db.prepare("DELETE FROM offering_settings WHERE offering = ?").run(r.offering);
        }
        const used = collectRefs(db);
        for (const r of gone(db)) if (!used.has(r.id)) db.prepare("DELETE FROM offerings WHERE id = ?").run(r.id);
        db.transaction(() => {
          // Ids grow with time, so the newest id older than the window marks everything before it.
          const nth = (n: number) => (db.prepare("SELECT id FROM model_calls ORDER BY id DESC LIMIT 1 OFFSET ?").get(n) as { id: number } | undefined)?.id;
          const old = (db.prepare("SELECT max(id) AS id FROM model_calls WHERE at < ?").get(new Date(now - CALLS_DAYS * DAY).toISOString()) as { id: number | null }).id ?? undefined;
          const kept = nth(CALLS_KEPT), most = nth(CALLS_MAX);
          const aged = old === undefined || kept === undefined ? undefined : Math.min(old, kept);
          const cutoff = aged === undefined ? most : most === undefined ? aged : Math.max(aged, most);
          if (cutoff === undefined) return;
          db.prepare(`INSERT INTO call_totals (pool, thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms, calls)
            SELECT pool, thread, label, kind,
              sum(coalesce(read_tokens, prompt_tokens, 0) + coalesce(output_tokens, 0)), sum(coalesce(read_tokens, prompt_tokens, 0)), sum(coalesce(output_tokens, 0)),
              sum(CASE WHEN kind = 'local' THEN coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) ELSE 0 END), count(*)
            FROM model_calls WHERE id <= ? AND task = 'chat' AND (prompt_tokens IS NOT NULL OR read_tokens IS NOT NULL OR output_tokens IS NOT NULL)
            GROUP BY pool, thread, label, kind
            ON CONFLICT (pool, thread, label, kind) DO UPDATE SET
              tokens = tokens + excluded.tokens, input_tokens = input_tokens + excluded.input_tokens, output_tokens = output_tokens + excluded.output_tokens,
              gpu_ms = gpu_ms + excluded.gpu_ms, calls = calls + excluded.calls`).run(cutoff);
          db.prepare("DELETE FROM model_calls WHERE id <= ?").run(cutoff);
        })();
      });
    }
  }

  /** The one-time notice about lists rewritten since the user last looked, if any. */
  notice(userId: string): string[] {
    return this.withUser(userId, (db) => {
      const row = db.prepare("SELECT value FROM settings WHERE key = ?").get(NOTICE) as { value: string } | undefined;
      return row ? JSON.parse(row.value) : [];
    });
  }

  dismissNotice(userId: string): void {
    this.withUser(userId, (db) => db.prepare("DELETE FROM settings WHERE key = ?").run(NOTICE));
  }

  // --- Presets, the two columns, and thread choices ---

  /** Every preset, built-ins first then by name. */
  presets(userId: string): Preset[] {
    return this.withUser(userId, (db) => (db.prepare("SELECT id, name, scope, builtin, entries, updated_at FROM model_presets ORDER BY builtin IS NOT NULL, lower(name)")
      .all() as PresetRow[]).map((r) => this.toPreset(r)));
  }

  preset(userId: string, id: string): Preset | undefined {
    return this.withUser(userId, (db) => this.presetRow(db, id));
  }

  /** One column's state: the preset it follows (or null when Custom), the preset a Custom table came from, and its entries. */
  column(userId: string, column: Column): ColumnState {
    return this.withUser(userId, (db) => {
      const c = this.readColumn(db, column);
      return { column, preset: c.preset, fromPreset: c.fromPreset, entries: c.entries };
    });
  }

  /** Adds a preset from a column's table: private holds local models only. Returns it. */
  addPreset(userId: string, input: { name: string; scope: PresetScope }, from: Column): Preset {
    const name = checkPresetName(input.name);
    if (input.scope !== "private" && input.scope !== "general") throw new Error("a preset is private or general");
    let id = "";
    this.withUser(userId, (db) => {
      db.transaction(() => {
        if (db.prepare("SELECT 1 FROM model_presets WHERE lower(name) = lower(?)").get(name)) throw new Error(`a preset called ${name} already exists`);
        const checked = this.checkedTable(userId, this.readColumn(db, from).entries, input.scope === "private" ? "local" : undefined);
        id = randomUUID();
        db.prepare("INSERT INTO model_presets (id, name, scope, builtin, entries, updated_at) VALUES (?, ?, ?, NULL, ?, ?)")
          .run(id, name, input.scope, JSON.stringify(checked), new Date().toISOString());
      })();
      this.index(userId, db);
    });
    return this.preset(userId, id)!;
  }

  /** Renames a user preset. The built-ins keep their names. */
  editPreset(userId: string, id: string, change: { name: string }): Preset {
    const name = checkPresetName(change.name);
    this.withUser(userId, (db) => {
      const r = db.prepare("SELECT id, builtin FROM model_presets WHERE id = ?").get(id) as { id: string; builtin: string | null } | undefined;
      if (!r) throw new NoModel(`no preset ${id}`);
      if (r.builtin) throw new Error("the built-in presets keep their names");
      db.transaction(() => {
        if (db.prepare("SELECT 1 FROM model_presets WHERE lower(name) = lower(?) AND id != ?").get(name, id)) throw new Error(`a preset called ${name} already exists`);
        db.prepare("UPDATE model_presets SET name = ?, updated_at = ? WHERE id = ?").run(name, new Date().toISOString(), id);
      })();
      this.index(userId, db);
    });
    return this.preset(userId, id)!;
  }

  /** Save to: writes a column's table into a preset and makes the column follow it. The built-ins' lists can be saved over. */
  savePreset(userId: string, id: string, column: Column): void {
    this.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, scope FROM model_presets WHERE id = ?").get(id) as { id: string; scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (column === "private" && r.scope !== "private") throw new CloudModelForbidden("the Private column can use only private presets");
        const checked = this.checkedTable(userId, this.readColumn(db, column).entries, r.scope === "private" ? "local" : undefined);
        db.prepare("UPDATE model_presets SET entries = ?, updated_at = ? WHERE id = ?").run(JSON.stringify(checked), new Date().toISOString(), id);
        db.prepare("UPDATE model_columns SET preset = ?, from_preset = NULL, entries = '{}' WHERE column = ?").run(id, column);
      })();
      this.index(userId, db);
    });
  }

  /**
   * Deletes a user preset. Each column that followed it keeps its lists as
   * Custom, and each thread that chose it follows its column again.
   */
  removePreset(userId: string, id: string): void {
    this.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, builtin, entries FROM model_presets WHERE id = ?").get(id) as { id: string; builtin: string | null; entries: string } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (r.builtin) throw new Error("the built-in presets stay");
        db.prepare("UPDATE model_columns SET preset = NULL, from_preset = NULL, entries = ? WHERE preset = ?").run(r.entries, id);
        db.prepare("UPDATE thread_choices SET preset = NULL WHERE preset = ?").run(id);
        db.prepare("DELETE FROM model_presets WHERE id = ?").run(id);
      })();
      this.index(userId, db);
    });
  }

  /** Makes a column follow a preset. The Private column can follow only a private preset. */
  useColumnPreset(userId: string, column: Column, id: string): void {
    this.withUser(userId, (db) => {
      db.transaction(() => {
        const r = db.prepare("SELECT id, scope FROM model_presets WHERE id = ?").get(id) as { id: string; scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${id}`);
        if (column === "private" && r.scope !== "private") throw new CloudModelForbidden("the Private column can use only private presets");
        db.prepare("UPDATE model_columns SET preset = ?, from_preset = NULL, entries = '{}' WHERE column = ?").run(id, column);
      })();
      this.index(userId, db);
    });
  }

  /**
   * Edits one task in a column's table, first copying the followed preset's
   * table into the column (which becomes Custom, remembering that preset), so
   * a preset never changes by accident. A single model is a one-model list;
   * `same` names a task of the same capability that doesn't itself follow
   * another; with no value the entry is cleared.
   */
  setColumnTask(userId: string, column: Column, task: Task, value?: Entry | ModelRef): void {
    const kind = column === "private" ? "local" : undefined;
    this.withUser(userId, (db) => {
      db.transaction(() => {
        const c = this.readColumn(db, column);
        const current: Profiles = Object.keys(c.entries).length ? c.entries : { ...NEW_PRESET };
        const stored = this.entryFor(userId, current, task, value, kind);
        const next: Profiles = { ...current };
        // Fast images with no list of its own runs down Quality images'; the first edit to that list gives Fast images
        // a copy of it as it was, so the fast models it held keep making fast images (unfit passes the quality-only ones by).
        const quality = current["image.create"];
        if (task === "image.create" && !current["image.fast"] && quality && isList(quality) && quality.length) next["image.fast"] = quality;
        if (!stored) delete next[task]; else next[task] = stored;
        db.prepare("UPDATE model_columns SET preset = NULL, from_preset = ?, entries = ? WHERE column = ?")
          .run((c.preset ?? c.fromPreset)?.id ?? null, JSON.stringify(next), column);
      })();
      this.index(userId, db);
    });
  }

  /** Checks a whole table against a scope: private takes local models only; `{ same }` entries pass as they were checked when written. */
  private checkedTable(userId: string, table: Profiles, kind: "local" | undefined): Profiles {
    const out: Profiles = {};
    for (const [task, e] of Object.entries(table)) {
      if (isList(e)) {
        const list = this.checkList(userId, e, { kind, task: task as Task });
        if (list.length) out[task as Task] = list;
      } else {
        out[task as Task] = e;
      }
    }
    return out;
  }

  /**
   * Checks and normalizes one edit to a table: a list (or one model) for
   * `task`, `{ same }` one level deep, or undefined to clear. `kind` local
   * takes local models only.
   */
  private entryFor(userId: string, current: Profiles, task: Task, value: Entry | ModelRef | undefined, kind: "local" | undefined): Entry | undefined {
    const entry: Entry | undefined = value && !Array.isArray(value) && !("same" in value) ? [value] : value as Entry | undefined;
    let stored: Entry | undefined = entry;
    if (entry && !isList(entry)) {
      const target = checkTask(entry.same);
      if (target === task) throw new Error(`${task} can't follow itself`);
      if (creates(task)) throw new Error(`${task} keeps a list of its own`);
      if (capability(target) !== capability(task)) throw new Error(`${task} can only follow a task that uses the same kind of model`);
      const t = current[target];
      if (t && !isList(t)) throw new Error(`${target} already follows ${t.same}, and Same as goes one level deep`);
      stored = { same: target };
    } else if (entry) {
      stored = this.checkList(userId, entry, { kind, task });
    }
    if (stored && isList(stored) && !stored.length) stored = undefined;
    const followers = Object.entries(current).filter(([, e]) => e && !isList(e) && e.same === task).map(([t]) => t as Task);
    if (stored && !isList(stored) && followers.length) throw new Error(`${followers.join(" and ")} already follow ${task}, and Same as goes one level deep`);
    return stored;
  }

  /** A preset's or a column's stored entries. */
  private readTable(entries: string | undefined): Profiles {
    return entries ? JSON.parse(entries) as Profiles : {};
  }

  private toPreset(r: PresetRow): Preset {
    return { id: r.id, name: r.name, scope: r.scope, builtin: r.builtin, entries: this.readTable(r.entries), updatedAt: r.updated_at };
  }

  private presetRow(db: Db, id: string): Preset | undefined {
    const r = db.prepare("SELECT id, name, scope, builtin, entries, updated_at FROM model_presets WHERE id = ?").get(id) as PresetRow | undefined;
    return r && this.toPreset(r);
  }

  /** A column's followed preset (or null), the preset a Custom column came from (or null), and its effective table. */
  private readColumn(db: Db, column: Column): { preset: Preset | null; fromPreset: Preset | null; entries: Profiles } {
    const r = db.prepare("SELECT preset, from_preset, entries FROM model_columns WHERE column = ?").get(column) as { preset: string | null; from_preset: string | null; entries: string } | undefined;
    const preset = r?.preset ? this.presetRow(db, r.preset) ?? null : null;
    const fromPreset = r?.from_preset ? this.presetRow(db, r.from_preset) ?? null : null;
    return { preset, fromPreset, entries: preset ? preset.entries : this.readTable(r?.entries) };
  }

  /** What to call the column a context resolves from: its preset's name, or Custom. */
  private columnName(ctx: CallContext): string {
    return this.withUser(ctx.userId, (db) => this.readColumn(db, isRestricted(ctx) ? "private" : "general").preset?.name ?? "Custom");
  }

  /** When the user last reset Status's model-call stats, if ever: Model calls counts only calls from then on. */
  statsSince(userId: string): string | undefined {
    return this.setting(userId, "stats_since");
  }

  /** Resets Status's model-call stats from now. The call records stay: thread usage, speeds and history still read them. */
  resetStats(userId: string, at = new Date()): string {
    const since = at.toISOString();
    this.setSetting(userId, "stats_since", since);
    return since;
  }

  /** The thinking level threads use unless they choose. Medium by default. */
  defaultThinking(userId: string): ThinkingLevel {
    const v = this.setting(userId, "thinking") as ThinkingLevel | undefined;
    return v && THINKING_LEVELS.includes(v) ? v : DEFAULT_THINKING;
  }

  setDefaultThinking(userId: string, level: ThinkingLevel): void {
    this.setSetting(userId, "thinking", checkThinking(level));
  }

  /** Read aloud while agent writes: whether Read aloud is offered on a reply still being written. Off by default. */
  defaultReadAloudLive(userId: string): boolean {
    return this.setting(userId, "read_aloud_live") === "on";
  }

  setDefaultReadAloudLive(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("readAloudLive is true or false");
    this.setSetting(userId, "read_aloud_live", on ? "on" : "off");
  }

  /** Fallback: whether a later model in a list may answer when the first can't, unless a thread says otherwise. On by default. */
  defaultFallback(userId: string): boolean {
    return this.setting(userId, "fallback") !== "off";
  }

  setDefaultFallback(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("fallback is true or false");
    this.setSetting(userId, "fallback", on ? "on" : "off");
  }

  /** Free models only: lists skip a model whose price is known and isn't free. Off by default. */
  freeOnly(userId: string): boolean {
    return this.setting(userId, "free_only") === "on";
  }

  setFreeOnly(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("freeOnly is true or false");
    this.setSetting(userId, "free_only", on ? "on" : "off");
  }

  /** Read model lists daily: `rereadDaily` reads each of the user's endpoints again once a day. On by default. */
  readDaily(userId: string): boolean {
    return this.setting(userId, "read_daily") !== "off";
  }

  setReadDaily(userId: string, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("readDaily is true or false");
    this.setSetting(userId, "read_daily", on ? "on" : "off");
  }

  /** A thread's own Fallback switch; null follows the user's default. */
  setThreadFallback(userId: string, threadId: string, on: boolean | null): void {
    if (on !== null && typeof on !== "boolean") throw new Error("fallback is true, false or null");
    this.threadChoice(userId, threadId, "fallback", on === null ? null : on ? 1 : 0);
  }

  /** The most context a thread plans for, below its model's window; null for the whole window. Child threads inherit it. */
  setContextLimit(userId: string, threadId: string, tokens: number | null): void {
    if (tokens !== null && (!Number.isInteger(tokens) || tokens < 1024)) throw new Error("a context limit is a whole number of tokens, 1024 or more");
    this.threadChoice(userId, threadId, "context", tokens);
  }

  threadFallback(userId: string, threadId: string): boolean | null {
    const v = this.withUser(userId, (db) => (db.prepare("SELECT fallback FROM thread_choices WHERE thread = ?").get(threadId) as { fallback: number | null } | undefined)?.fallback);
    return v === 1 ? true : v === 0 ? false : null;
  }

  /** Sets (or clears) one thread's ordered list for a task. A private or local-only thread takes local models only. */
  setThreadModel(userId: string, pool: Pool, threadId: string, task: Task, list?: ModelRef[] | ModelRef): void {
    const refs = list === undefined ? undefined : Array.isArray(list) ? list : [list];
    const stored = refs?.length ? this.checkThreadList(this.callContext(userId, pool, threadId), task, refs) : undefined;
    this.withUser(userId, (db) => {
      if (!stored) db.prepare("DELETE FROM thread_models WHERE pool = ? AND thread = ? AND task = ?").run(pool, threadId, task);
      else db.prepare("INSERT OR REPLACE INTO thread_models (pool, thread, task, entry) VALUES (?, ?, ?, ?)").run(pool, threadId, task, JSON.stringify(stored));
      this.index(userId, db);
    });
  }

  /**
   * Checks a thread's list for a task against the thread's context, without
   * saving it: local models only in a private or local-only thread.
   */
  checkThreadList(ctx: CallContext, task: Task, list: ModelRef[]): ModelRef[] {
    return this.checkList(ctx.userId, list, { kind: isRestricted(ctx) ? "local" : undefined, task });
  }

  /** Switches a thread to a preset, or back to its column. Private and local-only threads may choose only a private preset. */
  setThreadPreset(userId: string, pool: Pool, threadId: string, preset: string | null): void {
    this.withUser(userId, (db) => {
      if (preset !== null) {
        const r = db.prepare("SELECT scope FROM model_presets WHERE id = ?").get(preset) as { scope: PresetScope } | undefined;
        if (!r) throw new NoModel(`no preset ${preset}`);
        const localOnly = pool === "private" || !!db.prepare("SELECT 1 FROM local_only_threads WHERE thread = ?").get(threadId);
        if (localOnly && r.scope !== "private") throw new CloudModelForbidden("a private or local-only thread can use only private presets");
      }
      db.prepare("INSERT OR IGNORE INTO thread_choices (thread) VALUES (?)").run(threadId);
      db.prepare("UPDATE thread_choices SET preset = ? WHERE thread = ?").run(preset, threadId);
    });
  }

  /** The preset a thread chose, if it chose one rather than following its column. */
  threadPreset(userId: string, threadId: string): string | null {
    const v = this.withUser(userId, (db) => (db.prepare("SELECT preset FROM thread_choices WHERE thread = ?").get(threadId) as { preset: string | null } | undefined)?.preset);
    return v ?? null;
  }

  /**
   * Sets (or with null, clears) a thread's own LoRA strengths for one host offering, its conversation model.
   * Kept in the user's settings (`thread.loras.<thread>`); requests to another offering don't carry them.
   */
  setThreadLoras(userId: string, threadId: string, loras: ThreadLoras | null): void {
    const v = loras === null || !loras.list.length ? null : checkLoras(loras);
    this.withUser(userId, (db) => v
      ? db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`${LORAS_KEY}${threadId}`, JSON.stringify(v))
      : db.prepare("DELETE FROM settings WHERE key = ?").run(`${LORAS_KEY}${threadId}`));
  }

  /** Sets (or with null, clears) a thread's thinking level. */
  setThinking(userId: string, threadId: string, level: ThinkingLevel | null): void {
    this.threadChoice(userId, threadId, "thinking", level === null ? null : checkThinking(level));
  }

  /** Switches a general thread to local-only, or back. Private threads are always local-only. */
  setLocalOnly(userId: string, pool: Pool, threadId: string, on: boolean): void {
    if (pool === "private" && !on) throw new CloudModelForbidden("a private thread is always local-only");
    if (pool === "private") return;
    this.withUser(userId, (db) => {
      if (on) db.prepare("INSERT OR IGNORE INTO local_only_threads (thread) VALUES (?)").run(threadId);
      else db.prepare("DELETE FROM local_only_threads WHERE thread = ?").run(threadId);
    });
  }

  /** The user's general threads switched to local-only: their words never go to a cloud model, in the background either. */
  localOnlyThreads(userId: string): string[] {
    return this.withUser(userId, (db) => (db.prepare("SELECT thread FROM local_only_threads ORDER BY thread").all() as { thread: string }[]).map((r) => r.thread));
  }

  /** A forgotten thread's model choices and call records go with it. */
  forgetThread(userId: string, pool: Pool, threadId: string): void {
    this.withUser(userId, (db) => db.transaction(() => {
      db.prepare("DELETE FROM thread_models WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM model_calls WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM call_totals WHERE pool = ? AND thread = ?").run(pool, threadId);
      db.prepare("DELETE FROM thread_choices WHERE thread = ?").run(threadId);
      db.prepare("DELETE FROM local_only_threads WHERE thread = ?").run(threadId);
      db.prepare("DELETE FROM settings WHERE key = ?").run(`${LORAS_KEY}${threadId}`);
      this.index(userId, db);
    })());
  }

  /** The thread's CallContext: its local-only switch, preset, thinking level and model overrides. */
  callContext(userId: string, pool: Pool, threadId: string): CallContext {
    return this.withUser(userId, (db) => {
      const rows = db.prepare("SELECT task, entry FROM thread_models WHERE pool = ? AND thread = ?").all(pool, threadId) as { task: Task; entry: string }[];
      const localOnly = pool === "private" || !!db.prepare("SELECT 1 FROM local_only_threads WHERE thread = ?").get(threadId);
      const choice = db.prepare("SELECT preset, thinking, fallback, context FROM thread_choices WHERE thread = ?").get(threadId) as { preset: string | null; thinking: string | null; fallback: number | null; context: number | null } | undefined;
      const setting = (key: string) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
      const loras = setting(`${LORAS_KEY}${threadId}`);
      const chosen = choice?.thinking ?? setting("thinking");
      const thinking = (chosen ?? DEFAULT_THINKING) as ThinkingLevel;
      const fallback = choice?.fallback !== null && choice?.fallback !== undefined ? choice.fallback === 1 : setting("fallback") !== "off";
      return {
        userId, pool, localOnly, ...(choice?.preset ? { preset: choice.preset } : {}), thinking: THINKING_LEVELS.includes(thinking) ? thinking : DEFAULT_THINKING, ...(chosen ? {} : { thinkingUnset: true }), fallback,
        ...(choice?.context ? { contextLimit: choice.context } : {}),
        ...(loras ? { loras: JSON.parse(loras) as ThreadLoras } : {}),
        overrides: Object.fromEntries(rows.map((r) => [r.task, JSON.parse(r.entry) as ModelRef[]])),
      };
    });
  }

  /**
   * The CallContext for a child thread, such as a subagent's. It keeps the
   * parent's local-only switch, preset and model choices, and its chat list
   * is the parent's `subagent.<tier>` list, or a named model the parent's
   * context allows. Throws CloudModelForbidden or NoModel before changing anything.
   */
  childContext(parent: CallContext, childThreadId: string, pick: { tier: "cheap" | "strong" } | { model: ModelRef }): CallContext {
    let chat: ModelRef[];
    if ("tier" in pick) {
      this.resolve(`subagent.${pick.tier}`, parent);
      chat = this.listFor(`subagent.${pick.tier}`, parent)!.list;
    } else {
      this.check(parent.userId, pick.model, isRestricted(parent));
      chat = [pick.model];
    }
    this.inheritContext(parent, childThreadId, { chat: false });
    this.setThreadModel(parent.userId, parent.pool, childThreadId, "chat", chat);
    return this.callContext(parent.userId, parent.pool, childThreadId);
  }

  /**
   * Gives a child thread (a branch, a subagent) its parent's local-only
   * switch, preset, thinking level, Fallback, context limit and model lists, the chat list too unless
   * `chat: false`.
   */
  inheritContext(parent: CallContext, childThreadId: string, opts: { chat?: boolean } = {}): CallContext {
    const { userId, pool } = parent;
    if (parent.localOnly) this.setLocalOnly(userId, pool, childThreadId, true);
    // Copied verbatim, not through setThreadPreset, so a local-only parent's (ignored) general preset passes on without throwing.
    if (parent.preset) this.threadChoice(userId, childThreadId, "preset", parent.preset);
    if (parent.thinking && !parent.thinkingUnset) this.setThinking(userId, childThreadId, parent.thinking);
    // A child starts with its parent's Fallback, whatever the default becomes; a subagent can't change it.
    if (parent.fallback !== undefined) this.setThreadFallback(userId, childThreadId, parent.fallback);
    if (parent.contextLimit) this.setContextLimit(userId, childThreadId, parent.contextLimit);
    if (parent.loras) this.setThreadLoras(userId, childThreadId, parent.loras);
    for (const [task, r] of Object.entries(parent.overrides ?? {})) {
      if (task !== "chat" || opts.chat !== false) this.setThreadModel(userId, pool, childThreadId, task as Task, r);
    }
    return this.callContext(userId, pool, childThreadId);
  }

  // --- The router ---

  /** The saved conversation route, without health, capability checks or probes. */
  conversationRoute(ctx: CallContext): string {
    const listed = this.listFor("chat", ctx);
    return JSON.stringify([isRestricted(ctx), ctx.fallback, this.freeOnly(ctx.userId), listed?.source, listed?.list]);
  }

  /** The model for a task, as `resolve` chooses it. */
  resolveModel(task: Task, ctx: CallContext, need: Need = {}): { offeringId: string } {
    return this.resolve(task, ctx, need).ref;
  }

  /**
   * The model for a task: the first usable one in the thread's list for it,
   * else its preset's, else its column's (private when restricted, general
   * otherwise), following `same` one level. A task with neither uses the
   * chat list, except embeddings and images.
   *
   * Groups expand in place into their members. Redirects are followed, and a
   * removed model counts as not there. A model is skipped when it is gone,
   * its endpoint is stale or known to be down, or it can't handle the call
   * (tools, context window, images). A general preset mixes freely, each
   * model marked; in a private or local-only context, a group's cloud
   * members are skipped and a cloud model named directly throws
   * CloudModelForbidden. With Fallback off (`ctx.fallback === false`) only
   * the list's first entry can answer: a group there keeps its copies, and
   * nothing after it is tried. With Free models only on, a model whose price
   * is known and isn't free is skipped.
   */
  resolve(task: Task, ctx: CallContext, need: Need = {}, opts: ResolveOptions = {}): Resolution {
    const c = this.catalog(ctx.userId);
    const restricted = isRestricted(ctx);
    const listed = this.listFor(task, ctx, c);
    if (!listed && !need.first?.length && !need.after?.length) throw new NoModel(`no model is set for ${TASK_NAMES[task]} in ${this.columnName(ctx)}`);
    const found = { source: "column" as const, profile: "Custom", ...listed, list: [...(need.first ?? []).map((offeringId) => ({ offeringId })), ...need.only ? [] : [...listed?.list ?? [], ...(need.after ?? []).map((offeringId) => ({ offeringId }))]] };
    const candidates: { id: string; grouped: boolean }[] = [];
    const cut = ctx.fallback === false && found.list.length > 1;
    for (const ref of cut ? found.list.slice(0, 1) : found.list) {
      if ("offeringId" in ref) candidates.push({ id: ref.offeringId, grouped: false });
      else for (const m of c.groups.get(ref.groupId)?.members ?? []) { const id = this.follow(m); if (id) candidates.push({ id, grouped: true }); }
    }
    const seen = new Set<string>();
    const unique = candidates.filter((x) => !seen.has(x.id) && !!seen.add(x.id));
    const skipped: { label: string; reason: string }[] = [];
    const passedOver: { label: string; reason: string }[] = [];
    const freeOnly = this.freeOnly(ctx.userId);
    let away = false;
    let free: { label: string; reason: string } | undefined;
    for (let i = 0; i < unique.length; i++) {
      const { id, grouped } = unique[i]!;
      const o = c.offerings.get(id);
      const named = !!need.first?.includes(id);
      if (!o) {
        const off = c.disabled.get(id);
        skipped.push(off ? { label: labelOf(c.endpoints.get(off.endpointId)!, off), reason: `it is switched off in ${c.endpoints.get(off.endpointId)!.name}'s list` } : { label: id, reason: "it no longer exists" });
        if (named) passedOver.push(skipped.at(-1)!);
        continue;
      }
      const ep = c.endpoints.get(o.endpointId)!;
      const label = labelOf(ep, o);
      if (restricted && ep.kind !== "local") {
        if (!grouped) throw new CloudModelForbidden(`${label} is a cloud model, and only local models are allowed here`);
        continue;
      }
      // Unfit first: a model that couldn't take the call even with its machine up doesn't make the task offline.
      // A model asked for by name answers whatever the tier.
      const unfit = this.unfit(task, o, ep, named ? { ...need, imageTier: undefined } : need);
      const paid = knownPaid(ep, o);
      const why = unfit ?? (freeOnly && paid ? "it costs money, and Free models only is on" : undefined);
      const reason = why ?? this.away(ep, opts, o);
      if (reason) {
        skipped.push({ label, reason });
        // Passing over a model for the LoRAs a call names is a fallback the agent reports, like one for its machine.
        if (!unfit || named || unfit === this.loraUnfit(o, need)) passedOver.push({ label, reason });
        if (!why) away = true;
        if (!free && (ep.kind === "local" || o.price?.free)) free = { label, reason };
        continue;
      }
      const paidAfter = free && paid ? { paidAfter: free } : {};
      return { ref: { offeringId: o.id }, endpoint: ep, offering: o, label, profile: found.profile, source: found.source, skipped, passedOver, remaining: unique.length - i - 1, ...paidAfter };
    }
    // Something would answer once its machine is back: offline, not unset.
    if (away) throw new Offline(task, skipped);
    const reasons = skipped.map((s) => `${s.label}: ${s.reason}`).join("; ");
    throw new NoModel(`no model for ${TASK_NAMES[task]} can answer now${reasons ? ` (${reasons})` : ""}${cut ? ", and Fallback is off" : ""}`);
  }

  /**
   * Like `resolve`, but first probes a chosen endpoint whose health isn't
   * known lately, when there is a later model to fall back to (or always, with
   * `probeLast`), so a machine that is off is passed over before the call
   * rather than after. When the health cache says every machine is away, it
   * asks them again, once, in order, so one that has just come back answers.
   * Throws Offline when none does.
   */
  async resolveLive(task: Task, ctx: CallContext, need: Need = {}, opts: { probeMs?: number; probeLast?: boolean } = {}): Promise<Resolution> {
    const ms = opts.probeMs ?? PROBE_MS;
    let revived = false;
    for (;;) {
      let r: Resolution;
      try {
        r = this.resolve(task, ctx, need);
      } catch (err) {
        if (!(err instanceof Offline) || revived) throw err;
        revived = true;
        if (!(await this.revive(task, ctx, need, ms))) throw err;
        continue;
      }
      const h = this.health.get(r.endpoint.id);
      if ((!r.remaining && !opts.probeLast) || (h && Date.now() - h.at < HEALTH_MS)) return r;
      // Only whether it answers, never the address check: a slow resolver mustn't hold up a turn.
      const up = (await this.answers(ctx.userId, r.endpoint, ms)) === "up";
      this.seen(r.endpoint, up, ctx.userId);
      if (up) return r;
    }
  }

  /** Asks the task's machines that the health cache calls down, in order, until one answers. */
  private async revive(task: Task, ctx: CallContext, need: Need, ms: number): Promise<boolean> {
    const except = new Set<string>();
    for (;;) {
      let r: Resolution;
      try {
        r = this.resolve(task, ctx, need, { evenIfDown: true, except });
      } catch {
        return false;
      }
      except.add(r.endpoint.id);
      const up = (await this.answers(ctx.userId, r.endpoint, ms)) === "up";
      this.seen(r.endpoint, up, ctx.userId);
      if (up) return true;
    }
  }

  /**
   * Whether an endpoint answers, within `ms`. Never throws. A plan is
   * up while it is signed in: its token is for the Responses API, so there is
   * nothing to probe; a failed call marks it down like any other.
   */
  private async answers(userId: string, ep: Endpoint, ms?: number): Promise<"up" | "down"> {
    if (isPlan(ep.api)) return ep.signedOut ? "down" : "up";
    try {
      if (ep.api === "claude-console") return await probeClaudeConsole(this.claudeConsoleKey(userId, ep.id), ms);
      return await (ep.api === "host" ? this.hostUp(ep, ms) : probeUrl(ep.baseUrl, ep.apiKey, ms));
    } catch { return "down"; }
  }

  /**
   * One call, on the task's models in turn: a model whose machine can't be
   * reached or is away (`isUnreachable`) is marked down and the next one
   * tries; so does one too big for its machine's GPU. Any other failure is the call's own and is thrown as is. When none
   * answers, throws Offline naming every model tried. The call records itself.
   */
  async callWithFallback<T>(task: Task, ctx: CallContext, need: Need, call: (r: Resolution) => Promise<T>, opts: { probeMs?: number } = {}): Promise<T> {
    const tried: { label: string; reason: string }[] = [];
    const used = new Set<string>();
    for (;;) {
      let r: Resolution;
      try {
        r = await this.resolveLive(task, ctx, need, opts);
      } catch (err) {
        if (err instanceof Offline && tried.length) throw new Offline(task, [...tried, ...err.tried.filter((t) => !tried.some((x) => x.label === t.label))]);
        throw err;
      }
      // A machine that answers its probe but fails every call: don't go round again.
      if (used.has(r.offering.id)) throw new Offline(task, tried);
      used.add(r.offering.id);
      // What a call failed on is said once, with why it failed, ahead of what this resolve skipped.
      const fresh = <T extends { label: string }>(l: T[]) => l.filter((x) => !tried.some((t) => t.label === x.label));
      if (tried.length) r = { ...r, skipped: [...tried, ...fresh(r.skipped)], passedOver: [...tried, ...fresh(r.passedOver ?? [])] };
      try {
        const out = await call(r);
        this.reportUp(ctx.userId, r.endpoint.id);
        return out;
      } catch (err) {
        // A model too big for its machine's GPU never fits there: the next one answers, and the machine stays up.
        if (err instanceof HostRefused && err.code === "too_big") {
          this.modelDown.set(r.offering.id, Date.now());
          tried.push({ label: r.label, reason: "it's too big for that machine's GPU, so retrying won't help" });
          continue;
        }
        if (!isUnreachable(err)) throw err;
        // A host that answered but couldn't run this one model stays up for its others.
        if (err instanceof HostRefused && err.code === "model_unavailable") this.modelDown.set(r.offering.id, Date.now());
        else this.reportDown(r.endpoint.id);
        // A host that answered says why in plain words, never with the prompt (host/API.md, errors).
        tried.push({ label: r.label, reason: err instanceof HostRefused && err.code === "model_unavailable" ? `its host said: ${err.message.replace(/\.$/, "")}` : "it couldn't be reached" });
      }
    }
  }

  /** The next eligible image model on a different endpoint, without probing or sending. */
  nextImageModel(ctx: CallContext, action: "create" | "edit" | "upscale", need: Need, afterEndpoint: string): Resolution | undefined {
    const task = imageTask(action, need.imageTier);
    const catalog = this.catalog(ctx.userId), listed = this.listFor(task, ctx, catalog);
    if (!listed && !need.first?.length && !need.after?.length) return undefined;
    const found = { source: "column" as const, profile: "Custom", ...listed, list: [...(need.first ?? []).map((offeringId) => ({ offeringId })), ...need.only ? [] : [...listed?.list ?? [], ...(need.after ?? []).map((offeringId) => ({ offeringId }))]] };
    const list = ctx.fallback === false ? found.list.slice(0, 1) : found.list;
    const ids = list.flatMap(ref => "offeringId" in ref ? [ref.offeringId] : catalog.groups.get(ref.groupId)?.members ?? []);
    let passed = false;
    for (const raw of ids) {
      const id = this.follow(raw), offering = id ? catalog.offerings.get(id) : undefined;
      if (!offering) continue;
      const endpoint = catalog.endpoints.get(offering.endpointId);
      if (!endpoint) continue;
      if (endpoint.id === afterEndpoint) { passed = true; continue; }
      if (!passed || isRestricted(ctx) && endpoint.kind !== "local") continue;
      if (this.unfit(task, offering, endpoint, need) || this.away(endpoint, {}, offering)) continue;
      return { ref: { offeringId: offering.id }, endpoint, offering, label: labelOf(endpoint, offering),
        profile: found.profile, source: found.source, skipped: [], remaining: 0 };
    }
    return undefined;
  }

  /**
   * A signed-in ChatGPT plan that has no image model yet (it was added
   * before plans had one) is discovered, which reads no network for a plan
   * and moves its image lists over. The Models page and every image call do this.
   */
  async planImages(userId: string): Promise<void> {
    const actor = this.users.get(userId);
    if (!actor) return;
    for (const e of this.endpoints(userId)) {
      if (e.api === "chatgpt" && !e.signedOut && !this.offerings(userId, e.id).some((o) => o.modelId === PLAN_IMAGE_MODEL)) await this.rediscover(actor, e.id);
    }
  }

  /**
   * The image models a name asks for, for one call: those whose name is it, ignoring
   * case, spaces and punctuation, or when none is, those whose name contains it
   * ("Krea2" finds "Krea 2 Turbo"), that can do the action, in the list's order and
   * then the rest. An exact name never widens to its variants: "Qwen-Image 2.1" is
   * the base model, not "Qwen-Image 2.1 Turbo". A local-only or private context
   * matches local models only. `names`: the models on the context's image lists that
   * can do the action (`imageModels`), for the error the agent reads when it matches none:
   * a model off the lists is used only when asked for by name. `unable`: why a model
   * with exactly that name can't do the action, when none of its copies can.
   */
  namedImageModels(ctx: CallContext, action: "create" | "edit" | "translate" | "upscale", name: string): { ids: string[]; names: string[]; unable?: string } {
    const task = `image.${action}` as Task, c = this.catalog(ctx.userId);
    const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const order = (this.listFor(task, ctx, c)?.list ?? []).flatMap((r) => "offeringId" in r ? [r.offeringId] : c.groups.get(r.groupId)?.members ?? []);
    const reachable = [...c.offerings.values()].flatMap((o) => {
      const ep = c.endpoints.get(o.endpointId);
      return ep && !(isRestricted(ctx) && ep.kind !== "local") ? [{ o, ep }] : [];
    });
    const able = reachable.filter(({ o, ep }) => !this.unfit(task, o, ep, {})).map(({ o }) => o)
      .sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
    const names = () => this.imageModels(ctx).filter((m) => m.actions.includes(action)).map((m) => m.name);
    const want = flat(name);
    if (!want) return { ids: [], names: names() };
    const exact = reachable.filter(({ o }) => flat(modelName(o)) === want);
    if (exact.length) {
      const ids = able.filter((o) => flat(modelName(o)) === want).map((o) => o.id);
      if (ids.length) return { ids, names: names() };
      return { ids, names: names(), unable: this.unfit(task, exact[0]!.o, exact[0]!.ep, {}) };
    }
    return { ids: able.filter((o) => flat(modelName(o)).includes(want)).map((o) => o.id), names: names() };
  }

  /**
   * The models on a local host a name asks for ("mystria"), for one call, so a recipe on several hosts runs on the one
   * they chose. The host's name matches as a model's does, an exact match winning over a partial one. With `named`
   * (models asked for by name), those on the host, in their order; without, the models on the tasks' lists (groups
   * expanded) that are on the host and can do a task, in list order: a model off the lists answers only when asked
   * for by name. `hosts`: those it matched; `known`: every host with a model for the tasks, for the error the agent reads.
   */
  modelsOnHost(ctx: CallContext, tasks: readonly Task[], host: string, named?: readonly string[]): { ids: string[]; hosts: string[]; known: string[] } {
    const c = this.catalog(ctx.userId);
    const flat = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
    const fits = (o: Offering, ep: Endpoint) => ep.kind === "local" && tasks.some((t) => !this.unfit(t, o, ep, {}));
    const offerings = [...c.offerings.values()];
    const eps = [...c.endpoints.values()].filter((ep) => offerings.some((o) => o.endpointId === ep.id && fits(o, ep)));
    const want = flat(host), exact = eps.filter((ep) => flat(ep.name) === want);
    const on = exact.length ? exact : want ? eps.filter((ep) => flat(ep.name).includes(want)) : [];
    const ids = new Set(on.map((ep) => ep.id));
    const onHost = (id: string | undefined) => { const o = id ? c.offerings.get(id) : undefined; return !!o && ids.has(o.endpointId) && fits(o, c.endpoints.get(o.endpointId)!); };
    const listed = tasks.flatMap((t) => (this.listFor(t, ctx, c)?.list ?? []).flatMap((r) => "offeringId" in r ? [r.offeringId] : c.groups.get(r.groupId)?.members ?? []).map((raw) => this.follow(raw)));
    const found = (named ?? listed).filter((id): id is string => onHost(id));
    return { ids: [...new Set(found)], hosts: on.map((ep) => ep.name), known: eps.map((ep) => ep.name) };
  }

  /**
   * The models on the context's Images lists (create, edit and upscale, groups expanded) that can do
   * their list's task, by name in list order: what each does here and, for create and edit, how many
   * reference images it takes (0: none; unknown when its host doesn't say) and the local hosts it is on. For the
   * image tool's description, so the agent names only models and hosts that exist; no model is called.
   */
  imageModels(ctx: CallContext): { name: string; actions: ("create" | "edit" | "translate" | "upscale")[]; references?: number; hosts: string[] }[] {
    const c = this.catalog(ctx.userId), out = new Map<string, { name: string; actions: ("create" | "edit" | "translate" | "upscale")[]; references?: number; hosts: string[] }>();
    for (const [action, task] of [["create", "image.fast"], ["create", "image.create"], ["edit", "image.edit"], ["translate", "image.translate"], ["upscale", "image.upscale"]] as const) {
      for (const ref of this.listFor(task, ctx, c)?.list ?? []) {
        for (const raw of "offeringId" in ref ? [ref.offeringId] : c.groups.get(ref.groupId)?.members ?? []) {
          const id = this.follow(raw), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
          if (!o || !ep || (isRestricted(ctx) && ep.kind !== "local") || this.unfit(task, o, ep, {})) continue;
          const name = modelName(o), m = out.get(name) ?? { name, actions: [], hosts: [] };
          if (!m.actions.includes(action)) m.actions.push(action);
          if (ep.kind === "local" && !m.hosts.includes(ep.name)) m.hosts.push(ep.name);
          if (action === "create" || action === "edit") {
            const takes = ep.kind === "cloud" ? (CLOUD_IMAGE_PROVIDERS[ep.api]?.references ? undefined : 0) : o.references;
            if (takes !== undefined) m.references = Math.max(m.references ?? 0, takes);
          }
          out.set(name, m);
        }
      }
    }
    return [...out.values()];
  }

  /**
   * The local image models (host recipes) that can make, edit or upscale here but are on none of the
   * context's Images lists, by name: for the image tool's description, so the agent knows a name they ask
   * for ("Qwen-Image 2.1 Max Realism") is a model, though one off the lists answers only when named.
   */
  unlistedImageModels(ctx: CallContext): string[] {
    const c = this.catalog(ctx.userId), listed = new Set(this.imageModels(ctx).map((m) => m.name)), out = new Set<string>();
    for (const o of c.offerings.values()) {
      const ep = c.endpoints.get(o.endpointId), name = modelName(o);
      if (!o.recipe || ep?.kind !== "local" || listed.has(name)) continue;
      if ((["image.create", "image.edit", "image.translate", "image.upscale"] as const).some((t) => !this.unfit(t, o, ep, {}))) out.add(name);
    }
    return [...out].sort();
  }

  /**
   * For a create with reference images: the local models on the context's Edit list that also create
   * and take that many references, to try after the Create list's models, which may take none. A cloud
   * model there isn't added: one off the Create list answers a create only when asked for by name.
   */
  private referenceModels(ctx: CallContext, refs: number, task: Task): string[] {
    const c = this.catalog(ctx.userId);
    return (this.listFor("image.edit", ctx, c)?.list ?? []).flatMap((r) => "offeringId" in r ? [r.offeringId] : c.groups.get(r.groupId)?.members ?? []).filter((raw) => {
      const id = this.follow(raw), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
      return !!o && ep?.kind === "local" && (o.references ?? 0) >= refs && !this.unfit(task, o, ep, {});
    });
  }

  /**
   * The models that take every LoRA a call names (`loraFiles`), local only and able to do the task, in the
   * task's list order and then the rest: tried first for that call, so a LoRA in the library finds a model
   * that takes it even when the list's first doesn't. `names`: every LoRA a model there takes, for the error
   * the agent reads when one isn't found, and for the tool's description.
   */
  loraModels(ctx: CallContext, task: "image.fast" | "image.create" | "image.edit" | "video", asks: readonly LoraAsk[]): { ids: string[]; names: string[] } {
    const c = this.catalog(ctx.userId);
    const order = (this.listFor(task, ctx, c)?.list ?? []).flatMap((r) => "offeringId" in r ? [r.offeringId] : c.groups.get(r.groupId)?.members ?? []);
    const able = [...c.offerings.values()].filter((o) => {
      const ep = c.endpoints.get(o.endpointId);
      return ep && ep.kind === "local" && o.loras?.length && !this.unfit(task, o, ep, {});
    }).sort((a, b) => (order.indexOf(a.id) + 1 || Infinity) - (order.indexOf(b.id) + 1 || Infinity));
    const ids = asks.length ? able.filter((o) => !loraFiles(asks, o.loras!).missing.length).map((o) => o.id) : [];
    return { ids, names: [...new Set(able.flatMap((o) => o.loras!.map(loraName)))].sort() };
  }

  /** Images stay in memory; the caller stores results and records the call. */
  /** `onProgress`: how far a model host's job has got (cloud models report none). */
  /** `first`: models asked for by name (`namedImageModels`), tried before the list. */
  /** `loras`: those a host job applied, when its answer names them. */
  async image(ctx: CallContext, request: ImageRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ images: GeneratedImage[]; resolution: Resolution; sampling?: Sampling; loras?: AppliedLora[]; unused?: string[]; stopped?: string }> {
    validateImageRequest(request);
    await this.planImages(ctx.userId);
    const refs = request.action === "upscale" ? 0 : request.references?.length ?? 0;
    const asks = request.action === "upscale" ? [] : request.loras ?? [];
    const need: Need = { ...request.action === "create" ? { imageTier: request.tier } : request.action === "edit" ? { imageMask: !!request.mask } : {},
      ...(refs ? { imageReferences: refs } : {}), ...(asks.length ? { loras: asks.map((a) => a.name) } : {}) };
    // Settings for this job: only a model host takes them, so a cloud model is passed over rather than ignoring them.
    if (request.action !== "upscale" && setsJob(request)) need.sampling = true;
    if (opts.first?.length) need.first = opts.first;
    // A create with references may find no Create model that takes them; an Edit model that also creates can.
    const task: Task = request.action === "create" ? createTask(request.tier) : `image.${request.action}`;
    if (request.action === "create" && refs) { const after = this.referenceModels(ctx, refs, task); if (after.length) need.after = after; }
    return this.callWithFallback(task, ctx, need, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      // ChatGPT Images is made by the user's own Codex, not over the plan's sign-in, which OpenAI refuses for images.
      const codex = ep.api === "chatgpt" && this.codexImages ? this.codexImages.bind(this, ctx.userId) : undefined;
      const made = await imageAt({ fetch: this.fetchFor(ep) ?? fetch, baseUrl: ep.api === "host" ? hostOrigin(ep.addresses![0]!) : ep.baseUrl,
        host: ep.api === "host", api: ep.api, modelId: r.offering.modelId, apiKey: ep.api === "chatgpt" ? undefined : ep.apiKey, codex,
        ...(asks.length ? { loras: loraFiles(asks, r.offering.loras ?? []).loras } : {}) }, request, opts.signal, opts.onProgress);
      return { ...made, resolution: r };
    });
  }

  /**
   * Reads the text in a picture with the first translation pipeline on the Image translation list (a model host's
   * Headless Koharu): the lines in reading order, and the scan the host keeps for `letterImage`. Lyrica translates the
   * lines itself; the host never sees a translation it didn't letter, and nothing is sent to any other model. A
   * picture other than a comic (`as: "picture"`) comes back with each line's crop and no text: the caller reads them.
   */
  async readImage(ctx: CallContext, request: { image: ImageInput; as: PictureKind }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; first?: string[] } = {}): Promise<{ scan: string; lines: ReadLine[]; resolution: Resolution }> {
    return this.callWithFallback("image.translate", ctx, { ...(opts.first?.length ? { first: opts.first } : {}) }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const read = await readAt(this.koharuTarget(r), request.image, request.as, opts.signal);
      return { ...read, resolution: r };
    });
  }

  /**
   * Letters the agent's translations into a picture `readImage` read: only the pipeline that holds the scan can, so no other
   * model stands in. A host that no longer holds it (restarted, or 15 minutes passed) refuses, and the picture is read again.
   */
  async letterImage(ctx: CallContext, request: { offeringId: string; scan: string; lines: LetterLine[] }, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void> } = {}): Promise<{ image: GeneratedImage; lettered: Lettered[]; resolution: Resolution }> {
    return this.callWithFallback("image.translate", ctx, { first: [request.offeringId], only: true }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const { lettered, ...image } = await letterAt(this.koharuTarget(r), request.scan, request.lines, opts.signal);
      return { image, lettered, resolution: r };
    });
  }

  private koharuTarget(r: Resolution) {
    const ep = r.endpoint;
    if (ep.api !== "host") throw new HostRefused("invalid", "only a model host runs Headless Koharu");
    return { fetch: this.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!) };
  }

  /**
   * The first model on the context's Videos list that could make a clip now, for the image tool's description:
   * its name, its longest video, whether it extends clips and whether it renders sound. No model is called.
   */
  firstVideoModel(ctx: CallContext): { name: string; longestSeconds?: number; extend: boolean; sound: boolean } | undefined {
    const c = this.catalog(ctx.userId);
    for (const ref of this.listFor("video", ctx, c)?.list ?? []) {
      for (const raw of "offeringId" in ref ? [ref.offeringId] : c.groups.get(ref.groupId)?.members ?? []) {
        const id = this.follow(raw), o = id ? c.offerings.get(id) : undefined, ep = o && c.endpoints.get(o.endpointId);
        if (!o || !ep || this.unfit("video", o, ep, { animate: false }) || this.away(ep, {}, o)) continue;
        return { name: modelName(o), ...(o.longestSeconds ? { longestSeconds: o.longestSeconds } : {}), extend: !!o.extend, sound: !!o.sound };
      }
    }
    return undefined;
  }

  /**
   * One clip from the context's Videos list, in memory; the caller stores it and records the call.
   * Local models only: a cloud video model is never resolved, whatever the list holds.
   */
  /** `first`: models tried before the list (`loraModels`). */
  async video(ctx: CallContext, request: VideoRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> {
    validateVideoRequest(request);
    const asks = request.loras ?? [];
    const need: Need = { ...request.extend ? { extend: true } : request.source ? { videoEdit: true } : request.drive ? { motion: true } : { animate: !!request.image },
      ...(asks.length ? { loras: asks.map((a) => a.name) } : {}), ...(opts.first?.length ? { first: opts.first } : {}) };
    // Extending, the duration is what's added, whatever the clip's length.
    if (request.duration !== undefined && !request.extend && !request.drive && !request.source) need.seconds = request.duration;
    return this.callWithFallback("video", ctx, need, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      const video = await videoAt({ fetch: this.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!), modelId: r.offering.modelId,
        ...(asks.length ? { loras: loraFiles(asks, r.offering.loras ?? []).loras } : {}) }, request, opts.signal, opts.onProgress);
      return { video, resolution: r };
    });
  }

  /**
   * A whole clip upscaled by the context's Image upscaling list, in memory; only a host recipe that upscales clips
   * takes it (`upscalesClips`), so no cloud model is resolved. The caller stores it and records the call.
   */
  async upscaleVideo(ctx: CallContext, request: VideoUpscaleRequest, opts: { signal?: AbortSignal; beforeSend?: (resolution: Resolution) => Promise<void>; onProgress?: (p: JobProgress) => void; first?: string[] } = {}): Promise<{ video: GeneratedVideo; resolution: Resolution }> {
    validateVideoUpscale(request);
    return this.callWithFallback("image.upscale", ctx, { clip: true, ...(opts.first?.length ? { first: opts.first } : {}) }, async (r) => {
      opts.signal?.throwIfAborted();
      await opts.beforeSend?.(r);
      opts.signal?.throwIfAborted();
      const ep = r.endpoint;
      const video = await upscaleVideoAt({ fetch: this.fetchFor(ep) ?? fetch, baseUrl: hostOrigin(ep.addresses![0]!), modelId: r.offering.modelId }, request, opts.signal, opts.onProgress);
      return { video, resolution: r };
    });
  }

  // --- Speech ---

  /**
   * Transcribes a WAV clip with the context's Dictation model: the only way
   * a user's audio reaches a model. It resolves like any task: a private or
   * local-only context uses local models only, and picking a cloud model (in
   * a column or a thread) is the user's consent. An endpoint that can't answer is marked down and the next model
   * in the list is tried, within the list's kind (`callWithFallback`); when
   * none can, Offline.
   * The audio is held in memory only. The caller records the call.
   */
  async transcribe(ctx: CallContext, wav: Uint8Array, opts: { language?: string; signal?: AbortSignal } = {}): Promise<{ text: string; resolution: Resolution; audioSeconds?: number }> {
    if (opts.language !== undefined && !LANGUAGE.test(opts.language)) throw new Error("language is a tag such as en or zh");
    if (wav.length > MAX_CLIP_BYTES) throw new Error(`a clip is at most ${MAX_CLIP_SECONDS / 60} minutes`);
    const seconds = wavSeconds(wav);
    if (seconds === undefined) throw new Error("the clip isn't PCM WAV audio");
    return this.callWithFallback("speech.transcribe", this.dictationContext(ctx), {}, async (r) => {
      const text = await transcribeAt(this.speechTarget(r), wav, opts);
      return { text, resolution: r, audioSeconds: seconds };
    });
  }

  /**
   * Speaks one piece of text (a sentence of a message) with the context's
   * Read aloud model, as raw PCM (SPEECH_FORMAT). The voice is `voice`,
   * else this user's setting for `language`, else the model's first voice
   * for that language, else its first voice; the speed likewise. Falls back
   * like `transcribe`, up to the first bytes of audio. Cancelling the stream
   * (or `signal`) cancels the request. The caller records the call.
   */
  async speak(ctx: CallContext, text: string, opts: { voice?: string; speed?: number; language?: string; instruct?: string; signal?: AbortSignal } = {}): Promise<{ audio: ReadableStream<Uint8Array>; resolution: Resolution; voice?: string }> {
    if (!text.trim()) throw new Error("there is nothing to read");
    if (text.length > MAX_SPEAK_CHARS) throw new Error(`a piece of text to speak is at most ${MAX_SPEAK_CHARS} characters`);
    if (opts.speed !== undefined && !(opts.speed >= 0.25 && opts.speed <= 4)) throw new Error("speed is a number from 0.25 to 4");
    return this.callWithFallback("speech.speak", ctx, {}, async (r) => {
      const settings = this.offeringSettings(ctx.userId, r.offering.id).values;
      const voices = r.offering.speak?.voices ?? [];
      const lang = opts.language?.toLowerCase();
      const voice = opts.voice ?? (lang ? settings.voices?.[lang] ?? voices.find((v) => v.language === lang)?.id : undefined) ?? voices[0]?.id;
      const speed = opts.speed ?? settings.speed;
      // A tone goes only to a model that takes one: a fallback without it reads as it always does.
      const instruct = opts.instruct && r.offering.speak?.instruct ? { instruct: opts.instruct } : {};
      const audio = await speakAt(this.speechTarget(r), text, { ...(voice ? { voice } : {}), ...(speed !== undefined ? { speed } : {}), ...instruct, ...(opts.signal ? { signal: opts.signal } : {}) });
      return { audio, resolution: r, ...(voice ? { voice } : {}) };
    });
  }

  /**
   * Whether the context's Read aloud model takes a tone with each piece
   * (`speak.instruct`, Qwen3-TTS CustomVoice), even while its machine is down:
   * only then is the agent asked to write tone notes (docs/memory.md, "Tone notes are not memory").
   */
  speaksWithTone(ctx: CallContext): boolean {
    try {
      return !!this.resolve("speech.speak", ctx, {}, { evenIfDown: true }).offering.speak?.instruct;
    } catch {
      return false;
    }
  }

  /**
   * Whether a context has a model for a speech task now, without calling it:
   * the model's label and kind, or the plain reason it has none.
   */
  speechModel(task: SpeechTask, ctx: CallContext): { label: string; kind: "cloud" | "local" } | { reason: "none" | "down"; problem: string } {
    if (task === "speech.transcribe") ctx = this.dictationContext(ctx);
    try {
      const r = this.resolve(task, ctx);
      return { label: r.label, kind: r.endpoint.kind };
    } catch (e) {
      if (e instanceof Offline) return { reason: "down", problem: `${TASK_NAMES[task]} can't be reached now` };
      if (e instanceof CloudModelForbidden) return { reason: "none", problem: e.message };
      if (!(e instanceof NoModel)) throw e;
      if (!this.listFor(task, ctx)?.list.length) return { reason: "none", problem: `No ${TASK_NAMES[task]} model is set${isRestricted(ctx) ? " in the Private column" : ""}` };
      return { reason: "none", problem: e.message };
    }
  }

  /**
   * Embeds texts with the context's Embeddings model, falling back like
   * `transcribe`. `query` wraps each text as a retrieval query (`queryText`);
   * stored memories are embedded plain. `model` is the offering's model ID:
   * vectors compare only within one model. The caller records nothing: an
   * embedding is bookkeeping, not a call the agent made.
   */
  async embed(ctx: CallContext, texts: string[], opts: { query?: boolean; signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ model: string; vectors: Float32Array[]; resolution: Resolution }> {
    const input = opts.query ? texts.map(queryText) : texts;
    return this.callWithFallback("embedding", ctx, {}, async (r) => {
      const vectors = await embedAt(this.speechTarget(r), input, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
      return { model: r.offering.modelId, vectors, resolution: r };
    });
  }

  /**
   * Scores each text for whether it is about the query, 0 to 1 in order, with the context's Reranking model,
   * falling back like `embed`. Throws NoModel when the list is empty: reranking is optional, and the caller goes
   * on without it. Like an embedding, it is bookkeeping: the caller records nothing.
   */
  async rerank(ctx: CallContext, query: string, texts: string[], opts: { signal?: AbortSignal; timeoutMs?: number } = {}): Promise<{ model: string; scores: number[] }> {
    return this.callWithFallback("rerank", ctx, {}, async (r) => {
      const scores = await rerankAt(this.speechTarget(r), query, texts, { ...(opts.signal ? { signal: opts.signal } : {}), ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) });
      return { model: r.offering.modelId, scores };
    });
  }

  /** The model the context's Embeddings list resolves to now, without calling it (its model ID and whether its endpoint is local), or undefined when it has none usable. */
  embeddingModel(ctx: CallContext): { model: string; local: boolean } | undefined {
    try {
      const r = this.resolve("embedding", ctx);
      return { model: r.offering.modelId, local: r.endpoint.kind === "local" };
    } catch (err) {
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return undefined;
      throw err;
    }
  }

  /** The model the context's Reranking list resolves to now, without calling it, or undefined when it has none usable. */
  rerankModel(ctx: CallContext): string | undefined {
    try {
      return this.resolve("rerank", ctx).offering.modelId;
    } catch (err) {
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return undefined;
      throw err;
    }
  }

  private speechTarget(r: Resolution): SpeechTarget {
    const ep = r.endpoint;
    return { fetch: this.fetchFor(ep) ?? fetch, baseUrl: ep.baseUrl, ...(ep.apiKey ? { apiKey: ep.apiKey } : {}), modelId: r.offering.modelId, name: ep.name };
  }

  /** The level a model thinks at when it can't turn thinking off: medium, or the nearest it has. Undefined when it can't think. */
  mandatoryThinking(o: Pick<Offering, "reasoning">): Exclude<ThinkingLevel, "off"> | undefined {
    return nearestLevel(o.reasoning ?? [], "medium");
  }

  /**
   * Records that a model refused a request with thinking off (some providers
   * require it), so it thinks at mandatoryThinking from then on. Kept for the
   * daemon's run: after a restart the first such request learns it again.
   */
  mustThink(offeringId: string): void {
    this.alwaysThinks.add(offeringId);
  }

  /**
   * Records that a model with no thinking levels thought anyway (a plain
   * llama-server running a model whose template thinks by default), and
   * clears the "can't think" note on the thread's latest call to it. Kept
   * for the daemon's run, like mustThink.
   */
  sawThinking(userId: string, offeringId: string, at: { pool: Pool; threadId: string; task: Task }): void {
    this.thinksUnasked.add(offeringId);
    this.withUser(userId, (db) => {
      db.prepare("UPDATE model_calls SET note = NULL WHERE id = (SELECT max(id) FROM model_calls WHERE pool = ? AND thread = ? AND task = ?) AND offering = ?")
        .run(at.pool, at.threadId, at.task, offeringId);
    });
  }

  /** Whether a model with no thinking levels was seen thinking anyway. */
  thinksOnItsOwn(offeringId: string): boolean {
    return this.thinksUnasked.has(offeringId);
  }

  /**
   * The thinking level a model runs at for a requested one, and a note when it
   * thinks at another level. A model that can't think answers without thinking,
   * saying so unless `unset` (nobody chose a level), its template opens a
   * thought itself (`opensThinking`) or it was seen thinking on its own
   * (sawThinking); one that can't turn
   * thinking off thinks at medium, or the nearest level it has.
   */
  thinkingFor(r: Pick<Resolution, "offering" | "label"> & { endpoint?: Pick<Endpoint, "api"> }, asked: ThinkingLevel = DEFAULT_THINKING, unset = false): { level: ThinkingLevel; note?: string } {
    const levels = r.offering.reasoning ?? [];
    // A template that opens <think> itself with no switch (GLM-5.3-Flash's) thinks on every reply, as startsMidThought has it.
    if (!levels.length) return asked === "off" || unset || r.offering.opensThinking || this.thinksUnasked.has(r.offering.id) ? { level: "off" } : { level: "off", note: `${r.label} can't think, so it answered without thinking` };
    if (asked === "off") {
      if (!r.offering.alwaysThinks && !this.alwaysThinks.has(r.offering.id)) return { level: "off" };
      const level = this.mandatoryThinking(r.offering)!;
      return { level, note: `${r.label} can't turn thinking off, so it thought at ${level}` };
    }
    if ((levels as string[]).includes(asked)) return { level: asked };
    // A host's or LM Studio's thinking switch (one level) is simply on.
    if (levels.length === 1 && (r.endpoint?.api === "host" || r.offering.lmStudio || r.offering.llamaServer)) return { level: levels[0]! };
    const level = nearestLevel(levels, asked)!;
    return { level, note: `${r.label} doesn't think at ${asked}, so it thought at ${level}` };
  }

  /**
   * Records which model answered a call, and returns the record's id. Never
   * any of the conversation's text. A retry within the turn (`retry`)
   * rewrites that turn's record, so a turn is one call.
   */
  recordCall(userId: string, call: { pool: Pool; threadId: string; task: Task; resolution: Resolution; note?: string; audioSeconds?: number; images?: number; clip?: boolean }, opts: { retry?: boolean } = {}): number {
    const r = call.resolution;
    const first = r.skipped[0];
    const fallback = first && `${first.label} was skipped (${first.reason.replace(/^it /, "")}), so ${r.label} answered${r.endpoint.kind === "cloud" && r.profile === "Custom" ? ", a cloud model" : ""}`;
    return this.withUser(userId, (db) => {
      const last = opts.retry ? (db.prepare("SELECT max(id) AS id FROM model_calls WHERE pool = ? AND thread = ? AND task = ?").get(call.pool, call.threadId, call.task) as { id: number | null }).id : null;
      if (last !== null) {
        db.prepare("UPDATE model_calls SET offering = ?, label = ?, endpoint = ?, kind = ?, fallback = ?, note = ? WHERE id = ?")
          .run(r.offering.id, r.label, r.endpoint.name, r.endpoint.kind, fallback ?? null, call.note ?? null, last);
        return last;
      }
      const seconds = call.audioSeconds !== undefined && Number.isFinite(call.audioSeconds) ? Math.max(0, Math.round(call.audioSeconds * 10) / 10) : null;
      const images = call.images !== undefined && Number.isFinite(call.images) ? Math.max(1, Math.round(call.images)) : null;
      return Number(db.prepare("INSERT INTO model_calls (at, pool, thread, task, offering, label, endpoint, kind, fallback, note, audio_seconds, images, clip) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(new Date().toISOString(), call.pool, call.threadId, call.task, r.offering.id, r.label, r.endpoint.name, r.endpoint.kind, fallback ?? null, call.note ?? null, seconds, images, call.clip ? 1 : null).lastInsertRowid);
    });
  }

  /**
   * Adds a finished turn's counts and times to its call record (the thread's
   * latest for the task). Never text, so a "Do not log" thread records it too.
   */
  recordPace(userId: string, threadId: string, pace: Omit<Pace, "tokPerSec" | "promptTokPerSec">, task: Task = "chat", pool?: Pool): void {
    const n = (v: number) => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));
    this.withUser(userId, (db) => db.prepare(`UPDATE model_calls SET read_tokens = ?, prompt_tokens = ?, output_tokens = ?, window = ?, ttft_ms = ?, gen_ms = ?, processed = ?
      WHERE id = (SELECT max(id) FROM model_calls WHERE thread = ? AND task = ? AND (? IS NULL OR pool = ?))`)
      .run(pace.readTokens === undefined ? null : n(pace.readTokens), n(pace.promptTokens), n(pace.outputTokens), n(pace.window), n(pace.ttftMs), n(pace.genMs), n(pace.processed), threadId, task, pool ?? null, pool ?? null));
  }

  /**
   * Adds what the host measured of an image or video call to its record (`recordCall`'s id, so two calls from one
   * thread never swap timings): sampling time, steps, how many it made and the first one's pixels. Never the prompt or the picture.
   */
  recordSampling(userId: string, callId: number, s: CallSampling): void {
    const n = (v: number) => Math.max(0, Math.round(Number.isFinite(v) ? v : 0));
    this.withUser(userId, (db) => db.prepare("UPDATE model_calls SET sampling_ms = ?, steps = ?, images = ?, pixels = ? WHERE id = ?")
      .run(n(s.ms), n(s.steps), Math.max(1, n(s.images)), s.pixels === undefined ? null : n(s.pixels), callId));
  }

  /** The user's recent calls, newest first. With a thread, that thread's only; with `speech: false`, no Dictation or Read aloud. */
  recentCalls(userId: string, opts: { limit?: number; threadId?: string; threadIds?: string[]; pool?: Pool; speech?: false } = {}): CallRecord[] {
    const where = [...(opts.pool ? ["pool = @pool"] : []), ...(opts.threadId ? ["thread = @thread"] : []), ...(opts.threadIds ? ["thread IN (SELECT value FROM json_each(@threads))"] : []),
      ...(opts.speech === false ? ["task NOT LIKE 'speech.%'"] : [])];
    const rows = this.withUser(userId, (db) => db.prepare(`SELECT * FROM model_calls ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY id DESC LIMIT @limit`)
      .all({ ...(opts.pool ? { pool: opts.pool } : {}), ...(opts.threadId ? { thread: opts.threadId } : {}), ...(opts.threadIds ? { threads: JSON.stringify(opts.threadIds) } : {}), limit: opts.limit ?? 50 })) as CallRow[];
    return rows.map(toCall);
  }

  /** How many times each endpoint answered, counted over `model_calls` in these pools rather than over any preview list,
   * and how fast it wrote lately: output tokens over generation time (and prompt tokens read over time to first token)
   * across its last SPEED_CALLS measured turns of the past day, `speedCalls` of them. No measured turn, no speeds.
   * Endpoints with no calls aren't listed; a call to an endpoint since removed counts nowhere. */
  endpointUses(userId: string, pools: Pool[], now = Date.now()): EndpointUse[] {
    if (!pools.length) return [];
    const params = { pools: JSON.stringify(pools), since: new Date(now - SPEED_WINDOW_MS).toISOString(), last: SPEED_CALLS };
    const [rows, paced] = this.withUser(userId, (db) => [
      db.prepare("SELECT endpoint, kind, count(*) AS calls FROM model_calls WHERE pool IN (SELECT value FROM json_each(@pools)) GROUP BY endpoint, kind").all(params),
      db.prepare(`SELECT endpoint, kind, count(*) AS n, sum(output_tokens) AS out, sum(gen_ms) AS gen, sum(processed) AS processed, sum(ttft_ms) AS ttft FROM (
          SELECT endpoint, kind, output_tokens, gen_ms, coalesce(processed, 0) AS processed, coalesce(ttft_ms, 0) AS ttft_ms,
            row_number() OVER (PARTITION BY endpoint, kind ORDER BY id DESC) AS rn
          FROM model_calls WHERE pool IN (SELECT value FROM json_each(@pools)) AND at >= @since AND gen_ms >= 50 AND output_tokens > 0
        ) WHERE rn <= @last GROUP BY endpoint, kind`).all(params),
    ]) as [{ endpoint: string; kind: "local" | "cloud"; calls: number }[], { endpoint: string; kind: "local" | "cloud"; n: number; out: number; gen: number; processed: number; ttft: number }[]];
    const byName = new Map(rows.map((r) => [`${r.kind}/${r.endpoint}`, r.calls]));
    const paceByName = new Map(paced.map((r) => [`${r.kind}/${r.endpoint}`, r]));
    return this.endpoints(userId).flatMap((e) => {
      const calls = byName.get(`${e.kind}/${e.name}`);
      if (!calls) return [];
      const p = paceByName.get(`${e.kind}/${e.name}`);
      const s = p && speeds({ promptTokens: 0, outputTokens: p.out, window: 0, ttftMs: p.ttft, genMs: p.gen, processed: p.processed });
      return [{ endpointId: e.id, calls, ...(s?.tokPerSec !== undefined ? { tokPerSec: s.tokPerSec, speedCalls: p!.n } : {}),
        ...(s?.tokPerSec !== undefined && s.promptTokPerSec !== undefined ? { promptTokPerSec: s.promptTokPerSec } : {}) }];
    });
  }

  /** Paged call metadata, restricted to the displayed pools before counting. */
  callHistory(userId: string, opts: { limit: number; offset: number; q: string; pools: Pool[]; threadIds?: string[] }) {
    const where = "pool IN (SELECT value FROM json_each(@pools)) AND instr(lower(label || ' ' || endpoint || ' ' || task || ' ' || thread || ' ' || at || ' ' || coalesce(fallback, '') || ' ' || coalesce(note, '')), lower(@q)) > 0" +
      (opts.threadIds ? " AND thread IN (SELECT value FROM json_each(@threads))" : "");
    const params = { pools: JSON.stringify(opts.pools), q: opts.q, ...(opts.threadIds ? { threads: JSON.stringify(opts.threadIds) } : {}) };
    return this.withUser(userId, (db) => {
      const total = (db.prepare(`SELECT count(*) AS n FROM model_calls WHERE ${where}`).get(params) as { n: number }).n;
      const rows = db.prepare(`SELECT * FROM model_calls WHERE ${where} ORDER BY id DESC LIMIT @limit OFFSET @offset`).all({ ...params, limit: opts.limit, offset: opts.offset }) as CallRow[];
      return { total, entries: rows.map(toCall) };
    });
  }

  /**
   * Adds one call's tokens to a thread's running totals, for calls Lyrica
   * doesn't make itself (Claude Code in the thread's sandbox, counted by its relay):
   * no call record, only the count the usage view sums.
   */
  addCallTotals(userId: string, pool: Pool, threadId: string, label: string, kind: "local" | "cloud", input: number, output: number): void {
    const n = (v: number) => (Number.isFinite(v) && v > 0 ? Math.round(v) : 0);
    const [i, o] = [n(input), n(output)];
    if (!i && !o) return;
    this.withUser(userId, (db) => db.prepare(`INSERT INTO call_totals (pool, thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms, calls) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 1)
      ON CONFLICT (pool, thread, label, kind) DO UPDATE SET tokens = tokens + excluded.tokens, input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens, calls = calls + 1`).run(pool, threadId, label, kind, i + o, i, o));
  }

  /**
   * Turns and recursively nested subagents, filtered by both pool and thread. A subagent's own tokens count through its run, never its call records,
   * so a project tree that lists it isn't counted twice; Claude Code run from a subagent's thread, which its run doesn't count, still counts there.
   * A local subagent's GPU time, which its run doesn't keep, comes from its call records, under its parent.
   * `input` and `output` split `tokens` where it is known: totals folded before user step 17 count in `tokens` alone.
   */
  usage(userId: string, pool: Pool, threadIds: string[]): UsageRow[] {
    const rows = this.withUser(userId, (db) => db.prepare(`
      SELECT thread AS threadId, label, kind, sum(tokens) AS tokens, sum(input) AS input, sum(output) AS output, sum(gpu_ms) AS gpuMs FROM (
        SELECT thread, label, kind, coalesce(read_tokens, prompt_tokens, 0) + coalesce(output_tokens, 0) AS tokens,
          coalesce(read_tokens, prompt_tokens, 0) AS input, coalesce(output_tokens, 0) AS output,
          CASE WHEN kind = 'local' THEN coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) ELSE 0 END AS gpu_ms
        FROM model_calls WHERE pool = @pool AND thread IN (SELECT value FROM json_each(@threads)) AND task = 'chat'
          AND (prompt_tokens IS NOT NULL OR read_tokens IS NOT NULL OR output_tokens IS NOT NULL) AND thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool)
        UNION ALL SELECT thread, label, kind, tokens, input_tokens, output_tokens, gpu_ms FROM call_totals
          WHERE pool = @pool AND thread IN (SELECT value FROM json_each(@threads))
            AND (label = 'Claude Code' OR label LIKE 'Claude Code/%' OR thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool))
      ) GROUP BY thread, label, kind`).all({ pool, threads: JSON.stringify(threadIds) })) as
      { threadId: string; label: string; kind: "local" | "cloud"; tokens: number; input: number; output: number; gpuMs: number }[];
    const result: UsageRow[] = rows.map(r => ({ threadId: r.threadId, label: r.label, kind: r.kind, tokens: r.tokens, input: r.input, output: r.output, ...(r.kind === "local" ? { gpuMs: r.gpuMs } : {}) }));
    const runs = this.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, r.model AS label, r.offering, r.input_tokens AS input, r.output_tokens AS output
      FROM descendants d JOIN subagent_runs r ON r.thread = d.thread AND r.pool = @pool
      WHERE d.thread != d.root`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; offering: string | null; input: number; output: number }[];
    for (const r of runs) {
      // A subagent that used nothing yet, or failed before its first answer, has no row.
      if (!r.input && !r.output) continue;
      const kind = r.offering ? this.offering(userId, r.offering)?.endpoint.kind : undefined;
      const existing = result.find(x => x.threadId === r.threadId && x.label === r.label && x.kind === kind);
      if (existing) { existing.tokens += r.input + r.output; existing.input += r.input; existing.output += r.output; }
      else result.push({ threadId: r.threadId, label: r.label, ...(kind ? { kind } : {}), tokens: r.input + r.output, input: r.input, output: r.output });
    }
    // The cache's share, from call records that measured it, counted where their tokens are: a subagent's under its parent. Folded totals never measured it.
    const cache = this.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, c.label, c.kind, sum(max(c.read_tokens - c.processed, 0)) AS cached, sum(c.read_tokens) AS measured
      FROM descendants d JOIN model_calls c ON c.thread = d.thread AND c.pool = @pool
      WHERE c.task = 'chat' AND c.read_tokens > 0 AND c.processed IS NOT NULL
        AND (d.thread != d.root OR d.thread NOT IN (SELECT thread FROM subagent_runs WHERE pool = @pool))
      GROUP BY d.root, c.label, c.kind`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; kind: "local" | "cloud"; cached: number; measured: number }[];
    for (const c of cache) {
      const row = result.find(x => x.threadId === c.threadId && x.label === c.label && (x.kind === undefined || x.kind === c.kind));
      if (row) { row.cached = (row.cached ?? 0) + c.cached; row.measured = (row.measured ?? 0) + c.measured; }
    }
    // A local subagent's GPU time, from its measured call records and their folded totals, counted under its parent as its tokens are.
    const gpu = this.withUser(userId, db => db.prepare(`WITH RECURSIVE descendants(root, thread) AS (
      SELECT value, value FROM json_each(@threads)
      UNION SELECT d.root, r.thread FROM descendants d JOIN subagent_runs r ON r.parent = d.thread AND r.pool = @pool
    ) SELECT d.root AS threadId, c.label, sum(c.gpu_ms) AS gpuMs FROM descendants d JOIN (
        SELECT thread, label, coalesce(ttft_ms, 0) + coalesce(gen_ms, 0) AS gpu_ms FROM model_calls
          WHERE pool = @pool AND task = 'chat' AND kind = 'local' AND (ttft_ms IS NOT NULL OR gen_ms IS NOT NULL)
        UNION ALL SELECT thread, label, gpu_ms FROM call_totals WHERE pool = @pool AND kind = 'local' AND gpu_ms > 0
      ) c ON c.thread = d.thread
      WHERE d.thread != d.root GROUP BY d.root, c.label`).all({ pool, threads: JSON.stringify(threadIds) })) as { threadId: string; label: string; gpuMs: number }[];
    for (const g of gpu) {
      const row = result.find(x => x.threadId === g.threadId && x.label === g.label && x.kind !== "cloud");
      if (row) row.gpuMs = (row.gpuMs ?? 0) + g.gpuMs;
    }
    return result;
  }

  /** Each copy's median speeds over its last twenty measured calls, for this user. */
  speedsByOffering(userId: string): Map<string, { tokPerSec?: number; promptTokPerSec?: number }> {
    const rows = this.withUser(userId, (db) => db.prepare(`SELECT * FROM (
      SELECT *, row_number() OVER (PARTITION BY offering ORDER BY id DESC) AS k FROM model_calls WHERE gen_ms IS NOT NULL
    ) WHERE k <= 20`).all()) as CallRow[];
    const by = new Map<string, Pace[]>();
    for (const r of rows) { const p = toCall(r).pace; if (p) by.set(r.offering, [...(by.get(r.offering) ?? []), p]); }
    const median = (xs: (number | undefined)[]) => {
      const v = xs.filter((x): x is number => x !== undefined).sort((a, b) => a - b);
      return v.length ? (v.length % 2 ? v[(v.length - 1) / 2]! : Math.round(((v[v.length / 2 - 1]! + v[v.length / 2]!) / 2) * 10) / 10) : undefined;
    };
    return new Map([...by].map(([id, ps]) => {
      const tok = median(ps.map((p) => p.tokPerSec));
      const prompt = median(ps.map((p) => p.promptTokPerSec));
      return [id, { ...(tok !== undefined ? { tokPerSec: tok } : {}), ...(prompt !== undefined ? { promptTokPerSec: prompt } : {}) }];
    }));
  }

  /**
   * The chat models a context may use, by label, for the agent to name: listed, and not image, speech or embedding models.
   * `paid` when its price is known and isn't free.
   */
  /** `claudePlan`: on the user's Claude plan (docs/models.md, "Claude on the user's plan"), which a step naming Claude picks. */
  textModels(ctx: CallContext): (Named & { local: boolean; vision: boolean; paid: boolean; claudePlan?: true })[] {
    return this.allowed(ctx).flatMap(({ endpoint, offerings }) => offerings
      .filter((o) => o.status === "listed" && o.tools !== false && !o.embedding && !o.rerank && !o.image && !o.transcribe && !o.speak && !o.recipe && !o.translates)
      .map((o) => ({ id: o.id, label: labelOf(endpoint, o), local: endpoint.kind === "local", vision: !!o.vision, paid: knownPaid(endpoint, o), ...(endpoint.api === "claude" ? { claudePlan: true as const } : {}) })));
  }

  /** Every endpoint and model a context may use. For a restricted context, local endpoints only. */
  allowed(ctx: CallContext): { endpoint: Endpoint; offerings: Offering[] }[] {
    const c = this.catalog(ctx.userId);
    return [...c.endpoints.values()]
      .filter((e) => !isRestricted(ctx) || e.kind === "local")
      .map((endpoint) => ({ endpoint, offerings: [...c.offerings.values()].filter((o) => o.endpointId === endpoint.id) }));
  }

  /**
   * The list that decides a task, after `same` and the chat fallback, with
   * tombstoned entries dropped: the thread's own list, else its preset's,
   * else its column's. A restricted context ignores a general preset and
   * reads the Private column. `profile` names the preset the list came
   * from, or "Custom" for a column's own table.
   */
  private listFor(task: Task, ctx: CallContext, c = this.catalog(ctx.userId)): { list: ModelRef[]; source: "thread" | "preset" | "column"; profile: string } | undefined {
    const restricted = isRestricted(ctx);
    const column = restricted ? "private" : "general";
    return this.withUser(ctx.userId, (db) => {
      const col = this.readColumn(db, column);
      const chosen = ctx.preset ? this.presetRow(db, ctx.preset) : undefined;
      const honored = chosen && (!restricted || chosen.scope === "private") ? chosen : undefined;
      const columnPreset = col.preset && (!restricted || col.preset.scope === "private") ? col.preset : null;
      const table = honored?.entries ?? columnPreset?.entries ?? col.entries;
      const profile = honored?.name ?? columnPreset?.name ?? "Custom";
      const live = (list: ModelRef[] | undefined) => list?.flatMap((r): ModelRef[] => {
        const id = this.follow(refId(r));
        if (!id) return [];
        return "groupId" in r ? (c.groups.has(id) ? [{ groupId: id }] : []) : [{ offeringId: id }];
      });
      const of = (t: Task, threadOverride = true): { list: ModelRef[]; source: "thread" | "preset" | "column"; profile: string } | undefined => {
        const own = threadOverride ? live(ctx.overrides?.[t]) : undefined;
        if (own?.length) return { list: own, source: "thread", profile };
        let e = table[t];
        if (e && !isList(e)) e = table[e.same];
        const listed = live(isList(e) ? e : undefined);
        return listed?.length ? { list: listed, source: honored ? "preset" : "column", profile } : undefined;
      };
      // Fast images with no list of its own goes down the column's Quality images list, where a quality-only model is passed by (unfit);
      // not a thread's own Quality images pick, which replaces the whole list and may hold quality models only.
      return of(task) ?? (task === "image.fast" ? of("image.create", false) : OWN_LIST_ONLY.includes(task) ? undefined : of("chat"));
    });
  }

  /**
   * The context Dictation runs in: as given when it has a Dictation list
   * (the thread's or its column's); otherwise made local-only, so the
   * Private column's list answers and every cloud model, a group's cloud
   * copy included, is skipped. A cloud model hears a voice only when it was picked.
   */
  dictationContext(ctx: CallContext): CallContext {
    return isRestricted(ctx) || this.listFor("speech.transcribe", ctx) ? ctx : { ...ctx, localOnly: true };
  }

  /** Why a model's machine is away now, if it is: stale, or down in the health cache. */
  private away(ep: Endpoint, opts: ResolveOptions, o: Offering): string | undefined {
    if (ep.stale) return `${ep.name} hasn't answered for ${STALE_DAYS} days`;
    if (ep.signedOut) return `${ep.name} is signed out`;
    if (ep.pausedAt) return `${ep.name} is paused`;
    if (this.planFallingBack(ep.id)) return `${ep.name} has reached its plan's limit`;
    const m = this.modelDown.get(o.id);
    if (m !== undefined && Date.now() - m < HEALTH_MS) return `${ep.name} couldn't run it`;
    if (opts.except?.has(ep.id)) return `${ep.name} is down`;
    const h = this.health.get(ep.id);
    if (!opts.evenIfDown && h && !h.up && Date.now() - h.at < HEALTH_MS) return `${ep.name} is down`;
    return undefined;
  }

  /** Why a model can't take this call now, if it can't. */
  private unfit(task: Task, o: Offering, ep: Endpoint, need: Need): string | undefined {
    if (o.status === "gone") return `it has been missing from ${ep.name} for ${GONE_DAYS} days`;
    if (ep.api === "claude-console" && (task === "embedding" || task === "rerank" || task.startsWith("speech."))) return "Claude Console only answers with text";
    if (creates(task) && !o.image) return "it doesn't make images";
    // Only a model host makes clips, and only one whose recipe does what the call needs.
    if (task === "video" && ep.api !== "host") return "only a model host makes videos";
    if (task === "video" && !o.video && !o.animate && !o.motion && !o.videoEdit) return "it doesn't make videos";
    // A call says what kind of clip it makes; a need without one (the thread drawer's Videos row) takes any video recipe.
    if (task === "video" && need.extend) { if (!o.extend) return "it doesn't extend clips"; }
    else if (task === "video" && need.videoEdit) { if (!o.videoEdit) return "it doesn't edit clips"; }
    else if (task === "video" && need.motion && !o.motion) return "it doesn't move an image as a clip does";
    else if (task === "video" && !need.motion && need.animate !== undefined && (need.animate ? !o.animate : !o.video)) return need.animate ? "it doesn't animate images" : "it doesn't make videos from a prompt";
    if (task === "video" && need.seconds !== undefined && o.longestSeconds && need.seconds > o.longestSeconds) return `it makes videos of at most ${o.longestSeconds} s`;
    if (task === "vision" && !o.vision) return "it can't see images";
    // Cloud adapters constrain their tasks; local endpoints keep capability-based routing.
    if (task.startsWith("image.") && ep.kind === "cloud") {
      const provider = CLOUD_IMAGE_PROVIDERS[ep.api];
      if (!provider || task === "image.upscale" || task === "image.translate" || (creates(task) && !provider.create) || (task === "image.edit" && !provider.edit)) return "this endpoint has no image provider for the task";
      if (task === "image.edit" && need.imageMask && !provider.mask) return "this image provider does not accept masks";
      if (need.imageReferences && !provider.references) return "this image provider does not take reference images";
    }
    // A job's own settings: only a model host takes them, whatever kind its endpoint is.
    if (task.startsWith("image.") && need.sampling && ep.api !== "host") return "this image provider does not take steps, CFG, a seed or other sampling settings";
    if (creates(task) && need.imageTier
      && o.useFor && o.useFor !== "both" && o.useFor !== need.imageTier) return `it is for ${o.useFor} images`;
    if (task === "image.upscale" && !o.upscale) return "it doesn't upscale images";
    if (task === "image.upscale" && need.clip && !o.upscalesClips) return "it doesn't upscale clips";
    if (task === "image.edit" && !o.edit) return "it doesn't edit images";
    // Only a translation pipeline on a model host is tried: a picture's text stays on the operator's machines.
    if (task === "image.translate" && (!o.translates || ep.api !== "host")) return "it isn't a translation pipeline";
    // A host recipe whose template takes no mask; one listed before hosts said so is tried.
    if (task === "image.edit" && need.imageMask && o.mask === false) return "it doesn't take a mask";
    // A host recipe takes as many reference images as its template; one listed before hosts said so is tried.
    if (need.imageReferences && o.references !== undefined && o.references < need.imageReferences)
      return o.references ? `it takes at most ${o.references} reference images` : "it doesn't take reference images";
    const lora = this.loraUnfit(o, need);
    if (lora) return lora;
    if (task === "rerank" && !o.rerank) return "it isn't a reranker";
    if (task === "speech.transcribe" && !o.transcribe) return "it doesn't transcribe speech";
    if (task === "speech.speak" && !o.speak?.voices.length) return "it doesn't speak";
    if (need.tools && o.tools === false) return "it can't use tools";
    if (need.tokens && o.contextWindow && o.contextWindow < need.tokens) return `its context window (${o.contextWindow} tokens) is smaller than the conversation`;
    return undefined;
  }

  /** Why a model can't take the LoRAs a call names, if it can't: only a host recipe takes LoRAs, and only those on its host that fit it. */
  private loraUnfit(o: Offering, need: Need): string | undefined {
    if (!need.loras?.length) return undefined;
    if (!o.loras?.length) return "it takes no LoRAs";
    const { missing } = loraFiles(need.loras.map((name) => ({ name, strength: 1 })), o.loras);
    return missing.length ? `it has no LoRA called ${missing.map((n) => `"${n}"`).join(" or ")}` : undefined;
  }

  /**
   * Checks a list before it is saved: every entry exists; `kind` local takes
   * local models only (a group needs a member of it); image and speech tasks
   * take models that can do the job.
   */
  private checkList(userId: string, list: ModelRef[], opts: { kind?: "local"; task: Task }): ModelRef[] {
    const c = this.catalog(userId);
    const out: ModelRef[] = [];
    const fits = (o: Offering) => (opts.task === "vision" ? !!o.vision : opts.task === "rerank" ? !!o.rerank : creates(opts.task) ? !!o.image : opts.task === "image.edit" ? !!o.edit : opts.task === "image.translate" ? !!o.translates : opts.task === "image.upscale" ? !!o.upscale
      : opts.task === "video" ? !!(o.video || o.animate || o.motion || o.videoEdit) : opts.task === "speech.transcribe" ? !!o.transcribe : opts.task === "speech.speak" ? !!o.speak?.voices.length : true);
    for (const ref of list) {
      const id = ref && typeof ref === "object" ? refId(ref) : undefined;
      if (!id || typeof id !== "string") throw new NoModel("a list holds models or groups");
      if (out.some((r) => refId(r) === id)) continue;
      if ("groupId" in ref) {
        const g = c.groups.get(ref.groupId);
        if (!g) throw new NoModel(`no group ${ref.groupId}`);
        const members = g.members.map((m) => c.offerings.get(m)).filter((o): o is Offering => !!o);
        if (opts.kind === "local" && !members.some((o) => c.endpoints.get(o.endpointId)!.kind === "local")) {
          throw new CloudModelForbidden(`the group ${g.name} has no local copy, and only local models are allowed here`);
        }
        if (!members.some(fits)) throw new Error(`no copy in the group ${g.name} can do ${opts.task}`);
        out.push({ groupId: g.id });
      } else {
        const o = c.offerings.get(ref.offeringId);
        if (!o) throw new NoModel(`no model ${ref.offeringId}`);
        const ep = c.endpoints.get(o.endpointId)!;
        if (opts.kind === "local" && ep.kind !== "local") throw new CloudModelForbidden(`${labelOf(ep, o)} is a cloud model, and only local models are allowed here`);
        if (!fits(o)) throw new Error(`${labelOf(ep, o)} can't do ${opts.task}`);
        out.push({ offeringId: o.id });
      }
    }
    return out;
  }

  private check(userId: string, ref: ModelRef, localOnly: boolean): void {
    this.checkList(userId, [ref], { kind: localOnly ? "local" : undefined, task: "chat" });
  }

  /** Follows redirects. Undefined for a removed model or group. */
  private follow(id: string): string | undefined {
    const db = this.self();
    for (let hops = 0; hops < 16; hops++) {
      const r = db.prepare("SELECT to_id FROM offering_redirects WHERE from_id = ?").get(id) as { to_id: string | null } | undefined;
      if (!r) return id;
      if (!r.to_id) return undefined;
      id = r.to_id;
    }
    return undefined;
  }

  // --- Storage ---

  private catalog(userId: string): Catalog {
    const now = Date.now();
    const read = (db: Db, shared: boolean) => ({
      endpoints: (db.prepare("SELECT * FROM endpoints ORDER BY name").all() as EndpointRow[]).map((r) => toEndpoint(r, shared, now)),
      offerings: (db.prepare("SELECT * FROM offerings ORDER BY model").all() as OfferingRow[]).map((r) => toOffering(r, now)),
      groups: (db.prepare("SELECT * FROM model_groups ORDER BY name").all() as GroupRow[]).map((r) => toGroup(r, shared)),
    });
    const own = this.withUser(userId, (db) => read(db, false));
    const shared = read(this.self(), true);
    // A plan's chat models don't make images, whatever a switch set: its image model does.
    const plans = new Set([...own.endpoints, ...shared.endpoints].filter((e) => isPlan(e.api)).map((e) => e.id));
    for (const o of [...own.offerings, ...shared.offerings]) {
      if (plans.has(o.endpointId) && o.modelId !== PLAN_IMAGE_MODEL) { delete o.image; delete o.edit; delete o.upscale; delete o.video; delete o.animate; delete o.motion; delete o.videoEdit; delete o.useFor; }
    }
    const all = [...own.offerings, ...shared.offerings];
    return {
      endpoints: new Map([...own.endpoints, ...shared.endpoints].map((e) => [e.id, e])),
      offerings: new Map(all.filter((o) => !o.disabled).map((o) => [o.id, o])),
      disabled: new Map(all.filter((o) => o.disabled).map((o) => [o.id, o])),
      groups: new Map([...own.groups, ...shared.groups].map((g) => [g.id, g])),
    };
  }

  /** Members must exist, be on different endpoints, and for a shared group be shared. */
  private checkMembers(userId: string, members: string[], shared: boolean): string[] {
    const c = this.catalog(userId);
    const endpoints = new Set<string>();
    const out: string[] = [];
    for (const id of members) {
      const o = c.offerings.get(id);
      if (!o) throw new NoModel(`no model ${id}`);
      const ep = c.endpoints.get(o.endpointId)!;
      if (shared && !ep.shared) throw new Error("a shared group takes shared models only");
      if (endpoints.has(ep.id)) throw new Error(`a group holds one copy per endpoint, and ${ep.name} is already in it`);
      endpoints.add(ep.id);
      out.push(id);
    }
    return out;
  }

  /**
   * A call to the endpoint succeeded: it isn't down, so it can't go stale.
   * Stale counts only failures with no success since.
   */
  reportUp(userId: string, endpointId: string): void {
    this.health.set(endpointId, { up: true, at: Date.now() });
    const sql = "UPDATE endpoints SET down_since = NULL WHERE id = ? AND down_since IS NOT NULL";
    if (this.isShared(endpointId)) this.self().prepare(sql).run(endpointId);
    else this.withUser(userId, (db) => db.prepare(sql).run(endpointId));
  }

  private isShared(endpointId: string): boolean {
    return !!this.self().prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId);
  }

  /**
   * A saved workflow's models as offering IDs, so renaming an endpoint breaks
   * nothing and the IDs are indexed and rewritten like any list. A name that
   * isn't one of the user's models is refused.
   */
  workflowSpec<T>(userId: string, spec: T): T {
    const name = (v: unknown) => {
      const ref = typeof v === "string" ? this.find(userId, v) : undefined;
      if (!ref) throw new NoModel(`no model ${String(v)}; name it as <endpoint>/<model>`);
      return refId(ref);
    };
    const s = JSON.parse(JSON.stringify(spec ?? {})) as { chain?: { model?: string }[]; council?: { models?: string[] } };
    for (const step of s.chain ?? []) if (step.model) step.model = name(step.model);
    if (s.council?.models) s.council.models = s.council.models.map(name);
    return s as T;
  }

  /** Records this user's shared references again, after something outside the router (a saved workflow) changed them. */
  reindex(userId: string): void {
    this.withUser(userId, (db) => this.index(userId, db));
  }

  /** Records whether an endpoint answered, for stale and for the router's health cache. */
  private seen(ep: Endpoint, up: boolean, userId: string): void {
    this.health.set(ep.id, { up, at: Date.now() });
    const sql = up ? "UPDATE endpoints SET down_since = NULL WHERE id = ?" : "UPDATE endpoints SET down_since = ? WHERE id = ? AND down_since IS NULL";
    const args = up ? [ep.id] : [new Date().toISOString(), ep.id];
    if (ep.shared) this.self().prepare(sql).run(...args);
    else this.withUser(userId, (db) => db.prepare(sql).run(...args));
  }

  private setting(userId: string, key: string): string | undefined {
    return this.withUser(userId, (db) => (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value);
  }

  private setSetting(userId: string, key: string, value: string): void {
    this.withUser(userId, (db) => db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value));
  }

  private threadChoice(userId: string, threadId: string, column: "preset" | "thinking" | "fallback" | "context", value: string | number | null): void {
    this.withUser(userId, (db) => {
      db.prepare("INSERT OR IGNORE INTO thread_choices (thread) VALUES (?)").run(threadId);
      db.prepare(`UPDATE thread_choices SET ${column} = ? WHERE thread = ?`).run(value, threadId);
    });
  }

  private self(): Db { return this.keyring.self(); }

  private withUser<T>(userId: string, fn: (db: Db) => T): T {
    const self = this.self();
    const db = this.users.openUserDb(userId);
    try {
      this.sync(userId, db, self);
      if (!this.ready.has(userId)) { this.index(userId, db); this.ready.add(userId); }
      return fn(db);
    } finally {
      db.close();
    }
  }

  /** Applies the shared redirects this user hasn't applied yet, then drops redirects nobody still needs. */
  private sync(userId: string, db: Db, self: Db): void {
    const pending = self.prepare("SELECT r.from_id, r.label FROM redirect_pending p JOIN offering_redirects r ON r.from_id = p.from_id WHERE p.user = ?")
      .all(userId) as { from_id: string; label: string }[];
    if (!pending.length) return;
    const map = new Map(pending.map((r) => [r.from_id, this.follow(r.from_id) ?? null]));
    const labels = new Map(pending.map((r) => [r.from_id, r.label]));
    // The rewrite and its notice together; if anything stops before the pending rows go, the rewrite runs again and changes nothing.
    db.transaction(() => {
      const lines = rewrite(db, map, (id) => labels.get(id) ?? id, (id) => this.labelIn(self, id));
      if (lines.length) addNotice(db, lines);
    })();
    const done = self.prepare("DELETE FROM redirect_pending WHERE from_id = ? AND user = ?");
    const unused = self.prepare("DELETE FROM offering_redirects WHERE from_id = ? AND NOT EXISTS (SELECT 1 FROM redirect_pending WHERE from_id = ?)");
    self.transaction(() => { for (const r of pending) { done.run(r.from_id, userId); unused.run(r.from_id, r.from_id); } })();
    this.index(userId, db);
  }

  /** Records which shared models and groups this user's lists name: shared offerings and groups, and redirected IDs, only. */
  private index(userId: string, db: Db): void {
    const self = this.self();
    const shared = new Set((self.prepare("SELECT id FROM offerings UNION SELECT id FROM model_groups UNION SELECT from_id FROM offering_redirects").all() as { id: string }[]).map((r) => r.id));
    const refs = [...collectRefs(db).keys()].filter((id) => shared.has(id));
    self.transaction(() => {
      self.prepare("DELETE FROM shared_refs WHERE user = ?").run(userId);
      const add = self.prepare("INSERT OR IGNORE INTO shared_refs (user, ref) VALUES (?, ?)");
      for (const r of refs) add.run(userId, r);
      self.prepare("INSERT OR IGNORE INTO shared_refs_indexed (user) VALUES (?)").run(userId);
      const pins = (db.prepare("SELECT DISTINCT pin FROM endpoints WHERE api = 'host' AND pin IS NOT NULL ORDER BY pin").all() as { pin: string }[]).map((r) => r.pin);
      self.prepare("INSERT OR REPLACE INTO host_pins (user, pins) VALUES (?, ?)").run(userId, JSON.stringify(pins));
    })();
  }

  /** Where this user's own lists use each offering or group. */
  private uses(userId: string): Map<string, Use[]> {
    return this.withUser(userId, (db) => collectRefs(db));
  }

  /** A model's or group's label as stored in `db`, with `prefix` (`shared.` for self.db). */
  private labelIn(db: Db, id: string, prefix = SHARED): string | undefined {
    const o = db.prepare("SELECT e.name, o.model FROM offerings o JOIN endpoints e ON e.id = o.endpoint WHERE o.id = ?").get(id) as { name: string; model: string } | undefined;
    if (o) return `${prefix}${o.name}/${o.model}`;
    const g = db.prepare("SELECT name FROM model_groups WHERE id = ?").get(id) as { name: string } | undefined;
    return g && `the group ${prefix}${g.name}`;
  }

  /**
   * Retires offerings or groups: `pairs` lists each from → to (null for
   * removed), then `change` runs in the same transaction. A personal one's
   * owner rewrites their lists at once; a shared one's redirects are followed
   * at once and wait for each user, who rewrites their lists at their next
   * open. Shared groups are rewritten at once.
   */
  private retire(actor: User, shared: boolean, pairs: (db: Db) => [string, string | null][], change: (db: Db) => void): void {
    if (shared) {
      if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints and groups");
      this.retireShared(pairs, change);
      return;
    }
    this.withUser(actor.id, (db) => {
      db.transaction(() => {
        const list = pairs(db);
        const labels = new Map(list.map(([from]) => [from, this.labelIn(db, from, "") ?? from]));
        change(db);
        rewrite(db, new Map(list), (id) => labels.get(id) ?? id, (id) => this.labelIn(db, id, "") ?? this.labelIn(this.self(), id));
      })();
      this.index(actor.id, db);
    });
  }

  /** The shared half of retire: redirects every user's lists catch up with, and shared groups rewritten now. */
  private retireShared(pairs: (db: Db) => [string, string | null][], change: (db: Db) => void): void {
    const self = this.self();
    const users = this.users.all();
    self.transaction(() => {
      const list = pairs(self);
      const now = new Date().toISOString();
      for (const [from, to] of list) {
        // Earlier redirects to `from` now point straight at its target, so chains stay one hop long and can't loop.
        self.prepare("UPDATE offering_redirects SET to_id = ? WHERE to_id = ?").run(to, from);
        self.prepare("INSERT OR REPLACE INTO offering_redirects (from_id, to_id, label, created_at) VALUES (?, ?, ?, ?)").run(from, to, this.labelIn(self, from) ?? from, now);
        for (const u of users) self.prepare("INSERT OR IGNORE INTO redirect_pending (from_id, user) VALUES (?, ?)").run(from, u.id);
      }
      change(self);
      const map = new Map(list);
      moveSettings(self, map);
      for (const g of self.prepare("SELECT id, members FROM model_groups").all() as { id: string; members: string }[]) {
        const next = mapMembers(JSON.parse(g.members), map);
        if (next) self.prepare("UPDATE model_groups SET members = ? WHERE id = ?").run(JSON.stringify(next), g.id);
      }
    })();
  }

  /** Shared endpoints change only with an administrator; own endpoints, only as their user. */
  private write(actor: User, endpointId: string, fn: (db: Db) => void): void {
    if (this.isShared(endpointId)) {
      if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints");
      return fn(this.self());
    }
    this.withUser(actor.id, (db) => {
      if (!db.prepare("SELECT 1 FROM endpoints WHERE id = ?").get(endpointId)) throw new Error(`no endpoint ${endpointId}`);
      fn(db);
    });
  }

  private place(actor: User, shared: boolean, fn: (db: Db) => void): void {
    if (!shared) return this.withUser(actor.id, fn);
    if (!this.users.get(actor.id)?.admin) throw new Forbidden("only an administrator can change shared endpoints and groups");
    fn(this.self());
  }
}

/** A plan's sign-in as it may be stored: a Claude plan's says only that it is signed in, and never holds a token. */
function checkSignIn(plan: PlanKind, c: PlanCredential | ClaudeSignedIn): PlanCredential | ClaudeSignedIn {
  if (plan !== "claude") return checkCredential(c as PlanCredential);
  const { email } = c as ClaudeSignedIn;
  if ((c as ClaudeSignedIn).claude !== true) throw new Error("a Claude plan signs in with Claude Code");
  return { claude: true, ...(typeof email === "string" && email.trim() ? { email: email.trim().slice(0, 200) } : {}) };
}

function checkCredential(c: PlanCredential): PlanCredential {
  if (typeof c?.access !== "string" || !c.access || typeof c.refresh !== "string" || !c.refresh || typeof c.expires !== "number") {
    throw new Error("a plan's sign-in needs its access and refresh tokens and when it expires");
  }
  const { type: _t, ...rest } = c;
  return rest as PlanCredential;
}

/** Tasks a hand-set switch can take away from a model, and the capability each needs. */
const DROPPABLE: [Task, (o: Offering) => boolean][] = [
  ["image.fast", (o) => !!o.image], ["image.create", (o) => !!o.image], ["image.edit", (o) => !!o.edit], ["image.translate", (o) => !!o.translates], ["image.upscale", (o) => !!o.upscale], ["speech.transcribe", (o) => !!o.transcribe],
];
/** What to call a model: an image model (a host recipe, or a plan's image tool) by its name, anything else by its model ID. */
export const modelName = (o: { modelId: string; recipe?: string }) => o.recipe ?? o.modelId;

/** Console bills the workspace even though its Models API does not list rates. */
const knownPaid = (ep: Endpoint, o: Offering): boolean => ep.api === "claude-console" || (!!o.price && !o.price.free);
const labelOf = (ep: Endpoint, o: Offering) => `${ep.shared ? SHARED : ""}${ep.name}/${modelName(o)}`;

function checkName(name: string): void {
  if (!NAME.test(name)) throw new Error("endpoint names use letters, digits and '-'");
}

function checkAddresses(addresses: string[]): string[] {
  const list = (Array.isArray(addresses) ? addresses : []).map((a) => String(a).trim()).filter(Boolean);
  if (!list.length) throw new Error("a model host needs at least one address");
  for (const a of list) hostOrigin(a);
  return list;
}

function checkGroupName(name: string): string {
  const n = String(name ?? "").trim();
  if (!n || n.length > 80) throw new Error("a group needs a name of up to 80 characters");
  return n;
}

function checkPresetName(name: string): string {
  const n = String(name ?? "").trim();
  if (!n || n.length > 40) throw new Error("a preset needs a name of up to 40 characters");
  if (n.toLowerCase() === "custom") throw new Error("a preset can't be called Custom");
  return n;
}

/** The level in `levels` nearest `asked`; between two equally near, the lower. */
function nearestLevel(levels: readonly Exclude<ThinkingLevel, "off">[], asked: ThinkingLevel): Exclude<ThinkingLevel, "off"> | undefined {
  const at = THINKING_LEVELS.indexOf(asked);
  return [...levels].sort((a, b) => Math.abs(THINKING_LEVELS.indexOf(a) - at) - Math.abs(THINKING_LEVELS.indexOf(b) - at) || THINKING_LEVELS.indexOf(a) - THINKING_LEVELS.indexOf(b))[0];
}

function checkThinking(level: string): ThinkingLevel {
  if (!THINKING_LEVELS.includes(level as ThinkingLevel)) throw new Error("thinking is off, low, medium or high");
  return level as ThinkingLevel;
}

/** A speech model's voices, set by hand: each an ID and a language tag, at most 200. */
function checkVoices(voices: unknown): Voice[] {
  if (!Array.isArray(voices) || voices.length > 200) throw new Error("voices is a list of up to 200 { id, language }");
  return voices.map((v) => {
    const { id, language } = (v ?? {}) as { id?: unknown; language?: unknown };
    if (typeof id !== "string" || !id || id.length > 100) throw new Error("a voice's id is up to 100 characters");
    if (typeof language !== "string" || !LANGUAGE.test(language)) throw new Error("a voice's language is a tag such as en or zh");
    return { id, language: language.toLowerCase() };
  });
}

/** A host's voices, as discovery reports them; anything malformed is left out. */
function hostVoices(voices: unknown): Voice[] {
  return (Array.isArray(voices) ? voices : []).flatMap((v) => { try { return checkVoices([v]); } catch { return []; } }).slice(0, 200);
}

/**
 * A base URL as it is stored. One without a scheme gets http:// for a local
 * endpoint and https:// for a cloud one; one with no path gets /v1, the
 * OpenAI-compatible root, so "10.0.0.5:1234" saves as http://10.0.0.5:1234/v1.
 * A path that is given is kept as written. A user name or password is refused.
 */
function checkUrl(baseUrl: string, kind: "cloud" | "local"): string {
  let raw = baseUrl.trim();
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(raw)) raw = `${kind === "cloud" ? "https" : "http"}://${raw}`;
  let url: URL;
  try { url = new URL(raw); } catch { throw new Error("the base URL isn't a valid URL"); }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("the base URL must be http or https");
  // A request can't carry them (fetch refuses such a URL), and a key belongs in API key, which is never shown back.
  if (url.username || url.password) throw new Error("the base URL can't carry a user name or password: put the key in API key");
  raw = raw.replace(/^([a-z][a-z0-9+.-]*:\/\/[^/?#]*)\/*(?=[?#]|$)/i, "$1/v1");
  return raw.replace(/\/+$/, "");
}

const clean = (o: Record<string, unknown>) => Object.fromEntries(Object.entries(o).filter(([, v]) => v !== undefined));

/** A download request checked as the host would (host/API.md "Downloads"), so a bad one is refused here with the reason. */
function downloadBody(b: unknown): { source: Hub; repo: string; revision?: string; files: string[] } | { source: "url"; url: string; sha256?: string } {
  if (!b || typeof b !== "object" || Array.isArray(b)) throw new Error("send { source, repo, files } or { source: \"url\", url }");
  const d = b as Record<string, unknown>;
  if (d.source === "url") {
    const url = typeof d.url === "string" ? d.url : "";
    let u: URL;
    try { u = new URL(url); } catch { throw new Error("that isn't a link"); }
    if (u.protocol !== "https:") throw new Error("a link must be https");
    if (url.length > 1024) throw new Error("a link is at most 1024 characters");
    if (u.username || u.password) throw new Error("a link can't carry a user name or password");
    if (d.sha256 !== undefined && (typeof d.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(d.sha256))) throw new Error("sha256 is 64 hex characters");
    return { source: "url", url, ...(d.sha256 ? { sha256: d.sha256 as string } : {}) };
  }
  if (d.source !== "huggingface" && d.source !== "modelscope" && d.source !== "civitai") throw new Error("source is huggingface, modelscope, civitai or url");
  if (typeof d.repo !== "string" || !d.repo.trim()) throw new Error("say which repository");
  if (!Array.isArray(d.files) || !d.files.length || !d.files.every((f) => typeof f === "string" && f)) throw new Error("say which files");
  if (d.revision !== undefined && (typeof d.revision !== "string" || !d.revision)) throw new Error("revision is a branch, tag or commit");
  return { source: d.source, repo: d.repo.trim(), files: d.files as string[], ...(d.revision ? { revision: d.revision as string } : {}) };
}

/** Whether a file in the download record belongs to a copy: its file, a file in its folder, or another shard of a split GGUF. */
function copyFile(modelId: string, path: string): boolean {
  if (path === modelId || path.startsWith(`${modelId}/`)) return true;
  const split = /^(.*)-00001-of-(\d{5})\.gguf$/.exec(modelId);
  return !!split && new RegExp(`^${split[1]!.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}-\\d{5}-of-${split[2]}\\.gguf$`).test(path);
}

type CallRow = {
  at: string; pool: Pool; thread: string; task: Task; offering: string; label: string; endpoint: string; kind: "cloud" | "local"; fallback: string | null; note: string | null;
  read_tokens: number | null; prompt_tokens: number | null; output_tokens: number | null; window: number | null; ttft_ms: number | null; gen_ms: number | null; processed: number | null;
  audio_seconds?: number | null;
  sampling_ms?: number | null; steps?: number | null; images?: number | null; pixels?: number | null; clip?: number | null;
};

const toCall = (r: CallRow): CallRecord => ({
  at: r.at, pool: r.pool, threadId: r.thread, task: r.task, offeringId: r.offering, label: r.label, endpointName: r.endpoint, kind: r.kind,
  ...(r.fallback ? { fallback: r.fallback } : {}), ...(r.note ? { note: r.note } : {}),
  ...(typeof r.audio_seconds === "number" ? { audioSeconds: r.audio_seconds } : {}),
  ...(typeof r.images === "number" ? { images: r.images } : {}),
  ...(r.clip ? { clip: true as const } : {}),
  ...(typeof r.sampling_ms === "number" && typeof r.steps === "number" ? { sampling: { ms: r.sampling_ms, steps: r.steps, images: r.images ?? 1, ...(typeof r.pixels === "number" ? { pixels: r.pixels } : {}) } } : {}),
  ...(r.gen_ms !== null ? { pace: speeds({ ...(r.read_tokens != null ? { readTokens: r.read_tokens } : {}), promptTokens: r.prompt_tokens ?? 0, outputTokens: r.output_tokens ?? 0, window: r.window ?? 0, ttftMs: r.ttft_ms ?? 0, genMs: r.gen_ms, processed: r.processed ?? 0 }) } : {}),
});

/** A host status whose updater is at work (host/API.md, "POST /host/v1/update"). */
function updating(status: unknown): boolean {
  return ["requested", "fetching", "draining", "building", "rolling-back"].includes((status as { update?: { state?: string } }).update?.state ?? "");
}
