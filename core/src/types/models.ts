// Models: tasks, presets, model references and the settings a model answers with.

import type { Pool } from "./threads.ts";

/** What a model preset may hold: private is local models only; general mixes freely. */
export type PresetScope = "private" | "general";
/** The Models page's two columns. */
export type Column = "private" | "general";

export const TASKS = [
  "chat", "subagent.cheap", "subagent.strong", "compaction",
  "title", "watching", "embedding", "rerank", "sleep.tidy", "sleep.dream", "sleep.wake",
  "vision", "image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak",
] as const;
export type Task = (typeof TASKS)[number];
/** The tasks a thread can choose models for. Compaction isn't one: Pi compacts with the thread's chat model. */
export const THREAD_TASKS = ["chat", "subagent.cheap", "subagent.strong", "title", "watching", "image.fast", "image.create", "image.edit", "image.translate", "image.upscale", "video", "speech.transcribe", "speech.speak"] as const satisfies readonly Task[];
export type ThreadTask = (typeof THREAD_TASKS)[number];
/** Each task as people read it, as the Models page names it: for messages that reach the interface. */
export const TASK_NAMES: Record<Task, string> = {
  chat: "Conversation", "subagent.cheap": "Cheap subagents", "subagent.strong": "Strong subagents", compaction: "Compaction",
  title: "Titles", watching: "Watching threads", embedding: "Embeddings", rerank: "Reranking", "sleep.tidy": "Sleep: tidy", "sleep.dream": "Sleep: dream", "sleep.wake": "Sleep: wake",
  vision: "Look at images", "image.fast": "Fast images", "image.create": "Quality images", "image.edit": "Image edits", "image.translate": "Image translation", "image.upscale": "Image upscaling", video: "Videos", "speech.transcribe": "Dictation", "speech.speak": "Read aloud",
};

/**
 * One model on one endpoint, by its permanent offering ID (the same model on
 * two endpoints is two offerings).
 */
export type ModelRef = { offeringId: string };

/** How hard a model thinks, where it can. */
export type ThinkingLevel = "off" | "low" | "medium" | "high";
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "low", "medium", "high"];
/** The level threads think at unless the person chooses another. */
export const DEFAULT_THINKING: ThinkingLevel = "medium";

/** A preset's (or a column's) entry for a task: an ordered list, or another task's list (Same as). */
export type Entry = ModelRef[] | { same: Task };
export type Profiles = Partial<Record<Task, Entry>>;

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

/** A site models are downloaded from. */
export type Hub = "huggingface" | "modelscope" | "civitai";

/** One of a speech model's voices. `language` is a primary language tag, such as "en" or "zh". */
export interface Voice { id: string; language: string }

/** Settings an offering answers with. Unset values aren't sent, so the server's default applies. */
export interface AnswerSettings {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  repeatPenalty?: number;
  presencePenalty?: number;
  frequencyPenalty?: number;
  /** The longest reply, in tokens. */
  maxTokens?: number;
  seed?: number;
  stop?: string[];
  /** A speech model's voice for each language, by language tag, from its `speak.voices`: { en: "af_heart", zh: "zf_xiaobei" }. A person's own voice for one language leaves the shared one for another. */
  voices?: Record<string, string>;
  /** A speech model's speed, 0.25 to 4. */
  speed?: number;
}

/** Sampling a model reports as its own, under the settings' names. */
export interface ModelDefaults { temperature?: number; topP?: number; topK?: number; minP?: number; repeatPenalty?: number; frequencyPenalty?: number; presencePenalty?: number }

export interface CallContext {
  userId: string;
  pool: Pool;
  /** The thread's local-only switch. Always true for private. */
  localOnly: boolean;
  /** The thread these settings are of, whose local-only switch is read again before each call to a cloud model. Absent for work that is no thread's (sleep, the embedder). */
  threadId?: string;
  /** Which preset a general thread uses. Absent means its column. Ignored in private and local-only threads unless the preset is private. */
  preset?: string;
  /** The thread's own ordered lists, which beat the preset. */
  overrides?: Partial<Record<Task, ModelRef[]>>;
  /** The thread's thinking setting. */
  thinking?: ThinkingLevel;
  /** Nobody chose the thinking level (neither the thread nor the user's default): it is DEFAULT_THINKING. */
  thinkingUnset?: boolean;
  /** Fallback: a later model in a task's list may answer when the first can't. Absent is on. */
  fallback?: boolean;
  /** The most context the thread plans for, below its model's window. Absent is the whole window. */
  contextLimit?: number;
  /** LoRA strengths the thread chose for its conversation model (that offering only), sent as a request's `loras`. */
  loras?: ThreadLoras;
  /** This thread's refusal ablation override. Absent follows the user's setting. */
  ablate?: boolean;
}

/** A thread's or project's own LoRA strengths, for one model-host offering: an adapter left out keeps the model's strength. */
export interface ThreadLoras {
  offering: string;
  list: { file: string; strength: number }[];
}

/** Checks a ThreadLoras from outside: up to 8 adapters, each once, strengths 0 to 2. */
export function checkLoras(v: unknown): ThreadLoras {
  const o = v as ThreadLoras;
  const ok = !!o && typeof o === "object" && typeof o.offering === "string" && Array.isArray(o.list) && o.list.length <= 8
    && o.list.every((l) => !!l && typeof l.file === "string" && typeof l.strength === "number" && l.strength >= 0 && l.strength <= 2)
    && new Set(o.list.map((l) => l.file)).size === o.list.length;
  if (!ok) throw new Error("loras lists up to 8 adapters, each once, with a strength from 0 to 2");
  return { offering: o.offering, list: o.list.map((l) => ({ file: l.file, strength: l.strength })) };
}
