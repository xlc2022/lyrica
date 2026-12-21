// Threads: pools, interfaces, people's pronouns and groups, subagent roles, and
// the parts of a message the interface draws.

export type Pool = "general" | "private";
export type Interface = "web" | "cli" | "matrix" | "forum" | "sleep";

export interface Pronouns {
  subj: string;
  obj: string;
  poss: string;
  possPro: string;
  refl: string;
}

/** One of the user's own groups of threads, shown in the sidebar. */
export interface ThreadGroup { id: string; name: string }

/** One step of a thread's checklist (`threads steps`), which the person follows on its card: done, under way, or not started. */
export interface ThreadStep { text: string; state: "done" | "doing" | "todo" }

export type Tier = "cheap" | "strong";
export type Thinking = "off" | "minimal" | "low" | "medium" | "high" | "xhigh";

/** What a subagent is: its prompt, default tier, tools, whether it may write, and how hard it thinks. */
export interface Role {
  name: string;
  description: string;
  prompt: string;
  tier: Tier;
  /** Tool names it may use. `ask_parent` and, where depth allows, `delegate` are always added. */
  tools: string[];
  readOnly: boolean;
  thinking: Thinking;
}

/** Which run and subagent thread an event is about, and where its parent lives. */
export interface RunRef { userId: string; pool: Pool; parentThreadId: string; runId: string; threadId: string }

/** `picked`: the agent's pick among attempts made earlier, shown again last; its model is the earlier part's, so empty here. */
export interface ImagePart { type: "image"; paths: string[]; model: string; tier?: "fast" | "quality"; picked?: true }
/** A clip the agent made, played from `path`; its poster is the clip's thumbnail (`…/files/thumb`). `duration` is seconds. */
export interface VideoPart { type: "video"; path: string; model: string; width: number; height: number; duration: number; audio: boolean }

/** What an artifact is: a page, a drawing, a document, or a React component built into a page. */
export type ArtifactKind = "html" | "svg" | "markdown" | "react";

/** A chat request waiting for a model host's GPU: what holds it (`busyWith`, in plain words, "a chat model"), or its model loading. */
export interface GpuWait { busyWith?: string; loading?: true }

/**
 * The model request a turn is waiting on, as counts and times only (never
 * text): what the chat shows in place of its dots until the reply's words start.
 * `ms` is how long ago the request went out, when this was sent, so a view
 * keeps the clock going with no clock of the daemon's.
 */
export interface LiveCall {
  ms: number;
  /** The whole prompt in tokens: the server's count once it says, else the context's estimate. */
  prompt?: number;
  /** The prompt's tokens its server took from its cache, when it says (llama.cpp, or a vLLM model's usage). */
  cached?: number;
  /** Of the prompt's new tokens (not cached), how many are read so far, while its server says (llama.cpp). */
  read?: number;
  /** Prompt tokens read per second, while its server says. */
  readRate?: number;
  /** Tokens written so far, once the first arrived. */
  output?: number;
  /** Tokens written per second, when its server counts them. */
  outputRate?: number;
  /** The output is Lyrica's count from the characters written, not the server's. */
  counted?: true;
  /** What is being written: thinking or a tool call (text shows itself). */
  writing?: "thinking" | "tool";
}
