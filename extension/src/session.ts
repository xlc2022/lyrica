import { createHash } from "node:crypto";
import {
  createAgentSession, DefaultResourceLoader, SessionManager, SettingsManager,
  type AgentSession, type ExtensionFactory, type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { Models, Resolution, Task } from "@lyrica/core";
import { keepRecentFor, reserveFor } from "./context.ts";
import type { ThreadContext } from "./index.ts";
import { modelRuntimeFor, piModelFor, prepareTurn, type GpuWait } from "./models.ts";
import { createRepairExtension } from "./repair.ts";
import { createLiveCallExtension, LiveCallMeter, type LiveCall } from "./live-call.ts";
import { createTurnToolsExtension } from "./turn-tools.ts";
import { createOutsideExtension } from "./outside.ts";
import { recordEntries } from "./record.ts";
import { Tones } from "./tone.ts";
import { claudePlanEvents } from "./claude-plan/index.ts";

type Settings = Parameters<typeof SettingsManager.inMemory>[0];

export interface ThreadSessionOptions {
  thread: ThreadContext;
  models: Models;
  /** Working directory for Pi. Nothing is discovered from it. */
  cwd: string;
  /** The agent itself (createLyricaExtension) or a subagent's worker, plus tools such as the workspace's. */
  extensions: ExtensionFactory[];
  settings?: Settings;
  task?: () => Task;
  /** A chat request waiting for a model host's GPU (up to 15 minutes), and null once none waits. */
  onGpuWait?: (w: GpuWait | null) => void;
  /** The model request a turn waits on, as counts and times, and null once it ends (live-call.ts). */
  onLiveCall?: (c: LiveCall | null) => void;
  /** Before each model request of the session: a hosted attempt can be discarded until its first, and a subagent checks its parent at each. */
  beforeDispatch?: () => void;
  holdEntries?: () => boolean;
  /**
   * For the agent's own threads: tone tags are lifted out of every reply, and the notes kept while this is true (the
   * Read aloud model takes a tone; docs/memory.md, "Tone notes are not memory"). Without it replies stream as written.
   */
  tones?: () => boolean;
}

export type PrepareOptions = { thinking?: boolean; retry?: boolean; forCompaction?: boolean; deferRecord?: (record: () => void) => void };

/**
 * A Pi session for one thread, in process: the thread's stored entries, the
 * given extensions, Pi's built-in tools off, and a model runtime from the
 * router, so the session can only reach the models its CallContext allows.
 * User entries are recorded before the model runs; other entries as turns end.
 */
export interface ThreadSession {
  session: AgentSession;
  runtime: ModelRuntime;
  /** The chat model it opened with. */
  chat: { offeringId: string };
  /** The agent's reply tone notes, in memory until each reply is stored apart (only Read aloud reads them). */
  tones: Tones;
  /** Before each turn: the chat model again, with fallbacks and the thinking level, recorded as a call. */
  prepare(opts?: PrepareOptions): Promise<Resolution>;
  dispose(): void;
}

/**
 * What the Claude plan's sessions need to hear of the Pi session (claude-plan/): a new run, history
 * rewritten by a compaction or a move in the tree (the next call rebuilds Claude Code's session), and
 * the session closing. Every session gets it; it does nothing for a session that never used the plan.
 */
const claudePlanSessionEvents: ExtensionFactory = (pi) => {
  pi.on("agent_start", (_e, ctx) => claudePlanEvents.agentStart(ctx.sessionManager.getSessionId()));
  pi.on("session_compact", (e, ctx) => claudePlanEvents.historyRewritten(ctx.sessionManager.getSessionId(), `session_compact:${e.reason}`));
  pi.on("session_tree", (_e, ctx) => claudePlanEvents.historyRewritten(ctx.sessionManager.getSessionId(), "session_tree"));
  pi.on("session_shutdown", (_e, ctx) => claudePlanEvents.shutdown(ctx.sessionManager.getSessionId()));
};

/** A thread's Pi session ID: the same whenever its session is opened, and naming nothing of the thread. */
export function threadSessionId(userId: string, pool: string, threadId: string): string {
  return `t${createHash("sha256").update(`${userId}\0${pool}\0${threadId}`).digest("hex").slice(0, 32)}`;
}

export async function openThreadSession(o: ThreadSessionOptions): Promise<ThreadSession> {
  const { thread } = o;
  const runtime = await modelRuntimeFor(o.models, thread.call, { ...(o.onGpuWait ? { onGpuWait: o.onGpuWait } : {}), ...(o.onLiveCall ? { live: true } : {}),
    ...(o.beforeDispatch ? { beforeDispatch: o.beforeDispatch } : {}), threadSettings: () => o.models.callContext(thread.user.id, thread.pool, thread.threadId) });
  // Any model will do to open with, even one whose machine is down: each turn picks again (prepare).
  const task = o.task?.() ?? "chat";
  const { ref: chat, model } = piModelFor(runtime, o.models, task, thread.call, o.models.resolve(task, thread.call, {}, { evenIfDown: true }));
  // Pi's compaction reserve and kept tail follow the window of the model as it is when compaction runs
  // (prepareRequest keeps it current), and the agent's two lines follow that edge (linesFor).
  // Cache warming off: since Pi 1.6 it replays the last request between turns, a model call with no call record.
  const settingsManager = SettingsManager.inMemory({ cacheWarming: "off", ...o.settings });
  const set = o.settings?.compaction;
  const sm = settingsManager as unknown as { getCompactionTokenSetting(field: "reserveTokens" | "keepRecentTokens", model?: { provider: string; id: string; contextWindow?: number }): number };
  const setting = sm.getCompactionTokenSetting.bind(settingsManager);
  sm.getCompactionTokenSetting = (field, model) => {
    // A caller's own compaction settings win.
    const theirs = set?.[field] !== undefined || (model && set?.modelOverrides?.[`${model.provider}/${model.id}`]?.[field] !== undefined);
    if (theirs || !model?.contextWindow) return setting(field, model);
    return (field === "reserveTokens" ? reserveFor : keepRecentFor)(model.contextWindow);
  };
  // Pi's <model> section names the model's provider; override it after top.ts with the endpoint's name rather than its UUID
  // (Pi overwrites options.model after before_agent_start, whereas sections.model overrides renderModel).
  const modelPromptName: ExtensionFactory = (pi) => {
    pi.on("before_agent_start", (event, ctx) => {
      const m = ctx.model;
      const ep = m && o.models.endpoint(thread.user.id, m.provider);
      if (!ep) return;
      const details = m.name === m.id ? `provider: ${ep.name}` : `id: ${m.id}, provider: ${ep.name}`;
      (event.systemPromptOptions.sections ??= {}).model = `You are powered by the model ${m.name} (${details}).`;
    });
  };
  const loader = new DefaultResourceLoader({
    cwd: o.cwd, agentDir: o.cwd, settingsManager,
    noContextFiles: true, noSkills: true, noExtensions: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [createTurnToolsExtension(), createRepairExtension(), ...o.extensions, ...(o.onLiveCall ? [createLiveCallExtension(new LiveCallMeter(o.onLiveCall))] : []), createOutsideExtension(), modelPromptName, claudePlanSessionEvents],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    cwd: o.cwd, agentDir: o.cwd, resourceLoader: loader, settingsManager, modelRuntime: runtime, model,
    // The thread's own session ID, the same each time it is opened, so the Claude plan resumes Claude Code's session of it (claude-plan/).
    sessionManager: SessionManager.inMemory(o.cwd, { id: threadSessionId(thread.user.id, thread.pool, thread.threadId) }, thread.view.own.loadEntries(thread.threadId) as never),
    noTools: "builtin",
  });
  await session.bindExtensions({});
  // Every request of the session, whatever its provider, streams through here.
  const tones = new Tones(o.tones ?? (() => false));
  if (o.tones) session.agent.streamFunction = tones.wrap(session.agent.streamFunction);
  const stop = recordEntries(session, thread.view.own, thread.threadId, o.holdEntries);
  // A reply that came back means its endpoint answered, so it isn't stale.
  const answered = session.subscribe((e) => {
    if (!o.holdEntries?.() && e.type === "message_end" && e.message.role === "assistant" && e.message.stopReason !== "error" && session.model) o.models.reportUp(thread.user.id, session.model.provider);
  });
  const prepare = (opts: PrepareOptions = {}) => prepareTurn({ session, runtime, models: o.models, call: o.models.callContext(thread.user.id, thread.pool, thread.threadId), pool: thread.pool, threadId: thread.threadId, task: o.task?.() ?? "chat", ...opts });
  return { session, runtime, chat, tones, prepare, dispose: () => { stop(); answered(); session.dispose(); } };
}
