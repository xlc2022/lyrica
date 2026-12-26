import { randomBytes } from "node:crypto";
import { EventEmitter } from "node:events";
import { posix } from "node:path";
import type { AgentSession, ExtensionFactory, SessionEntry } from "@earendil-works/pi-coding-agent";
import {
  DelegationStore, MACHINE_USE, isRestricted, LIVE_STATUSES, claudePlanModel, isClaudeModel, latestPersonWords, matchModel, namedOutright, renderThreadMentions, originalLabel, sameModelName, singledOut, unmatched,
  type CallContext, type CouncilSpec, type Grant, type LoopSpec, type Memory, type ModelRef, type Models, type Pool, type PoolStore, type Role,
  type ExecutionTarget, type Step, type SubagentRecord, type SubagentStatus, type Tier, type Usage, type User, type Users, type Workflow, type WorkflowSpec, type Workspace,
  type RunRef,
} from "@lyrica/core";
import type { ThreadContext } from "../index.ts";
import { appendUserMessage, syncEntries, toStoredEntry } from "../record.ts";
import { localOnlyWords } from "../memory.ts";
import { PaceTracker } from "../context.ts";
import { openThreadSession } from "../session.ts";
import { createTopExtension } from "../top.ts";
import { HOST_ANSWER_MS, piModelFor } from "../models.ts";
import { createMcpServersExtension } from "../mcp.ts";
import { createWebExtension, type WebTools } from "../web.ts";
import { checkoutsOf, repoRules } from "../code-repositories.ts";
import { createImageExtension } from "../images.ts";
import { createLookExtension } from "../look.ts";
import { createPageReader } from "../reader.ts";
import { createSyntaxExtension } from "../syntax.ts";
import { createWorkspaceExtension, type Approval, type ApprovalRequest } from "../workspace.ts";
import { rolesFor } from "./roles.ts";
import { createDelegateExtension, createSubagentExtension } from "./tool.ts";
import { makeWorktrees, removeWorktrees, worktreeGrants, worktreeNote, type Worktree } from "./worktree.ts";
export type { RunRef } from "@lyrica/core";

// Runs: one delegate call each, with one or more subagents. A subagent is a
// Pi session in this process, on a thread of its own under the parent's.

export interface Limits {
  /** How deep subagents may nest: 1 means subagents can't delegate. At most 3. */
  depth: number;
  /** Subagents working at once per parent thread. More wait their turn. */
  concurrency: number;
  /** Subagents one request (one message to the parent) may start. */
  runsPerRequest: number;
  /** Longest a subagent may work on one stretch, in milliseconds, however busy. Time waiting for its turn or an answer doesn't count. */
  timeoutMs: number;
  /** Longest a subagent may go without any sign of work (a token, a tool call, a reply), in milliseconds; a pending approval doesn't count. */
  idleMs: number;
  /** The same until a local model's first token: it may load first, then read a long prompt. */
  readMs: number;
  /** Notes (`ask_parent` with `wait: false`) a subagent may send per stretch of work. */
  notes: number;
  /** Longest a foreground run holds its parent's turn, in milliseconds; after that it carries on in the background. */
  foregroundMs: number;
}
// A local model working through a large task can take an hour; one that has stopped answering shows within minutes.
export const DEFAULT_LIMITS: Limits = { depth: 1, concurrency: 2, runsPerRequest: 8, timeoutMs: 90 * 60_000, idleMs: 5 * 60_000, readMs: HOST_ANSWER_MS, notes: 3, foregroundMs: 5 * 60_000 };

export type DelegateWorkspace = Pick<Workspace, "inheritSettings" | "forThread" | "settings"> & Partial<Pick<Workspace, "imageFiles" | "files">>;

export interface DelegationOptions {
  users: Users;
  memory: Memory;
  models: Models;
  /** Where subagents' file and command tools run. Without it, subagents have memory tools only. */
  workspace?: DelegateWorkspace;
  /** Pi's working directory for subagent sessions. Nothing is discovered from it. */
  cwd: string;
  limits?: Partial<Limits>;
  /**
   * Asks whoever watches the subagent's thread and its parent's whether a
   * tool call may run, where the parent's permission mode asks. lyricad
   * supplies it. Without it, every such call is refused. The signal aborts
   * when the subagent is stopped: the answer is then a refusal.
   */
  approve?: (request: SubagentApproval, signal: AbortSignal) => Promise<Approval>;
  /** The agent's name for this deployment, for the subagents' preamble and the ask_parent label. Lyrica without it. */
  name?: () => string;
  /** The server's SearXNG address, for a subagent's web_search. */
  searxng?: () => string | null;
  /** The server's kiwix-serve address, the offline copy of Wikipedia, for a subagent's web tools. */
  kiwix?: () => string | null;
  /** Whether a subagent's browse tells the agent it may try a bot check and its follow-up steps (Administration → Web search). */
  botChecks?: () => boolean;
  /** Counts the pages its web tools got and the refused ones (WebTally). */
  tally?: WebTools["tally"];
}

/** A subagent's tool call waiting for approval: which subagent, and what exactly. */
export type SubagentApproval = RunRef & ApprovalRequest & { role: string };

/** The parent thread a run belongs to. */
export type Parent = Pick<ThreadContext, "user" | "pool" | "interface" | "threadId">;

/** A message to a subagent: from Lyrica, or from a user typing in its thread. */
export interface Said { text: string; from?: User }

/** A user's message in a subagent's thread: a custom message, so only lyricad can make one. */
export const USER_MESSAGE = "lyrica-user-message";
const userMessage = (said: Said) => ({
  customType: USER_MESSAGE, display: true, details: { userId: said.from!.id },
  content: `${said.from!.profile.displayName} writes to you directly, in your thread (Lyrica is told):\n\n${said.text}`,
});

/** Narrowing that applies to every subagent of a run. Nothing here can widen the parent's settings. */
export interface Narrowing { folders?: string[]; readOnly?: boolean; internet?: false; cwd?: string }

export type Request = Narrowing & (
  | Step
  | { tasks: Step[] }
  | { chain: Step[] }
  | { loop: LoopSpec }
  | { council: CouncilSpec }
  | { workflow: string; input?: string }
);

// --- Events ---

export type DelegationEvent =
  | (RunRef & { type: "started"; role: string; model: string; title: string })
  | (RunRef & { type: "output"; delta: string })
  | (RunRef & { type: "tool_call"; toolName: string; args: unknown })
  | (RunRef & { type: "question"; question: string })
  | (RunRef & { type: "note"; note: string })
  | (RunRef & { type: "finished"; status: "finished" | "failed" })
  | (RunRef & { type: "stopped"; reason: StopReason })
  | (RunRef & { type: "interrupted" })
  | (RunRef & { type: "usage" } & Usage);
type EventMap = { [K in DelegationEvent["type"]]: [Extract<DelegationEvent, { type: K }>] } & { event: [DelegationEvent] };

/** Every delegation event, by type and all together on "event", for lyricad to forward over SSE. */
export class DelegationEvents extends EventEmitter<EventMap> {
  send(e: DelegationEvent): void {
    const emit = this.emit.bind(this) as (type: string, e: DelegationEvent) => boolean;
    emit(e.type, e);
    emit("event", e);
  }
}

// --- Plumbing ---

export class Stopped extends Error {}
const stopped = (signal: AbortSignal) => (signal.reason instanceof Stopped ? signal.reason : new Stopped("stopped"));

/** A counting lock: at most `max` holders, the rest wait in order. */
class Slots {
  private used = 0;
  private readonly waiting: (() => void)[] = [];
  constructor(private readonly max: number) {}
  get full(): boolean { return this.used >= this.max; }
  async acquire(signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) throw stopped(signal);
    if (this.used < this.max) this.used++;
    // A release hands its place to the first waiter; one that stops waiting leaves the line, so it is never handed one.
    else await new Promise<void>((resolve, reject) => {
      const take = () => { signal.removeEventListener("abort", leave); resolve(); };
      const leave = () => { this.waiting.splice(this.waiting.indexOf(take), 1); reject(stopped(signal)); };
      this.waiting.push(take);
      signal.addEventListener("abort", leave, { once: true });
    });
    let held = true;
    return () => {
      if (!held) return;
      held = false;
      const next = this.waiting.shift();
      if (next) next(); else this.used--;
    };
  }
}

/** A message for the parent thread. Returns false if it couldn't be delivered live. */
export type Deliver = (message: { content: string; details: unknown }) => boolean;

const threadKey = (userId: string, pool: Pool, threadId: string) => `${userId}/${pool}/${threadId}`;
const lastText = (s: AgentSession) => s.getLastAssistantText()?.trim() ?? "";

export const DELEGATE_MESSAGE = "lyrica-delegate";

/** Why a subagent was stopped: on request, by the timeout, or because its parent thread changed under it. */
export type StopReason = "stopped" | "timeout" | "parent_changed";

/** What a subagent works through: a Pi session in this process. */
export interface SubagentBody {
  /** One message, as a turn; settles when the turn ends. */
  send(said: Said): Promise<void>;
  /** Joins the turn in progress; false when there is none, so the message waits for the next turn. */
  steer(said: Said): Promise<unknown> | false;
  abort(): void;
  /** What it was given that no turn took, in order; everything else is stored by then. */
  untaken(): Said[];
  /** The last turn's reply, or why it failed. */
  reply(): { text: string; error?: string };
  dispose(): void;
}

/** One subagent: its thread, what it works through, and the tokens it has used. */
export class Subagent {
  status: SubagentStatus = "running";
  question?: string;
  /** Notes sent in this stretch of work. */
  notes = 0;
  /** Its request to a local model has had no token yet: the model may be loading, or reading a long prompt. */
  reading = false;
  /** When it last showed any sign of work, how many of its tool calls wait for approval, and the ones running. */
  active = Date.now();
  approving = 0;
  readonly tools = new Set<string>();
  readonly usage: Usage;
  private readonly body: SubagentBody;
  private stopped?: { reason: StopReason; message: string };
  /** Messages that arrived between its turns; they go next, in order. */
  private readonly queued: Said[] = [];
  private readonly aborter = new AbortController();

  constructor(
    private readonly d: Delegation, readonly run: Run, readonly ctx: ThreadContext, readonly role: Role, public model: string,
    /** Whether its model is on a cloud endpoint. */
    public cloud: boolean, body: (sub: Subagent) => SubagentBody,
    /** Releases the parent's folders, for a writer without worktrees. */
    private readonly releaseFolders: () => void,
    /** Tokens it used before, for a subagent that is continued. */
    usage: Usage = { inputTokens: 0, outputTokens: 0 },
  ) {
    this.usage = { ...usage };
    this.body = body(this);
  }

  get ref(): RunRef {
    return { userId: this.ctx.user.id, pool: this.ctx.pool, parentThreadId: this.run.parent.threadId, runId: this.run.id, threadId: this.ctx.threadId };
  }

  emit(e: DistributiveOmit<DelegationEvent, keyof RunRef>): void { this.d.events.send({ ...this.ref, ...e } as DelegationEvent); }

  /** Aborts when it or its run is stopped: a pending approval is then refused. */
  get signal(): AbortSignal { return AbortSignal.any([this.aborter.signal, this.run.abort.signal]); }

  /**
   * One stretch of work, holding one of the parent's concurrency slots. Returns
   * the reply, or the question with status "question". First checks that the
   * parent still allows this subagent; if not, the whole run stops. A stop
   * while it waits for its slot ends it there, with nothing sent.
   */
  async turn(said: Said): Promise<string> {
    this.guard();
    let release: () => void;
    try { release = await this.d.slot(this.run).acquire(this.signal); }
    catch (err) { this.queued.unshift(said); throw err; }
    this.set("running");
    this.question = undefined;
    this.notes = 0;
    const { timeoutMs, idleMs, readMs } = this.d.limits;
    const timer = setTimeout(() => this.stop("timeout", `timed out after ${Math.round(timeoutMs / 60_000)} min`), timeoutMs);
    this.active = Date.now();
    this.reading = false;
    this.tools.clear();
    const idle = setInterval(() => {
      if (this.approving || this.tools.size) this.active = Date.now();
      const limit = this.reading ? readMs : idleMs;
      if (Date.now() - this.active >= limit) this.stop("timeout", `stopped after ${Math.round(limit / 1000)} s with no sign of work from its model`);
    }, Math.min(idleMs / 4, 30_000));
    try {
      await this.body.send(said);
      // Messages that came between turns go next, each after the same check.
      while (this.queued.length && !this.stopped && this.question === undefined) {
        this.guard();
        await this.body.send(this.queued.shift()!);
      }
    } finally {
      clearTimeout(timer);
      clearInterval(idle);
      release();
    }
    if (this.stopped) throw new Stopped(this.stopped.message);
    if (this.question !== undefined) {
      this.set("question");
      this.emit({ type: "question", question: this.question });
      return this.question;
    }
    const { text, error } = this.body.reply();
    if (error) throw new Error(error);
    return text || "(The subagent finished without a reply.)";
  }

  stop(reason: StopReason, message: string = reason): void {
    if (LIVE_STATUSES.includes(this.status) && !this.stopped) {
      this.stopped = { reason, message };
      this.aborter.abort(new Stopped(message));
      this.body.abort();
    }
  }

  /** A message while it works: joins the turn in progress, or waits for its next turn, also while its answered question waits for a slot. */
  tell(said: Said): void {
    this.guard();
    const answered = this.status === "question" && !this.run.questions.some((q) => q.sub === this);
    if (this.status !== "running" && !answered) throw new Error("that subagent isn't working right now");
    const sent = this.body.steer(said);
    if (!sent) this.queued.push(said);
    else sent.catch(() => this.queued.push(said));
  }

  /**
   * Refuses to go on once stopped, and stops the run if the parent thread is gone, stopped being logged, or went local-only
   * while this runs on a cloud model. Checked before each turn and before each model request in one (`beforeDispatch`).
   */
  guard(): void {
    if (this.stopped) throw new Stopped(this.stopped.message);
    const why = this.d.parentChanged(this);
    if (!why) return;
    this.run.stop("parent_changed", why);
    throw new Stopped(why);
  }

  /** Ends the subagent: records its status and usage, keeps what it was told and didn't read, and closes its session and view. */
  close(status: "finished" | "failed" | "stopped"): void {
    if (!LIVE_STATUSES.includes(this.status)) return;
    // Its user may have locked while a tool call ignored the stop: nothing can be written then, and the folders are freed all the same.
    const failed = (what: string, err: unknown) => console.error(`subagent ${this.run.id}/${this.ctx.threadId}: ${what} failed: ${(err as Error).name}`);
    try { this.set(status === "stopped" || this.stopped ? "stopped" : status); } catch (err) { failed("recording its end", err); }
    try { this.keep(); } catch (err) { failed("keeping its unread messages", err); }
    this.releaseFolders();
    this.body.dispose();
    this.ctx.view.close();
    if (this.status === "stopped") this.emit({ type: "stopped", reason: this.stopped?.reason ?? "stopped" });
    else this.emit({ type: "finished", status: this.status as "finished" | "failed" });
  }

  /** Messages no turn took go into its stored thread, for when it is continued. Not when its parent changed under it: nothing more is kept there. */
  private keep(): void {
    const left = [...this.body.untaken(), ...this.queued.splice(0)];
    const { own } = this.ctx.view;
    if (!left.length || this.stopped?.reason === "parent_changed" || !own.getThread(this.ctx.threadId)) return;
    for (const said of left) {
      if (said.from) appendCustom(own, this.ctx.threadId, userMessage(said));
      else appendUserMessage(own, this.ctx.threadId, said.text);
    }
  }

  /** Adds one answer's tokens, stored at once so the thread's count includes a subagent still working, or one cut off by a restart. */
  count(input: number, output: number): void {
    this.usage.inputTokens += input;
    this.usage.outputTokens += output;
    try { this.d.store.update(this.ctx.user.id, this.ctx.pool, this.ctx.threadId, { usage: this.usage }); } catch { /* closed meanwhile */ }
    this.emit({ type: "usage", ...this.usage });
  }

  private set(status: SubagentStatus): void {
    this.status = status;
    this.d.store.update(this.ctx.user.id, this.ctx.pool, this.ctx.threadId, { status, usage: this.usage });
  }
}

/** A subagent's Pi session in this process: its turns, measured as the agent's own are, and stored as they go. */
function piBody(d: Delegation, sub: Subagent, session: AgentSession, dispose: () => void): SubagentBody {
  const { ctx } = sub;
  // Its turns are measured as the agent's own are, so its endpoint's speed counts them too (the sidebar's status panel).
  const pace = new PaceTracker();
  // Pi takes them in order, each shown by its message's start.
  const given: Said[] = [];
  const drop = (said: Said) => { const i = given.indexOf(said); if (i >= 0) given.splice(i, 1); };
  session.subscribe((e) => {
    if (e.type === "message_start" && (e.message.role === "user" || (e.message.role === "custom" && e.message.customType === USER_MESSAGE))) given.shift();
    sub.active = Date.now();
    if (e.type === "turn_start" || e.type === "compaction_start") sub.reading = !sub.cloud;
    else if (e.type === "message_update" || e.type === "compaction_end" || (e.type === "message_end" && e.message.role === "assistant")) sub.reading = false;
    if (e.type === "agent_start") pace.reset();
    // From turn_start rather than the agent's meter's before_provider_request, which a session subscriber doesn't see:
    // its time to first token then includes Pi's context building, so its prompt speed reads a little low.
    else if (e.type === "turn_start") pace.request();
    else if (e.type === "message_update" && e.message.role === "assistant") pace.token();
    else if (e.type === "message_end" && e.message.role === "assistant") pace.end(e.message.usage);
    else if (e.type === "agent_end") {
      const p = pace.pace(session.model?.contextWindow ?? 0);
      if (p) d.recordPace(sub, p);
    }
    // A build or test run can print nothing for a long while; its own timeout and timeoutMs bound it.
    if (e.type === "tool_execution_start") sub.tools.add(e.toolCallId);
    else if (e.type === "tool_execution_end") sub.tools.delete(e.toolCallId);
    // What it was told is stored at once (Pi saves it just after this event), so a subagent cut off by a restart can be continued with it.
    if (e.type === "message_end" && e.message.role !== "assistant") {
      setImmediate(() => { try { syncEntries(session.sessionManager, ctx.view.own, ctx.threadId); } catch { /* closed meanwhile */ } });
    }
    if (e.type === "message_update" && e.assistantMessageEvent.type === "text_delta") sub.emit({ type: "output", delta: e.assistantMessageEvent.delta });
    else if (e.type === "tool_execution_start") sub.emit({ type: "tool_call", toolName: e.toolName, args: e.args });
    else if (e.type === "message_end" && e.message.role === "assistant") {
      const u = e.message.usage;
      sub.count(u.input + u.cacheRead + u.cacheWrite, u.output);
    }
  });
  // A question ends the turn, also when the same reply called other tools. A message that came while it was asked is the answer.
  const finishTurn = session.agent.finishTurn;
  session.agent.finishTurn = async (turn, signal) => {
    const decision = (await finishTurn?.(turn, signal)) ?? undefined;
    if (sub.question === undefined) return decision;
    if (!session.agent.hasQueuedMessages()) return { action: "end" };
    sub.question = undefined;
    return decision;
  };
  return {
    async send(said) {
      given.push(said);
      if (!said.from) return session.prompt(said.text);
      await session.sendCustomMessage(userMessage(said), { triggerTurn: true });
      await session.waitForIdle();
    },
    steer(said) {
      if (!session.isStreaming) return false;
      given.push(said);
      return (said.from ? session.sendCustomMessage(userMessage(said), { deliverAs: "steer" }) : session.steer(said.text))
        .catch((err: unknown) => { drop(said); throw err; });
    },
    untaken() {
      syncEntries(session.sessionManager, ctx.view.own, ctx.threadId);
      return given.splice(0);
    },
    abort() { void session.abort(); },
    reply() {
      const last = session.messages.findLast((m) => m.role === "assistant") as { stopReason?: string; errorMessage?: string } | undefined;
      const text = lastText(session);
      if (last?.stopReason === "error" || (!text && last?.errorMessage)) return { text, error: `the subagent's model failed: ${last.errorMessage ?? "unknown error"}` };
      return { text };
    },
    dispose,
  };
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type RunStatus = "running" | "question" | "finished" | "failed" | "stopped";

/** One delegate call and the subagents it started. */
export class Run {
  readonly id: string;
  status: RunStatus = "running";
  result = "";
  readonly subagents: Subagent[] = [];
  /** The thread of an ended subagent it continues, until that is open: it may wait for the folders first. */
  continuing?: string;
  readonly abort = new AbortController();
  /** Set when a tool call hands the agent the outcome, so it isn't delivered again. */
  delivered = false;
  /**
   * Whether its questions and outcome are delivered into the parent thread:
   * a background run's, and any run a user has messaged, since no tool call
   * waits for what that brings.
   */
  notify: boolean;
  /** Settles once the run has ended and its subagents are closed. */
  ended: Promise<void> = Promise.resolve();
  private readonly asking: { sub: Subagent; answer: (said: Said) => void; fail: (err: Error) => void }[] = [];
  private waiters: (() => void)[] = [];
  /** Tool calls waiting for its next question or its end (`told`): what they are told isn't delivered too. */
  private telling = 0;
  /** How many of its subagents may work at once, when the person asked for a number; its own slots then replace the thread's. */
  workers?: number;
  slots?: Slots;

  /** `id` is given when a subagent of an earlier run is continued. */
  constructor(readonly parent: Parent, readonly background: boolean, readonly budget: { left: number }, id?: string) {
    this.id = id ?? `d-${randomBytes(4).toString("hex")}`;
    this.notify = background;
  }

  get done(): boolean { return this.status !== "running" && this.status !== "question"; }
  get questions(): { sub: Subagent; question: string }[] { return this.asking.map((a) => ({ sub: a.sub, question: a.sub.question ?? "" })); }

  /** Resolves when the run has a question or has ended. */
  checkpoint(signal?: AbortSignal): Promise<void> {
    if (this.status !== "running") return Promise.resolve();
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Stopped("stopped"));
      const onAbort = () => reject(new Stopped("stopped"));
      signal?.addEventListener("abort", onAbort, { once: true });
      this.waiters.push(() => { signal?.removeEventListener("abort", onAbort); resolve(); });
    });
  }

  get awaited(): boolean { return this.telling > 0; }

  /** `checkpoint` for a tool call, whose result tells the agent what it brings. */
  async told(signal?: AbortSignal): Promise<void> {
    this.telling++;
    try { await this.checkpoint(signal); } finally { this.telling--; }
  }

  set(status: RunStatus, result?: string): void {
    this.status = status;
    if (this.done && this.awaited) this.delivered = true;
    if (result !== undefined) this.result = result;
    if (status !== "running") for (const w of this.waiters.splice(0)) w();
  }

  /**
   * Waits for an answer to a subagent's question, with no clock: only an
   * answer, Stop or a restart ends the wait (a restart ends the subagent,
   * and a message later continues it in its thread). Waiting holds no slot
   * and doesn't hold an update's drain.
   */
  waitForAnswer(sub: Subagent): Promise<Said> {
    return new Promise((answer, fail) => {
      this.asking.push({ sub, answer, fail });
      this.set("question");
    });
  }

  /** Answers a subagent's question, or the oldest one. */
  answer(said: Said | string, sub?: Subagent): void {
    const i = sub ? this.asking.findIndex((a) => a.sub === sub) : 0;
    const [next] = i >= 0 ? this.asking.splice(i, 1) : [];
    if (!next) throw new Error(`run ${this.id} has no question waiting${sub ? " from that subagent" : ""}`);
    if (!this.asking.length) this.set("running");
    next.answer(typeof said === "string" ? { text: said } : said);
  }

  /** Ends one subagent's wait for an answer, as stopped. */
  cancel(sub: Subagent, message: string): void {
    const i = this.asking.findIndex((a) => a.sub === sub);
    if (i < 0) return;
    const [a] = this.asking.splice(i, 1);
    if (!this.asking.length && this.status === "question") this.set("running");
    a!.fail(new Stopped(message));
  }

  stop(reason: StopReason = "stopped", message: string = reason): void {
    if (this.abort.signal.aborted) return;
    this.abort.abort(new Stopped(message));
    for (const a of this.asking.splice(0)) a.fail(new Stopped(message));
    for (const s of this.subagents) s.stop(reason, message);
  }
}

type ModelPick = { tier: Tier } | { model: ModelRef };

/**
 * Delegation for one lyricad: every run in this process, the limits, the
 * events, and delivery of background results into parent threads.
 */
export class Delegation {
  readonly events = new DelegationEvents();
  readonly store: DelegationStore;
  readonly limits: Limits;
  private readonly live = new Map<string, Run>();
  private readonly slots = new Map<string, Slots>();
  /** One writer at a time in a parent thread's folders, across runs. Writers in their own worktrees don't take it. */
  private readonly writers = new Map<string, Slots>();
  private readonly parents = new Map<string, Deliver>();
  private readonly recovered = new Set<string>();

  constructor(private readonly o: DelegationOptions) {
    this.store = new DelegationStore(o.users);
    // The journal's record of each subagent: ids, role, model and outcome, never what it was told or said.
    this.events.on("started", (e) => console.log(`subagent ${e.runId}/${e.threadId} started: ${e.role} on ${e.model}`));
    this.events.on("finished", (e) => console.log(`subagent ${e.runId}/${e.threadId} ${e.status}`));
    this.events.on("stopped", (e) => console.log(`subagent ${e.runId}/${e.threadId} stopped: ${e.reason}`));
    const limits = { ...DEFAULT_LIMITS, ...o.limits };
    this.limits = { ...limits, depth: Math.max(1, Math.min(3, limits.depth)) };
  }

  roles(userId: string): Role[] { return rolesFor(this.store.roles(userId)); }

  role(userId: string, name: string | undefined, fallback: string): Role {
    const role = this.roles(userId).find((r) => r.name === (name ?? fallback));
    if (!role) throw new Error(`no role ${name}; roles are ${this.roles(userId).map((r) => r.name).join(", ")}`);
    return role;
  }

  workflows(userId: string): Workflow[] { return this.store.workflows(userId); }

  /** How many subagent threads sit above this one. */
  depth(thread: ThreadContext): number {
    let n = 0;
    for (let t = thread.view.own.getThread(thread.threadId); t?.subagent && t.parent; t = thread.view.own.getThread(t.parent)) n++;
    return n;
  }

  newBudget(): { left: number } { return { left: this.limits.runsPerRequest }; }

  /** Lets a live parent session take its runs' results. Returns the detach function. */
  attach(thread: ThreadContext, deliver: Deliver): () => void {
    const key = threadKey(thread.user.id, thread.pool, thread.threadId);
    this.parents.set(key, deliver);
    return () => { if (this.parents.get(key) === deliver) this.parents.delete(key); };
  }

  get(thread: ThreadContext, id: string | undefined): Run {
    const run = id && this.live.get(id);
    if (!run || run.parent.user.id !== thread.user.id || run.parent.pool !== thread.pool || run.parent.threadId !== thread.threadId) {
      const past = id ? this.store.runs(thread.user.id, thread.pool, { run: id }).filter((r) => r.parent === thread.threadId) : [];
      throw new Error(past.length ? `run ${id} has ended (${past[0]!.status})` : `no run ${id ?? "(no id given)"} in this thread`);
    }
    return run;
  }

  /**
   * A run of this thread that has ended and isn't live: how it ended, and
   * each subagent's last reply from its thread. Undefined for a live run or
   * none.
   */
  ended(thread: ThreadContext, id: string): string | undefined {
    if (this.live.get(id)?.parent.threadId === thread.threadId) return undefined;
    const rows = this.store.runs(thread.user.id, thread.pool, { run: id }).filter((r) => r.parent === thread.threadId);
    if (!rows.length) return undefined;
    const replies = rows.map((r) => {
      const said = thread.view.own.lastEntry(r.thread, ["assistant"])?.text.trim();
      return `${r.role} (t:${r.thread}), ${r.status}:\n\n${said || "(no reply)"}`;
    });
    return `Subagent run ${id} has ended.\n\n${replies.join("\n\n")}`;
  }

  /** This thread's subagents, newest first, from the records. */
  status(thread: ThreadContext): SubagentRecord[] {
    return this.store.runs(thread.user.id, thread.pool, { parent: thread.threadId });
  }

  usage(thread: Pick<ThreadContext, "user" | "pool" | "threadId">): Usage { return this.store.usage(thread.user.id, thread.pool, thread.threadId); }

  /**
   * Starts a run. It works in the background of this process either way; a
   * foreground tool call waits on `checkpoint`. A background run's result, or
   * question, is delivered into the parent thread.
   */
  start(parent: ThreadContext, req: Request, opts: { background: boolean; budget: { left: number }; workers?: number }): Run {
    this.recover(parent.user.id);
    if (this.depth(parent) >= this.limits.depth) throw new Error(`subagents can't start subagents of their own here (depth limit ${this.limits.depth})`);
    const run = new Run(parent, opts.background, opts.budget);
    run.workers = opts.workers;
    this.track(run, this.execute(run, req));
    return run;
  }

  /** Keeps a run live while `work` goes on; then closes its subagents and, if asked, tells the parent. */
  private track(run: Run, work: Promise<string>): void {
    this.live.set(run.id, run);
    run.ended = work.then(
      (result) => run.set("finished", result),
      (err: Error) => run.set(err instanceof Stopped || run.abort.signal.aborted ? "stopped" : "failed", err.message),
    ).finally(() => {
      for (const s of run.subagents) s.close(run.status === "stopped" ? "stopped" : "failed");
      // A continuation may already have taken its place.
      if (this.live.get(run.id) === run) this.live.delete(run.id);
      // A user locked meanwhile can't be told; the run's records still say how it ended.
      if (run.notify && !run.delivered) try { this.deliver(run.parent, outcome(run), { runId: run.id, status: run.status, threads: run.subagents.map((s) => s.ctx.threadId) }); } catch { /* locked */ }
    });
  }

  /**
   * A message to one subagent of a run this parent thread started. It joins
   * a working subagent's turn, answers its open question, or continues a
   * subagent that has ended in its own thread, as a new stretch of work under
   * the same run, with its model and workspace worked out again from the
   * parent's current settings. `thread` picks the subagent where the run has
   * several. A message from a user is told to the parent thread too.
   * `opened` settles once the message has reached the subagent, or waits for
   * the folders another writer holds, or rejects with the reason it couldn't.
   */
  message(parent: Parent, id: string | undefined, said: Said, opts: { thread?: string; budget: { left: number }; background?: boolean }): Messaged {
    this.recover(parent.user.id);
    if (!said.text.trim()) throw new Error("the message is empty");
    // A run that has ended but not yet closed is as good as over.
    const found = id ? this.live.get(id) : undefined;
    if (found && !sameThread(found.parent, parent)) throw new Error(`no run ${id} in this thread`);
    const live = found && !found.done ? found : undefined;
    const rows = id ? this.store.runs(parent.user.id, parent.pool, { run: id }).filter((r) => r.parent === parent.threadId) : [];
    if (!rows.length) throw new Error(live ? `run ${id} hasn't started a subagent yet` : `no run ${id ?? "(no id given)"} in this thread`);
    const row = this.pickSubagent(rows, live, opts.thread?.replace(/^t:/, ""));
    const done = (run: Run, how: Messaged["how"], opened: Promise<void> = Promise.resolve()): Messaged => {
      const from = said.from;
      if (from) {
        run.notify = true;
        // The parent hears of it once it has reached the subagent.
        opened.then(() => this.deliver(parent, `${from.profile.displayName} wrote to subagent ${row.role} (run ${row.run}, t:${row.thread}):\n${said.text}`,
          { runId: row.run, status: "user_message", threads: [row.thread], userId: from.id })).catch(() => {});
      }
      return { run, threadId: row.thread, role: row.role, how, opened };
    };
    if (live) {
      const sub = live.subagents.find((x) => x.ctx.threadId === row.thread && LIVE_STATUSES.includes(x.status));
      if (sub?.status === "question" && live.questions.some((q) => q.sub === sub)) {
        live.answer(said, sub);
        return done(live, "answered");
      }
      if (sub) {
        sub.tell(said);
        return done(live, "joined");
      }
      throw new Error(`that subagent has ${row.status === "running" ? "not started yet" : "ended"}, but run ${id} is still working; message it once the run ends`);
    }
    const run = new Run(parent, opts.background ?? row.background, opts.budget, row.run);
    let opened!: { resolve: () => void; reject: (err: Error) => void };
    const ready = new Promise<void>((resolve, reject) => { opened = { resolve, reject }; });
    ready.catch(() => {});
    this.track(run, this.resume(run, row, said, opened));
    return done(run, "continued", ready);
  }

  /** The subagent a message is for: the one named, the one waiting, or the only one. */
  private pickSubagent(rows: SubagentRecord[], live: Run | undefined, thread: string | undefined): SubagentRecord {
    const list = () => rows.map((r) => `${r.thread} (${r.role}, ${r.status})`).join(", ");
    if (thread) {
      const row = rows.find((r) => r.thread === thread);
      if (!row) throw new Error(`run ${rows[0]!.run} has no subagent in thread ${thread}; its threads are ${list()}`);
      return row;
    }
    const asking = live?.questions ?? [];
    if (asking.length === 1) return rows.find((r) => r.thread === asking[0]!.sub.ctx.threadId)!;
    if (rows.length === 1) return rows[0]!;
    throw new Error(`run ${rows[0]!.run} has ${rows.length} subagents; say which with thread: ${list()}`);
  }

  /** A subagent that had ended, continued in its own thread. */
  private async resume(run: Run, row: SubagentRecord, said: Said, opened: { resolve: () => void; reject: (err: Error) => void }): Promise<string> {
    let sub: Subagent;
    let waited = false;
    run.continuing = row.thread;
    try {
      const role = this.role(run.parent.user.id, row.role, "worker");
      // A model it already ran on was allowed then. A claude run of an earlier release goes on with a strong model.
      const pick: ModelPick = row.pick && "claude" in row.pick ? { tier: "strong" }
        : row.pick && "model" in row.pick ? { model: this.named(run, row.pick.model, false) } : { tier: row.pick?.tier ?? role.tier };
      sub = await this.open(run, role, pick, row.narrowing ?? {}, row, "", [], false, undefined, false, () => { waited = true; opened.resolve(); });
      opened.resolve();
    } catch (err) {
      // Its caller is told at once, so it isn't delivered again; one that waited for the folders has gone on.
      if (!waited) run.delivered = true;
      opened.reject(err as Error);
      throw err;
    } finally {
      run.continuing = undefined;
    }
    try {
      const reply = await this.ask(sub, said);
      sub.close("finished");
      return reply;
    } catch (err) {
      sub.close(err instanceof Stopped ? "stopped" : "failed");
      throw err;
    }
  }

  /** Stops the subagent working in a thread, if one is: Stop pressed in its own thread. */
  stopThread(userId: string, pool: Pool, threadId: string): boolean {
    for (const run of this.live.values()) {
      if (run.parent.user.id !== userId || run.parent.pool !== pool) continue;
      const sub = run.subagents.find((x) => x.ctx.threadId === threadId && LIVE_STATUSES.includes(x.status));
      if (sub) {
        sub.stop("stopped");
        // A subagent waiting on its question has no turn to abort: its wait ends instead.
        run.cancel(sub, "stopped");
        return true;
      }
    }
    return false;
  }

  /** Stops every run a thread started: Stop pressed in a project chat, whose runs all work in the background. */
  stopRuns(userId: string, pool: Pool, threadId: string): number {
    let n = 0;
    for (const run of this.live.values()) {
      if (run.parent.user.id !== userId || run.parent.pool !== pool || run.parent.threadId !== threadId || run.done) continue;
      run.stop("stopped");
      n++;
    }
    return n;
  }

  /** A note from a subagent that keeps working, delivered like a background result. False once it has sent its few for this stretch. */
  note(sub: Subagent, text: string): boolean {
    if (sub.notes >= this.limits.notes) return false;
    sub.notes++;
    sub.emit({ type: "note", note: text });
    try {
      this.deliver(sub.run.parent, `Subagent run ${sub.run.id} (${sub.role.name}, t:${sub.ctx.threadId}) sends a note and keeps working:\n${text}`,
        { runId: sub.run.id, status: "note", threads: [sub.ctx.threadId] });
    } catch { /* locked */ }
    return true;
  }

  /** Asks about a subagent's tool call, through lyricad. Refused if nobody can be asked, or once it is stopped. */
  private async approve(sub: Subagent, r: ApprovalRequest): Promise<Approval> {
    const signal = sub.signal;
    if (!this.o.approve || signal.aborted) return false;
    const refused = new Promise<false>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true }));
    sub.approving++;
    try {
      const answer = await Promise.race([this.o.approve({ ...sub.ref, role: sub.role.name, ...r }, signal), refused]);
      return signal.aborted ? false : answer;
    } catch {
      return false;
    } finally {
      sub.approving--;
      sub.active = Date.now();
    }
  }

  /**
   * The parent thread of every live run: what an update's drain waits for.
   * A run whose subagents only wait for answers isn't working: a restart
   * ends them, and a message continues them.
   */
  working(): { userId: string; pool: Pool; threadId: string }[] {
    return [...this.live.values()].filter((r) => r.status !== "question" || r.subagents.some((s) => s.status === "running")).map((r) => ({ userId: r.parent.user.id, pool: r.parent.pool, threadId: r.parent.threadId }));
  }

  /**
   * Whether a subagent works in the thread now, waits there for its parent's answer or for the folders to go on, or has
   * ended there while others of its run work: its parent can't continue it before they end.
   */
  atWork(userId: string, pool: Pool, threadId: string): boolean {
    return [...this.live.values()].some((r) => r.parent.user.id === userId && r.parent.pool === pool
      && (r.continuing === threadId || (r.subagents.some((s) => s.ctx.threadId === threadId) && r.subagents.some((s) => LIVE_STATUSES.includes(s.status)))));
  }

  /** Stops every live run, or one user's, and waits until they have ended. For Lock and shutdown. */
  async stopAll(userId?: string): Promise<void> {
    const runs = [...this.live.values()].filter((r) => !userId || r.parent.user.id === userId);
    for (const r of runs) r.stop();
    await Promise.all(runs.map((r) => r.ended));
    // One that ended after the key went left its record at work: the next login marks it.
    if (userId) this.recovered.delete(userId); else this.recovered.clear();
  }

  /** Before a thread is forgotten: stops the runs it started and drops their records. */
  async forget(userId: string, pool: Pool, threadId: string): Promise<void> {
    const runs = [...this.live.values()].filter((r) => r.parent.user.id === userId && r.parent.pool === pool && r.parent.threadId === threadId);
    for (const r of runs) r.stop("parent_changed", "its parent thread was forgotten");
    await Promise.all(runs.map((r) => r.ended));
    this.store.forget(userId, pool, threadId);
  }

  /**
   * Before a rewind forgets subagent threads (and those they started):
   * stops every run with a subagent among them, and drops their records.
   */
  async forgetSubagents(userId: string, pool: Pool, threads: string[]): Promise<void> {
    const doomed = new Set(threads);
    const runs = [...this.live.values()].filter((r) => r.parent.user.id === userId && r.parent.pool === pool
      && (doomed.has(r.parent.threadId) || r.subagents.some((s) => doomed.has(s.ctx.threadId))));
    for (const r of runs) r.stop("parent_changed", "the turns that started it were removed");
    await Promise.all(runs.map((r) => r.ended));
    this.store.forgetThreads(userId, pool, threads);
  }

  /** A subagent's finished turn's counts and times, on its call record. */
  recordPace(sub: Subagent, pace: Parameters<Models["recordPace"]>[2]): void {
    try { this.o.models.recordPace(sub.ctx.user.id, sub.ctx.threadId, pace, "chat", sub.ctx.pool); }
    catch { /* its user's database closed meanwhile */ }
  }

  /** Why a subagent may no longer go on, if its parent thread changed under it. */
  parentChanged(sub: Subagent): string | undefined {
    const { user, pool, threadId } = sub.run.parent;
    const own = sub.ctx.view.own;
    const parent = own.getThread(threadId);
    const mine = own.getThread(sub.ctx.threadId);
    if (!parent || !mine) return "its parent thread was forgotten";
    if (parent.unlogged && !mine.unlogged) return "its parent thread is no longer logged";
    if (sub.cloud && isRestricted(this.o.models.callContext(user.id, pool, threadId))) return "its parent thread is now local-only, and this subagent runs on a cloud model";
    return undefined;
  }

  /** Marks runs that a restart, or a Lock they outlived, left behind as interrupted, and tells their parent threads. Once per user per process and Lock. */
  recover(userId: string): void {
    if (this.recovered.has(userId)) return;
    this.recovered.add(userId);
    const rows = this.store.interrupt(userId, (run) => this.live.has(run));
    const byRun = new Map<string, SubagentRecord[]>();
    for (const r of rows) byRun.set(r.run, [...(byRun.get(r.run) ?? []), r]);
    for (const [runId, list] of byRun) {
      const { pool, parent } = list[0]!;
      for (const r of list) this.events.send({ type: "interrupted", userId, pool, parentThreadId: parent, runId, threadId: r.thread });
      const threads = list.map((r) => `t:${r.thread}`).join(", ");
      this.deliverTo(userId, pool, parent, `Subagent run ${runId} was interrupted when Lyrica restarted or locked, and didn't finish. Its threads are kept: ${threads}. `
        + `To go on, send it a message: delegate({ action: "message", id: "${runId}", message: … }).`, { runId, status: "interrupted", threads: list.map((r) => r.thread) });
    }
  }

  /** The run's own slots when the person asked for more workers, else the parent thread's. */
  slot(run: Run): Slots {
    if (run.workers) return (run.slots ??= new Slots(Math.min(run.workers, this.limits.runsPerRequest)));
    return this.lock(this.slots, run, this.limits.concurrency);
  }

  private lock(locks: Map<string, Slots>, run: Run, max: number): Slots {
    const key = threadKey(run.parent.user.id, run.parent.pool, run.parent.threadId);
    let s = locks.get(key);
    if (!s) locks.set(key, (s = new Slots(max)));
    return s;
  }

  // --- Delivery ---

  deliver(parent: Parent, content: string, details: unknown): void {
    this.deliverTo(parent.user.id, parent.pool, parent.threadId, content, details);
  }

  /**
   * Into the live parent session if there is one, else straight into the
   * parent's stored thread, for its next session. Nothing, if the parent was forgotten.
   */
  private deliverTo(userId: string, pool: Pool, threadId: string, content: string, details: unknown): void {
    // An ID, so the thread shows each delivery once, however it hears of it.
    if (details && typeof details === "object" && !("id" in details)) details = { ...details, id: randomBytes(8).toString("hex") };
    const live = this.parents.get(threadKey(userId, pool, threadId));
    if (live?.({ content, details })) return;
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      if (view.own.getThread(threadId)) appendMessage(view.own, threadId, content, details);
    } finally {
      view.close();
    }
  }

  // --- Running ---

  private async execute(run: Run, req: Request): Promise<string> {
    const narrowing: Narrowing = { folders: req.folders, readOnly: req.readOnly, internet: req.internet, cwd: req.cwd };
    if ("workflow" in req) {
      const w = this.workflows(run.parent.user.id).find((x) => x.name === req.workflow);
      if (!w) throw new Error(`no workflow ${req.workflow}`);
      return this.execute(run, { ...narrowing, ...withInput(w.spec, req.input ?? "") } as Request);
    }
    if ("tasks" in req) return this.parallel(run, req.tasks, narrowing);
    if ("chain" in req) return this.chain(run, req.chain, narrowing);
    if ("loop" in req) return this.loop(run, req.loop, narrowing);
    if ("council" in req) return this.council(run, req.council, narrowing);
    return this.single(run, req, narrowing);
  }

  private async single(run: Run, step: Step, narrowing: Narrowing, worktrees: Worktree[] = []): Promise<string> {
    // Its worktrees go once it's done; its commits stay on its branches.
    const tidy = async () => (worktrees.length ? `\n\n${(await removeWorktrees(this.target(run), worktrees)).note}` : "");
    let reply: string;
    try {
      const sub = await this.spawn(run, step, narrowing, worktrees);
      try {
        const task = step.fork ? `The conversation above is ${this.o.name?.() ?? "Lyrica"}'s, copied for you. You are its subagent now, with this task:\n\n${step.task}` : step.task;
        reply = await this.ask(sub, { text: withWorktrees(task, worktrees) });
        sub.close("finished");
      } catch (err) {
        sub.close(err instanceof Stopped ? "stopped" : "failed");
        throw err;
      }
    } catch (err) {
      (err as Error).message += await tidy();
      throw err;
    }
    return reply + await tidy();
  }

  private target(run: Run) {
    return this.o.workspace!.forThread({ userId: run.parent.user.id, pool: run.parent.pool, threadId: run.parent.threadId }).target();
  }

  /** Sends a message and keeps going through any questions, until the subagent replies. */
  private async ask(sub: Subagent, said: Said): Promise<string> {
    let reply = await sub.turn(said);
    while (sub.status === "question") {
      if (sub.run.notify && !sub.run.awaited) {
        try {
          this.deliver(sub.run.parent, `${asks(sub, reply)}\n\n${answerWith(sub)}`, { runId: sub.run.id, status: "question", threads: [sub.ctx.threadId] });
        } catch { /* locked */ }
      }
      const answer = await sub.run.waitForAnswer(sub);
      reply = await sub.turn(answer);
    }
    return reply;
  }

  private async parallel(run: Run, steps: Step[], narrowing: Narrowing): Promise<string> {
    if (!steps.length) throw new Error("tasks is empty");
    const roles = steps.map((s) => this.role(run.parent.user.id, s.role, this.defaultRole(run, narrowing)));
    const writes = roles.map((r) => !r.readOnly && !narrowing.readOnly);
    const writers = writes.filter(Boolean).length;
    let worktrees: Worktree[][] | undefined;
    let turns = "";
    if (writers > 1 && this.o.workspace) {
      const made = await makeWorktrees(this.target(run), this.grants(run, narrowing), run.id, writers, run.abort.signal);
      if (typeof made === "string") turns = `The writers ran one at a time: ${made}.\n\n`;
      else worktrees = made;
    }
    let w = 0;
    const results = await Promise.allSettled(steps.map((step, i) => this.single(run, step, narrowing, writes[i] && worktrees ? worktrees[w++]! : [])));
    if (run.abort.signal.aborted) throw stopped(run.abort.signal);
    return turns + results.map((r, i) => `## ${i + 1}. ${roles[i]!.name}: ${steps[i]!.task.split("\n")[0]!.slice(0, 80)}\n${r.status === "fulfilled" ? r.value : `Failed: ${(r.reason as Error).message}`}`).join("\n\n");
  }

  private async chain(run: Run, steps: Step[], narrowing: Narrowing): Promise<string> {
    if (!steps.length) throw new Error("chain is empty");
    let previous = "";
    for (const [i, step] of steps.entries()) {
      const task = i === 0 ? step.task.replaceAll("{previous}", "")
        : step.task.includes("{previous}") ? step.task.replaceAll("{previous}", () => previous) : `${step.task}\n\nThe previous step's result:\n${previous}`;
      previous = await this.single(run, { ...step, task }, narrowing);
    }
    return previous;
  }

  private async loop(run: Run, spec: LoopSpec, narrowing: Narrowing): Promise<string> {
    const rounds = Math.max(1, Math.min(5, spec.rounds ?? 3));
    const worker = await this.spawn(run, { task: spec.task, role: spec.worker ?? this.defaultRole(run, narrowing) }, narrowing);
    let reviewer: Subagent | undefined;
    try {
      let work = await this.ask(worker, { text: spec.task });
      // The two take turns, so a reviewer that may write works under the worker's hold on the folders: waiting for its own, it would wait for ever.
      reviewer = await this.spawn(run, { task: `Review: ${spec.task}`, role: spec.reviewer ?? "reviewer" }, narrowing, [], !worker.role.readOnly);
      let review = "";
      let round = 1;
      for (; ; round++) {
        review = await this.ask(reviewer, { text: round === 1 ? reviewTask(spec.task, work) : `The worker revised the result:\n\n${work}\n\nReview it again. ${VERDICT}` });
        if (approved(review) || round === rounds) break;
        work = await this.ask(worker, { text: `A reviewer asked for changes:\n\n${review}\n\nMake them, then reply with the revised result in full.` });
      }
      worker.close("finished");
      reviewer.close("finished");
      const verdict = approved(review) ? `approved in round ${round}` : `not approved after ${rounds} rounds`;
      return `${work}\n\n---\nReview (${verdict}):\n${review}`;
    } catch (err) {
      for (const s of [worker, reviewer]) s?.close(err instanceof Stopped ? "stopped" : "failed");
      throw err;
    }
  }

  private async council(run: Run, spec: CouncilSpec, narrowing: Narrowing): Promise<string> {
    const userId = run.parent.user.id;
    const refs = spec.models?.length ? spec.models.map((m) => this.named(run, m)) : this.councilModels(run);
    const label = (ref: ModelRef) => this.o.models.label(userId, ref.offeringId) ?? ref.offeringId;
    const answers = await Promise.allSettled(refs.map((ref) => this.single(run, { task: spec.question, role: "oracle", model: ref.offeringId }, narrowing)));
    if (run.abort.signal.aborted) throw stopped(run.abort.signal);
    const got = answers.map((a, i) => ({ model: label(refs[i]!), text: a.status === "fulfilled" ? a.value : undefined })).filter((a) => a.text !== undefined);
    if (!got.length) throw new Error(`no member of the council answered: ${(answers.find((a) => a.status === "rejected") as PromiseRejectedResult).reason.message}`);
    const listed = got.map((a, i) => `<answer n="${i + 1}" model="${a.model}">\n${a.text}\n</answer>`).join("\n\n");
    const synthesis = await this.single(run, {
      task: `Several advisers answered the same question independently. Combine their answers into one: where they agree, where they differ and who is more likely right, and your recommendation.\n\nQuestion:\n${spec.question}\n\n${listed}`,
      role: "oracle", tier: "strong",
    }, narrowing);
    return `${synthesis}\n\n---\nCouncil: ${got.map((a) => a.model).join(", ")}`;
  }

  /**
   * A model a saved workflow or the person names: by offering ID, as
   * `endpoint/model`, or in plain words that fit one of the thread's models.
   * Otherwise the error lists the closest, for the agent to ask which was meant.
   * A cloud model the person's machines also serve, under the same model
   * name, runs there instead, unless the person's latest message singles out
   * the cloud copy (`singledOut`).
   */
  private named(run: Run, name: string, fresh = true): ModelRef {
    const { models } = this.o;
    const list = models.textModels(this.parentCall(run));
    // Claude in plain words ("Claude", "Claude Opus") means the user's Claude plan where the thread has it (docs/models.md).
    const plan = fresh && !namedOutright(name, list) ? claudePlanModel(name, list) : undefined;
    if (plan) return { offeringId: plan.id };
    let ref = models.find(run.parent.user.id, name);
    if (!ref) {
      const m = matchModel(name, list);
      if ("closest" in m) {
        // A preset's name is a set of models, not one: say so, rather than "ask the person which model".
        const want = name.trim().toLowerCase().replace(/\s+preset$/, "");
        if (models.presets(run.parent.user.id).some((p) => p.id === name.trim() || p.name.toLowerCase() === want)) {
          throw new Error(`"${name}" is a model preset, not a model: a subagent runs on one model. Name one, or leave model out and give a tier.`);
        }
        throw new Error(unmatched(name, m));
      }
      ref = { offeringId: m.model.id };
    }
    const picked = list.find((x) => x.id === ref.offeringId);
    if (!fresh || !picked || picked.local) return ref;
    // A Claude served by an endpoint (Anthropic's API, OpenRouter) spends the user's money, where the Claude plan doesn't:
    // in words it runs only when the person's own words single it out; naming it outright says the agent checked.
    if (isClaudeModel(picked.originalLabel ?? picked.label) && !picked.claudePlan && !namedOutright(name, list) && !singledOut(this.personSaid(run), picked, list)) {
      throw new Error(`"${name}" would be ${picked.label}, a Claude on a paid endpoint, not the Claude plan (which this thread doesn't have). Check with the person that they meant that one before using it; if they do, name it by its whole label.`);
    }
    const twin = list.find((x) => x.local && sameModelName(x.originalLabel ?? x.label, picked.originalLabel ?? picked.label));
    return twin && !singledOut(this.personSaid(run), picked, list) ? { offeringId: twin.id } : ref;
  }

  /**
   * The latest message from the person, in the thread that owns the run (past any subagents). Empty when the
   * latest user entry carries a mark (another thread's message, a wake-up, a routine, a watch note): those
   * are the agent's own words, and an answer to its question is the only marked one the person writes.
   */
  private personSaid(run: Run): string {
    const view = this.o.memory.openThreadView(run.parent.user.id, run.parent.pool);
    try {
      const own = view.own;
      let owner = run.parent.threadId;
      while (own.getThread(owner)?.subagent && own.getThread(owner)?.parent) owner = own.getThread(owner)!.parent!;
      return latestPersonWords(own, owner);
    } finally {
      view.close();
    }
  }

  /** Up to three distinct models: the thread's subagent models first, then others it allows. */
  private councilModels(run: Run): ModelRef[] {
    const { models } = this.o;
    const call = this.parentCall(run);
    const picks: { offeringId: string }[] = [];
    for (const task of ["subagent.strong", "subagent.cheap", "chat"] as const) {
      try { picks.push(models.resolveModel(task, call)); } catch { /* not set */ }
    }
    for (const { offerings } of models.allowed(call)) for (const m of offerings) if (m.tools !== false && m.status === "listed") picks.push({ offeringId: m.id });
    const seen = new Set<string>();
    return picks.filter((r) => !seen.has(r.offeringId) && !!seen.add(r.offeringId)).slice(0, 3);
  }

  /** The chat models this thread may name for its subagents, as it is now, local first. */
  models(parent: ThreadContext): { id: string; label: string; originalLabel?: string; local: boolean; vision: boolean; paid: boolean; claudePlan?: true }[] {
    const { models } = this.o;
    return models.textModels(models.callContext(parent.user.id, parent.pool, parent.threadId)).sort((a, b) => Number(b.local) - Number(a.local));
  }

  /** The parent's CallContext as it is now: local-only may have been switched on since the run started. */
  private parentCall(run: Run) {
    return this.o.models.callContext(run.parent.user.id, run.parent.pool, run.parent.threadId);
  }

  /**
   * Whether the run's owner, past any subagents, is a project chat. Its folders and clones are read-only to it,
   * so to the subagents it delegates to as well: a change goes through one of its threads.
   */
  private coordinates(run: Run): boolean {
    const view = this.o.memory.openThreadView(run.parent.user.id, run.parent.pool);
    try {
      const own = view.own;
      let owner = run.parent.threadId;
      while (own.getThread(owner)?.subagent && own.getThread(owner)?.parent) owner = own.getThread(owner)!.parent!;
      return !!own.getThread(owner)?.project;
    } finally {
      view.close();
    }
  }

  /** The parent's grants as they apply now, narrowed to `folders` if given; read-only under a project chat. */
  private grants(run: Run, narrowing: Narrowing): Grant[] {
    let from = this.o.workspace!.settings(run.parent.user.id).effective(run.parent.threadId).grants;
    if (this.coordinates(run)) from = from.map((g) => ({ ...g, writable: false }));
    if (!narrowing.folders) return from;
    return narrowing.folders.map((path) => {
      const outer = from.find((g) => path === g.path || path.startsWith(`${g.path}/`));
      // Checkout mounts are separate from host grants; never reinterpret their sandbox paths as grants.
      if (!outer) throw new Error(`${path} isn't one of this thread's folders: folders narrows granted host folders, not repository checkout paths. Omit folders to read the parent's repository checkouts; scouts see them read-only.`);
      return { path, writable: outer.writable };
    });
  }

  /** A new subagent of the run, on a thread of its own: empty, or a fork of the parent's conversation. */
  private defaultRole(run: Run, narrowing: Narrowing): string {
    return !narrowing.readOnly && !this.coordinates(run) && this.o.workspace?.settings(run.parent.user.id).effective(run.parent.threadId).repositories.length ? "coder" : "worker";
  }

  private spawn(run: Run, step: Step, narrowing: Narrowing, worktrees: Worktree[] = [], foldersHeld = false): Promise<Subagent> {
    const userId = run.parent.user.id;
    const role = this.role(userId, step.role, this.defaultRole(run, narrowing));
    const pick: ModelPick = step.model ? { model: this.named(run, step.model) } : { tier: step.tier ?? role.tier };
    return this.open(run, role, pick, narrowing, undefined, step.task, worktrees, !!step.fork, step.title, foldersHeld);
  }

  /**
   * A subagent's model, workspace and session, from the parent's settings as
   * they are now: on a new thread, or on the thread of one being continued
   * (`earlier`). Each counts against the request's budget. A writer without
   * worktrees first waits until no other writer is in the parent's folders,
   * unless its run already holds them for it (`foldersHeld`); `waiting` is
   * called if it has to.
   */
  private async open(run: Run, role: Role, pick: ModelPick, narrowing: Narrowing, earlier: SubagentRecord | undefined, task = "", worktrees: Worktree[] = [], fork = false, title?: string, foldersHeld = false, waiting?: () => void): Promise<Subagent> {
    const { parent } = run;
    const { models, workspace } = this.o;
    const writer = !!workspace && !role.readOnly && !narrowing.readOnly;
    if (workspace && !role.readOnly && workspace.forThread({ userId: parent.user.id, pool: parent.pool, threadId: parent.threadId }).settings().mode === "plan") {
      throw new Error(`the thread is in Plan mode, where only read-only roles run; ${role.name} isn't one`);
    }
    const checked = () => {
      let call = this.parentCall(run);
      // A subagent that started local-only (a fork of a local-only conversation, say) stays local-only.
      if (earlier && isRestricted(models.callContext(parent.user.id, parent.pool, earlier.thread))) call = { ...call, localOnly: true };
      if ("tier" in pick) models.resolveModel(`subagent.${pick.tier}`, call);
      else if ("offeringId" in pick.model && !models.allowed(call).some((a) => a.offerings.some((m) => "offeringId" in pick.model && m.id === pick.model.offeringId))) {
        throw new Error(`${models.label(parent.user.id, pick.model.offeringId) ?? pick.model.offeringId} isn't one of this thread's models`);
      }
      return call;
    };
    // Refuse a model before anything is written, or waited for.
    checked();
    if (run.budget.left <= 0) throw new Error(`this request has already started ${this.limits.runsPerRequest} subagents`);
    run.budget.left--;
    let release = () => {};
    if (writer && !worktrees.length && !foldersHeld) {
      const folders = this.lock(this.writers, run, 1);
      if (folders.full) waiting?.();
      release = await folders.acquire(run.abort.signal);
    }
    const view = this.o.memory.openThreadView(parent.user.id, parent.pool);
    try {
      if (!view.own.getThread(parent.threadId)) throw new Error("its parent thread was forgotten");
      // The parent's settings may have changed while it waited for the folders.
      const parentCall = checked();
      const child = earlier ? view.own.getThread(earlier.thread)
        : view.own.createThread({ interface: parent.interface, parent: parent.threadId, subagent: true, title: `${role.name}: ${title?.trim().slice(0, 60) || subagentTitle(task, view.own)}` });
      if (!child) throw new Error("that subagent's thread was forgotten");
      if (fork) forkConversation(view.own, parent.threadId, child.id);
      const parentThread = view.own.getThread(parent.threadId)!;
      if (parentThread.unlogged && !child.unlogged) throw new Error("its parent thread is no longer logged");
      const call = models.childContext(parentCall, child.id, pick);
      const ctx: ThreadContext = { user: parent.user, pool: parent.pool, interface: parent.interface, threadId: child.id, view, call };
      let sub: Subagent | undefined;
      const hooks: SubagentHooks = {
        question: (q) => { sub!.question = q; },
        note: (text) => this.note(sub!, text),
      };
      const extensions: ExtensionFactory[] = [];
      let mcp = false;
      /** Its parent's machines, when it has none of its own: named in its prompt, so it can ask the parent to run a command there. */
      let parentMachines: (() => string[]) | undefined;
      let rules: (() => Promise<string | undefined>) | undefined;
      // Its browser, if its role browses, closes when it ends; its profile stays for a later message to it.
      let closeBrowser = () => {};
      if (workspace) {
        let owner = parent.threadId;
        /** The threads it works for, nearest first: its parent, up through any subagents, to the thread that started them. */
        const above = [owner];
        while (view.own.getThread(owner)?.subagent && view.own.getThread(owner)?.parent) above.push(owner = view.own.getThread(owner)!.parent!);
        const p = { userId: parent.user.id, pool: parent.pool, threadId: parent.threadId, project: view.own.projectOf(owner) };
        const coordinates = this.coordinates(run);
        let grants = this.grants(run, narrowing);
        if (role.readOnly || narrowing.readOnly) grants = grants.map((g) => ({ ...g, writable: false }));
        if (worktrees.length) grants = worktreeGrants(grants, worktrees);
        // A machine is reached through bash, which no sandbox mount or network rule narrows:
        // a read-only, offline or folder-narrowed subagent, or a writer in its own worktree, gets none.
        const noMachines = role.readOnly || narrowing.readOnly || narrowing.internet === false || !!narrowing.folders || worktrees.length > 0;
        // An MCP server is reached from lyricad (a remote one) or from its sandbox's network (a local one), past any folder narrowing,
        // so an offline or folder-narrowed subagent, or a writer in its own worktree, gets none. A read-only one keeps its parent's:
        // a call its server doesn't mark read-only still asks, in both threads, unless the person chose Bypass and that server's own Allow bypass (DESIGN.md, "MCP servers").
        if (noMachines) parentMachines = () => workspace.settings(parent.user.id).effective(parent.threadId).machines;
        const noMcp = narrowing.internet === false || !!narrowing.folders || worktrees.length > 0;
        // Its repositories stay, read-only at the relay: it can read the forge, never push or write to it.
        const readRepos = () => workspace.settings(parent.user.id).effective(parent.threadId).repositories.map((r) => ({ ...r, readOnly: true }));
        // Offline means web_search too: SearXNG is asked from lyricad, not the sandbox.
        workspace.inheritSettings(p, child.id, {
          grants, ...(narrowing.internet === false ? { internet: false, webSearch: false } : {}),
          ...(noMachines ? { machines: [], repositories: readRepos() } : {}),
          ...(noMcp ? { mcpServers: [] } : {}),
        });
        // Its settings follow its parent's as they are now (the stricter mode, switches off where theirs are); it can't leave Plan mode itself.
        // It works in its parent's clones, which the parent fetched at its turn's start; read-only when it gets
        // no repositories, so a narrowed or read-only subagent, or a writer in a worktree, can't change them.
        // A project chat's subagent is read-only as the chat is, so delegating can't make what the chat may not.
        // No proxmox either: a hypervisor's power is the thread's own to use, whatever a role's tool list says.
        const { setMode: _own, cloneRepositories: _fetched, addRepository: _asks, startJob: _bg, jobs: _jobs, jobOutput: _out, stopJob: _stop, proxmox: _pve, ...tools } = workspace.forThread({ ...p, threadId: child.id, reposOf: parent.threadId, sharesAs: owner, reposReadOnly: noMachines || coordinates, ...(coordinates ? { coordinates } : {}) });
        // Its commands start in the folder it was handed: the run's cwd, else its one checkout, else its own folder.
        // A sandbox that can't start yet (the home isn't mounted) says so at its first call, as before, unless cwd was asked for.
        const start = await Promise.resolve().then(() => startFolder(tools.target(), narrowing.cwd, worktrees.length ? worktrees.map((w) => w.path) : placesOf(tools.settings(), tools.repositories?.() ?? [])))
          .catch((err: Error) => { if (narrowing.cwd) throw err; return undefined; });
        if (start) {
          const sandbox = tools.target;
          tools.target = (machine?: string) => (machine ? sandbox(machine) : startingIn(sandbox(), start));
        }
        // An MCP tool the person allowed in a thread it works for runs without asking here too: their yes was for that tool there.
        const allowedAbove = (server: string, tool: string) => above.some((id) => workspace.settings(parent.user.id).toolAllowedInThread(id, server, tool));
        // So does a machine the person allowed in a thread it works for: its first call there asks no second time.
        const machineAbove = (machine: string) => above.some((id) => workspace.settings(parent.user.id).allowedInThread(id).some((a) => a.machine === machine && a.command === MACHINE_USE));
        extensions.push(createWorkspaceExtension({ ...tools,
          allowedInThread: (machine, command) => !!tools.allowedInThread?.(machine, command) || (command === MACHINE_USE && machineAbove(machine)),
          toolAllowedInThread: (server, tool) => !!tools.toolAllowedInThread?.(server, tool) || allowedAbove(server, tool),
          approve: (r) => this.approve(sub!, r) }), createSyntaxExtension({ target: (m) => tools.target(m) }));
        // A coder works in its parent's checkouts or its own worktrees, under their repositories' own instructions.
        if (role.name === "coder") rules = () => repoRules(tools.target(), checkoutsOf(tools.settings(), tools.repositories?.() ?? [], worktrees));
        // The image tool only for a role that has it (none does now): built for nothing, it reads the thread's model lists.
        if (workspace.imageFiles && role.tools.includes("image")) extensions.push(createImageExtension({ models: this.o.models, threadId: child.id,
          call: () => this.o.models.callContext(parent.user.id, parent.pool, child.id),
          files: workspace.imageFiles({ ...p, threadId: child.id }),
          enabled: () => !role.readOnly && !narrowing.readOnly && tools.settings().images && tools.settings().mode !== "plan",
        }));
        // Eyes for a model without vision: the subagent keeps its work and asks the thread's vision model what images show.
        if (workspace.imageFiles) extensions.push(createLookExtension({ models: this.o.models, threadId: child.id,
          call: () => lookContext(this.o.models.callContext(parent.user.id, parent.pool, child.id), this.parentCall(run)),
          files: workspace.imageFiles({ ...p, threadId: child.id }),
          ...(workspace.files ? { frames: (path: string, count: number, signal?: AbortSignal) => workspace.files!({ ...p, threadId: child.id }).frames(path, count, signal) } : {}),
        }));
        // Its role says whether it searches and browses; its Web search switch is its parent's or off. Its browser is
        // its own, under its own network, with a profile of its own: it has none of its parent's logins.
        const browses = role.tools.includes("browse") && !!tools.browser;
        if (browses) closeBrowser = () => { void tools.browser!().close().catch(() => {}); };
        // Its Page reader follows its own network (a child can't turn off its parent's), on its parent's model rules.
        const reader = createPageReader({ models: this.o.models, threadId: child.id, call: () => lookContext(this.o.models.callContext(parent.user.id, parent.pool, child.id), this.parentCall(run)) });
        extensions.push(createWebExtension({ searxng: () => this.o.searxng?.(), kiwix: () => this.o.kiwix?.(), botChecks: () => !!this.o.botChecks?.(), tally: (tool, refused) => this.o.tally?.(tool, refused), target: () => tools.target(),
          reader: () => (tools.network().pageReader ? reader : undefined),
          ...(browses ? { browser: () => tools.browser!() } : {}) }));
        // Its parent's MCP servers, read live, so one taken from the parent goes from it too; its calls ask in both threads.
        if (tools.settings().mcpServers.length) {
          extensions.push(createMcpServersExtension(tools));
          mcp = true;
        }
      }
      const nested = this.depth(ctx) < this.limits.depth;
      if (nested) extensions.push(createDelegateExtension(ctx, this, run.budget));
      // tool_search loads the MCP tools, which register after its role's tools are set, so the role doesn't turn them off.
      const allowed = new Set([...role.tools, "ask_parent", "look", ...(nested ? ["delegate"] : []), ...(mcp ? ["tool_search"] : [])]);
      // First: it must run before the MCP extension registers anything, else the role gate turns loaded MCP tools off.
      extensions.unshift(createSubagentExtension(ctx, role, hooks, allowed, this.o.name?.() ?? "Lyrica", rules, parentMachines,
        // A local-only thread's words never reach a cloud model: a subagent that may call one recalls without them.
        () => (call.localOnly ? undefined : localOnlyWords(view, this.o.models.localOnlyThreads(parent.user.id)))));
      // Last, after every extension that sets sections: a subagent that goes on past a question or a message keeps the top
      // its model has, so a local model doesn't read the whole conversation again (principle 8).
      const uid = parent.user.id;
      extensions.push(createTopExtension((provider) => !!provider && models.endpoint(uid, provider)?.api === "claude" && models.plainPrompt(uid, provider), { markTurns: true }));
      const opened = await openThreadSession({ thread: ctx, models, cwd: this.o.cwd, extensions, beforeDispatch: () => sub?.guard() });
      opened.session.setThinkingLevel(role.thinking);
      // Passes over a model whose machine is away, and records the call. The role keeps its own thinking level.
      const chat = await opened.prepare({ thinking: false }).catch((err) => { opened.dispose(); throw err; });
      sub = new Subagent(this, run, ctx, role, chat.label, chat.endpoint.kind !== "local", (me) => piBody(this, me, opened.session, opened.dispose), () => { release(); closeBrowser(); }, usedBefore(earlier));
      return this.begin(run, sub, child, pick, narrowing, earlier, chat.ref.offeringId, originalLabel(chat.endpoint, chat.offering));
    } catch (err) {
      release();
      view.close();
      throw err;
    }
  }

  /** A new or continued subagent joins its run: recorded, announced, and stopped at once if the run already was. */
  private begin(run: Run, sub: Subagent, child: { id: string; title?: string | null }, pick: ModelPick, narrowing: Narrowing, earlier: SubagentRecord | undefined, offeringId: string, model: string): Subagent {
    const { parent } = run;
    run.subagents.push(sub);
    if (earlier) {
      this.store.update(parent.user.id, parent.pool, child.id, { status: "running", model, offeringId });
    } else {
      this.store.record(parent.user.id, {
        pool: parent.pool, thread: child.id, run: run.id, parent: parent.threadId, role: sub.role.name, model, offeringId,
        background: run.background, status: "running", startedAt: new Date().toISOString(),
        pick: "model" in pick ? { model: pick.model.offeringId } : pick, narrowing: compact(narrowing),
      });
    }
    sub.emit({ type: "started", role: sub.role.name, model: sub.model, title: child.title ?? "" });
    if (run.abort.signal.aborted) sub.stop("stopped", stopped(run.abort.signal).message);
    return sub;
  }
}

const usedBefore = (earlier: SubagentRecord | undefined): Usage | undefined => earlier ? { inputTokens: earlier.inputTokens, outputTokens: earlier.outputTokens } : undefined;

/** What `message` did, and on which subagent. */
export interface Messaged {
  run: Run;
  threadId: string;
  role: string;
  how: "joined" | "answered" | "continued";
  /** Settles once the message has reached the subagent, or waits for the folders another writer holds; rejects with the reason a continued one couldn't open. */
  opened: Promise<void>;
}

/** What a subagent's tools report back to its run. */
export interface SubagentHooks {
  question(q: string): void;
  /** False once it has sent its few notes for this stretch. */
  note(text: string): boolean;
}

const sameThread = (a: Parent, b: Parent) => a.user.id === b.user.id && a.pool === b.pool && a.threadId === b.threadId;
const compact = (n: Narrowing): Narrowing | undefined => {
  const out = Object.fromEntries(Object.entries(n).filter(([, v]) => v !== undefined)) as Narrowing;
  return Object.keys(out).length ? out : undefined;
};
const asks = (sub: Subagent, question: string) => `Subagent run ${sub.run.id} (${sub.role.name}, t:${sub.ctx.threadId}) asks:\n${question}`;
const answerWith = (sub: Subagent) => `Answer with delegate({ action: "message", id: "${sub.run.id}", thread: "${sub.ctx.threadId}", message: … }).`;

const VERDICT = "End your reply with a line that says exactly VERDICT: APPROVED, or VERDICT: CHANGES NEEDED followed by what must change.";
const reviewTask = (task: string, work: string) => `Review this result against its task.\n\nTask:\n${task}\n\nResult:\n${work}\n\n${VERDICT}`;
const approved = (review: string) => /VERDICT:\s*APPROVED/i.test(review);

function withWorktrees(task: string, worktrees: Worktree[]): string {
  if (!worktrees.length) return task;
  return `${task}\n\nOther subagents are working on the same repositories at the same time, so you have your own git worktree for each. Work and commit only there, never in the original folder:\n${worktreeNote(worktrees)}`;
}

/**
 * Where a subagent's sandbox commands start: `asked` (relative to the sandbox's folder), else its one worktree, clone
 * or granted folder when it has exactly one; undefined keeps the sandbox's folder. A scout once ran `grep … modules`
 * from /workspace beside `git -C /workspace/repos/<name>`, and the relative path missed.
 */
export async function startFolder(target: ExecutionTarget, asked: string | undefined, places: string[]): Promise<string | undefined> {
  const home = await target.cwd();
  const isDir = async (dir: string) => !target.run || (await target.run(["test", "-d", dir], { timeoutMs: 5000 }).catch(() => undefined))?.code === 0;
  const dir = asked?.trim() ? posix.resolve(home, asked.trim()) : new Set(places.map(posix.normalize)).size === 1 ? posix.normalize(places[0]!) : home;
  if (dir === home) return undefined;
  if (await isDir(dir)) return dir;
  if (asked?.trim()) throw new Error(`cwd ${asked} isn't a folder the subagent can reach in its sandbox`);
  return undefined;
}

/** Where a thread's code lives: its worktrees, its clones, and its granted folders (read-only ones too) no worktree replaces. */
const placesOf = (s: { grants: { path: string }[]; threadWork?: { worktrees: { repo: string; path: string }[] } }, clones: { path: string }[]) => {
  const trees = s.threadWork?.worktrees ?? [];
  return [...trees.map((w) => w.path), ...clones.map((c) => c.path), ...s.grants.filter((g) => !trees.some((w) => w.repo === g.path)).map((g) => g.path)];
};

/** The sandbox target with its commands, and the paths its tools resolve, starting in `dir`. */
export const startingIn = (target: ExecutionTarget, dir: string): ExecutionTarget => new Proxy(target, {
  get: (t, k) => {
    const v = k === "cwd" ? async () => dir : Reflect.get(t, k, t) as unknown;
    return typeof v === "function" && k !== "cwd" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
  },
});

/** A saved workflow's spec, with `{input}` replaced everywhere. */
function withInput(spec: WorkflowSpec, input: string): WorkflowSpec {
  return JSON.parse(JSON.stringify(spec), (_k, v: unknown) => (typeof v === "string" ? v.replaceAll("{input}", () => input) : v));
}

/**
 * The context a subagent's look runs in: its own, made local-only when its parent's is restricted and its own isn't
 * (its parent switched to local-only since the run started), so its images never reach a cloud vision model then.
 */
export function lookContext(own: CallContext, parent?: CallContext): CallContext {
  return parent && isRestricted(parent) && !isRestricted(own) ? { ...own, localOnly: true } : own;
}

/** What a finished run tells the parent. */
export function outcome(run: Run): string {
  const head = `Subagent run ${run.id}`;
  if (run.status === "finished") return `${head} finished:\n\n${run.result}`;
  if (run.status === "stopped") return `${head} was stopped${run.result && run.result !== "stopped" ? ` (${run.result})` : ""}.`;
  if (run.status === "question") {
    return run.questions.map((q) => `${asks(q.sub, q.question)}\n${answerWith(q.sub)}`).join("\n\n");
  }
  if (run.status === "failed") return `${head} failed: ${run.result}`;
  return `${head} is still running.`;
}

/**
 * Copies a parent's stored conversation into a fork's new thread, entry for
 * entry, so its compaction applies as it does for the parent. The copies
 * point at their originals and aren't indexed again (`copyEntries`). A
 * trailing call still waiting for its results (the `delegate` call making the fork) is left out.
 */
export function forkConversation(store: PoolStore, from: string, to: string): void {
  type Entry = { type?: string; message?: { role: string; content?: unknown; toolCallId?: string } };
  const entries = store.entryPage(from, { limit: Number.MAX_SAFE_INTEGER }).entries as { n: number; data: Entry }[];
  const answered = new Set(entries.map((e) => e.data.message?.toolCallId).filter(Boolean));
  const waiting = ({ data: e }: { data: Entry }) => e.type === "message" && e.message?.role === "assistant" && Array.isArray(e.message.content)
    && (e.message.content as { type: string; id?: string }[]).some((p) => p.type === "toolCall" && !answered.has(p.id));
  while (entries.length && waiting(entries.at(-1)!)) entries.pop();
  if (entries.length) store.copyEntries(from, to, { upTo: entries.at(-1)!.n });
}

/**
 * Appends a message to a stored thread, after its last entry, the way Pi would
 * have: the agent's next session on the thread loads it with the rest.
 */
export function appendMessage(store: PoolStore, threadId: string, content: string, details: unknown): void {
  appendCustom(store, threadId, { customType: DELEGATE_MESSAGE, content, display: true, details });
}

function appendCustom(store: PoolStore, threadId: string, message: { customType: string; content: string; display: boolean; details: unknown }): void {
  const entry = {
    type: "custom_message", id: randomBytes(4).toString("hex"), parentId: store.lastPiId(threadId), timestamp: new Date().toISOString(), ...message,
  } as unknown as SessionEntry;
  store.appendEntry(threadId, toStoredEntry(entry));
}

/** A subagent thread's title from its task's first line: threads it mentions by their current title, cut after. */
function subagentTitle(task: string, own: { getThread(id: string): { title?: string } | undefined }): string {
  // Another pool's thread (a general one from a private view) isn't looked up here.
  const line = renderThreadMentions(task.split("\n")[0]!, (id, pool) => (pool ? "a thread" : own.getThread(id) && (own.getThread(id)!.title || "an untitled thread")));
  return line.slice(0, 80);
}
