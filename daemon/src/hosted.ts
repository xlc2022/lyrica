import { randomBytes, randomUUID } from "node:crypto";
import { BUILD } from "./build.ts";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { SessionManager, type AgentSession, type AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import {
  ANSWER, zoneOf, answerMark, callArgs, recentWorkAllowed, WELCOME_LIMITS, CloudModelForbidden, ContextUnknown, FROM_PARENT, fromParent, HEALTH_MS, isPlan, isPlanLimit, planLimitReset, replyFailure, cantRun, NoModel, Offline, PlanWaiting, ROUTINE, WAKEUP, WATCHING, WATCHING_MARK,
  createTask, type ChildStatus, type JobProgress, type Memory, type Models, type PersonaStore, type Pool, type PoolView, type Skill, type Users, type Workspace,
} from "@lyrica/core";
import {
  BUILTIN_SKILLS, checkoutsOf, codeRepositories, hasRepository, repoSkills, skillsIndex, type ListedSkill, createChecksExtension, createSyntaxExtension, formatEntry, repoRules, type RulesCache, appendUserMessage, executeImage, ContextMeter, createDelegateExtension, createDownloadsExtension, createImageExtension, imageReach, isHarnessRepository, createLookExtension, createAttachExtension, attachImages, type AttachTools, createLyricaExtension, createMcpServersExtension, createDeferredToolsExtension, createModelsExtension, createReactExtension, createThreadsExtension, createTopExtension, createWebExtension, createPageReader, type WebTools, createWorkspaceExtension, createWaitForReportsExtension, localOnlyWords, DELEGATE_MESSAGE, TURN_TOOL_NOTICE, OPENING, openThreadSession, type ClipMade, piModelFor, runtimeKey, syncEntries, timedReply,
  grantKey, MODE_LABELS, type Approval, type ApprovalRequest, type ThreadsHost, type Delegation, type DelegationEvent, type GoAhead, type DownloadsHost, type HubListing, type ModelsHost, type PlanRequest, type SubagentApproval, type ThreadContext, type UserReaction,
  type Tones,
} from "@lyrica/extension";
import type * as Api from "./api.ts";
import type { PermissionRequest, Queued, ThreadEvent } from "./api.ts";
import { progressOf } from "./clips.ts";
import type { SameFile } from "./same-file.ts";
import { delegationPart, markersFor, noticeEvent, plainError, replyError, toolEndEvent, toReactions, turnNoticeEvent, turnRecall, type Started } from "./messages.ts";

export interface HostOptions {
  users: Users;
  memory: Memory;
  models: Models;
  workspace: Workspace;
  persona: PersonaStore;
  /** Subagent runs, for every hosted thread. */
  delegation: Delegation;
  /** Pi's working directory. Nothing is discovered from it. */
  cwd: string;
  /** A session idle this long is disposed. Its entries are already stored. */
  idleMs: number;
  /** A permission request nobody answers is denied after this long. */
  permissionMs: number;
  /** For failures that aren't the user's: never message text. */
  log: (line: string) => void;
  /** The server's SearXNG address, for web_search; without one or a kiwix-serve there is no web_search. */
  searxng?: () => string | null;
  /** The server's kiwix-serve address: the offline copy of Wikipedia, in web_search and web_fetch. */
  kiwix?: () => string | null;
  /** Whether browse tells the agent it may try a bot check and its follow-up steps (Administration → Web search). */
  botChecks?: () => boolean;
  /** Counts the pages its web tools got and the refused ones (WebTally). */
  tally?: WebTools["tally"];
  /** Child threads: every hosted thread gets the `threads` tool. */
  threads?: ThreadsHost;
  /** Whether the thread's project is paused or hidden: a message waiting for a model waits on. */
  paused?: (userId: string, pool: Pool, threadId: string) => boolean;
  codePulls?: (userId: string, pool: Pool, threadId: string) => string[];
  /** How often a thread whose message waits for a model asks the machines again. Default HEALTH_MS. */
  offlineRetryMs?: number;
  /** Holds a write to a file another thread changed lately, once, and tells that thread (same-file.ts). */
  sameFile?: SameFile;
  /** A project chat's threads, one line each, for the agent's project section. */
  projectThreads?: (userId: string, pool: Pool, project: string) => string | undefined;
  /** Whether a project chat waits for its threads' reports rather than checking in within a turn (its Check on threads off). */
  waitsForReports?: (userId: string, pool: Pool, project: string) => boolean;
  /** A turn started or ended in a thread; at the end, whether the person's own text was part of it (a child's wake isn't). */
  onTurn?: (userId: string, pool: Pool, threadId: string, working: boolean, byPerson?: boolean) => void;
  /** Every event the thread's stream carries, as it goes out (the watcher hears of errors and approvals from it). */
  onEvent?: (userId: string, pool: Pool, threadId: string, event: ThreadEvent) => void;
  /** Makes a clip in the background (clips.ts): the agent's image tool call returns, and the thread hears when it's made. */
  clips?: (userId: string, pool: Pool, threadId: string, make: (signal: AbortSignal, onProgress: (p: JobProgress) => void) => Promise<ClipMade>, toolCallId: string) => void;
  /** The clips the thread is waiting for, for a view that opens meanwhile. */
  clipsMaking?: (userId: string, pool: Pool, threadId: string) => Api.Making[];
  /** A wake-up lyricad sets for the thread, outside the agent's own limits: a turn a plan's usage limit cut off carries on. */
  resume?: (userId: string, pool: Pool, threadId: string, dueAt: Date, note: string) => void;
}

/** The agent's next turn after a plan's usage limit cut one off, on another model now or once the plan resets. */
export { PLAN_LIMIT_RESUME } from "./wakeups.ts";
import { PLAN_LIMIT_RESUME } from "./wakeups.ts";
import { ThreadStream, type Client } from "./hosted/stream.ts";
import { Steering, type ImageContent, type Steer } from "./hosted/steering.ts";
import { BrowserHandover } from "./hosted/browser.ts";
import { heldNote, NOT_HELD, PermissionQueue, shownIn, type Done, type Ended } from "./hosted/permissions.ts";

const CHILD_WAKE = "lyrica-child-wake";

/** The wake-up of a thread closed while something waited in it for a model. */
const HELD_RESUME = "Lyrica was locked or restarted while this thread waited for a model. Read what came since your last reply, and go on.";

/**
 * A child wake's words. It names no thread: a mention would bring that thread's past entries into recall, and the
 * notices themselves, just above, say who and what. A wake goes only for notices after the last reply (children.ts).
 */
const CHILD_WAKE_NOTE = "Read the child thread notices since your last reply, and respond to the result or question.";

/** An image call that makes something, so the chat shows its placeholder while it runs; sorting attempts makes nothing. */
const makes = (tool: string, args: unknown) => tool === "image" && ["create", "edit", "upscale", "video", "animate", "motion", "edit_video", "extend", "upscale_video"].includes((args as { action?: string } | null)?.action ?? "");
/** How long a turn waits for the reranker before recall goes on without it. */
const RERANK_WAIT_MS = 5_000;


type PendingText = Omit<Queued, "id">;

function joinPending(items: readonly PendingText[]): PendingText | undefined {
  if (!items.length) return;
  return { text: items.map((q) => q.text).join("\n\n"), ...(items.some((q) => q.generated) && { generated: true }) };
}

interface Opened { session: AgentSession; /** `runtimeKey` as the session opened. */ runtimeKey: string; view: PoolView; meter: ContextMeter; tones: Tones; dispose(): void; title(): Promise<string | undefined>; prepare(opts?: { retry?: boolean; forCompaction?: boolean; deferRecord?: (record: () => void) => void }): Promise<unknown> }

/** A Pi prompt and its entries are provisional until the first request leaves the session. */
interface PendingDispatch {
  route: string;
  events: AgentSessionEvent[];
  record?: () => void;
  reactions?: UserReaction[];
  accepted?: boolean;
  superseded?: boolean;
}

/** The threads lyricad hosts, keyed by user, pool and thread. A record is light; its Pi session opens on first use. */
export class ThreadHost {
  private readonly threads = new Map<string, HostedThread>();
  /** An update is draining: new turns from outside are refused, and the watcher's looks wait. */
  draining = false;

  constructor(readonly opts: HostOptions) {
    // A run's events go to its parent thread's stream and its subagent thread's own, wherever they are open.
    opts.delegation.events.on("event", (e: DelegationEvent) => {
      const event: Api.DelegationEvent = e;
      for (const id of new Set([e.parentThreadId, e.threadId])) this.threads.get(`${e.userId}/${e.pool}/${id}`)?.publish({ type: "delegation", event });
      if (e.type === "finished" || e.type === "stopped") this.endLent(e.userId, e.pool, (thread) => thread === e.threadId);
    });
  }

  /**
   * A yes to a subagent's held call that its parent's turn has ended with: it stays while the subagent the parent
   * continued works on in the background, and ends with it. Each subagent's thread, with its parent's.
   */
  private readonly lent = new Map<string, { userId: string; pool: Pool; thread: string; parent: string }>();

  /** Keeps the grant of a subagent that is at work, or will be continued, past its parent's turn. False if it isn't, so the grant ends now. */
  lend(userId: string, pool: Pool, thread: string, parent: string): boolean {
    if (!this.opts.delegation.atWork(userId, pool, thread)) return false;
    this.lent.set(`${userId}/${pool}/${thread}`, { userId, pool, thread, parent });
    return true;
  }

  /** Ends the grants kept for the user's subagents that `ends` picks, by their thread and their parent's. */
  endLent(userId: string, pool: Pool, ends: (thread: string, parent: string) => boolean): void {
    for (const [key, l] of this.lent) {
      if (l.userId !== userId || l.pool !== pool || !ends(l.thread, l.parent)) continue;
      this.lent.delete(key);
      try { this.opts.workspace.settings(userId).clearGrant(l.thread); } catch { /* locked: nothing to use it either */ }
    }
  }

  /** A parent's turn ended without continuing a subagent it could have: the grant kept for that subagent goes. */
  endUnusedLent(userId: string, pool: Pool, parent: string): void {
    this.endLent(userId, pool, (thread, by) => by === parent && !this.opts.delegation.atWork(userId, pool, thread));
  }

  /** The permission requests waiting in any of the user's threads, held ones included wherever their threads are. */
  pending(userId: string): { pool: Pool; threadId: string; request: PermissionRequest }[] {
    const out: { pool: Pool; threadId: string; request: PermissionRequest }[] = [];
    for (const t of this.threads.values()) if (t.userId === userId) for (const request of t.permissions) out.push({ pool: t.pool, threadId: t.threadId, request });
    const seen = new Set(out.map((p) => `${p.pool}/${p.threadId}/${p.request.requestId}`));
    for (const h of this.stored(userId)) for (const threadId of shownIn(h.threadId, h.request)) {
      if (!seen.has(`${h.pool}/${threadId}/${h.request.requestId}`)) out.push({ pool: h.pool, threadId, request: h.request });
    }
    return out;
  }

  /** The held approvals stored for the user's threads; none while the user is locked. */
  stored(userId: string): { pool: Pool; threadId: string; request: PermissionRequest }[] {
    try {
      return this.opts.workspace.settings(userId).heldApprovals().map((h) => ({ pool: h.pool as Pool, threadId: h.threadId, request: h.request as unknown as PermissionRequest }));
    } catch { return []; }
  }

  /**
   * Nobody answered during the turn: the request stays on its card, kept in
   * the thread the call runs in, until the person answers it, or a later
   * held request there, Stop or Resolve replaces it (DESIGN.md, Machines).
   * False when it can't be kept (a locked user), so it times out as before.
   */
  hold(userId: string, pool: Pool, where: string, request: PermissionRequest): boolean {
    const held: PermissionRequest = { ...request, held: true };
    let old: PermissionRequest | undefined;
    try {
      const settings = this.opts.workspace.settings(userId);
      const before = settings.held(where);
      if (before && "request" in before) old = before.request as unknown as PermissionRequest;
      settings.holdApproval(where, pool, held as unknown as Record<string, unknown> & { requestId: string });
    } catch { return false; }
    if (old) for (const id of shownIn(where, old)) this.threads.get(`${userId}/${pool}/${id}`)?.endPermission(old.requestId, false, "withdrawn");
    for (const id of shownIn(where, held)) this.threads.get(`${userId}/${pool}/${id}`)?.markHeld(held, this.heldDone(userId, pool, where, held));
    return true;
  }

  /** What settles a held request, from whichever of its threads answers it. */
  heldDone(userId: string, pool: Pool, where: string, request: PermissionRequest): Done {
    return (allowed, reason, mode) => this.settleHeld(userId, pool, where, request, allowed, reason, mode);
  }

  /**
   * A held request ended. The person's yes leaves a grant for that one call
   * as shown (a plan's switches the mode), and either answer wakes the thread
   * that waits on it: the agent's own, or a subagent's parent, which continues the
   * subagent. Stop and Resolve only take the card away.
   */
  private settleHeld(userId: string, pool: Pool, where: string, request: PermissionRequest, allowed: boolean, reason: Ended, mode?: GoAhead): void {
    let settings: ReturnType<Workspace["settings"]>;
    try { settings = this.opts.workspace.settings(userId); } catch { return; }
    if (!settings.clearHeld(where, request.requestId) && reason === "answered") {
      // Answered twice at once, or already replaced: the first settling counts.
      for (const id of shownIn(where, request)) this.threads.get(`${userId}/${pool}/${id}`)?.endPermission(request.requestId, false, "withdrawn");
      return;
    }
    for (const id of shownIn(where, request)) this.threads.get(`${userId}/${pool}/${id}`)?.endPermission(request.requestId, allowed, reason);
    if (reason !== "answered") return;
    let note: string;
    if (request.tool === "propose_plan") {
      note = "The person chose to keep planning. Ask what to change, or improve the plan.";
      if (allowed && mode) {
        try {
          settings.setThread(where, pool, { mode });
          // The agent's turn starts now, so the page reads the new mode without waiting for its end.
          this.threads.get(`${userId}/${pool}/${where}`)?.publish({ type: "settings" });
          note = `The person approved your plan: this thread is in ${MODE_LABELS[mode]} mode now. Go ahead with the plan.`;
        } catch (err) { note = `The person approved your plan, but this thread can't leave Plan mode: ${(err as Error).message}.`; }
      }
    } else {
      if (allowed) {
        // A new yes, which its parent hasn't been told of yet: it isn't the one kept from before.
        this.lent.delete(`${userId}/${pool}/${where}`);
        settings.grantHeld(where, grantKey(request.tool, (request.args ?? {}) as Record<string, unknown>, request.machine, request.cwd));
      }
      note = heldNote(request, allowed);
    }
    const target = request.subagent?.parentThreadId ?? where;
    const grant = allowed && request.tool !== "propose_plan" ? where : undefined;
    this.get(userId, pool, target).resume(note, grant).catch(() => {
      // The agent can't be told now (locked, or the session can't open): the yes goes with it.
      if (grant) try { settings.clearGrant(grant); } catch { /* locked */ }
    });
  }

  /** Resolve or forgetting takes the thread's held request away, wherever it shows, and any yes not yet used there. */
  withdrawHeld(userId: string, pool: Pool, threadId: string): void {
    for (const h of this.stored(userId)) {
      if (h.pool === pool && (h.threadId === threadId || h.request.subagent?.parentThreadId === threadId)) this.settleHeld(userId, pool, h.threadId, h.request, false, "stopped");
    }
    try { this.opts.workspace.settings(userId).clearGrant(threadId); } catch { /* locked */ }
  }

  /** The thread's record if it has one now; unlike `get`, never makes one. */
  peek(userId: string, pool: Pool, threadId: string): HostedThread | undefined {
    return this.threads.get(`${userId}/${pool}/${threadId}`);
  }

  get(userId: string, pool: Pool, threadId: string): HostedThread {
    const key = `${userId}/${pool}/${threadId}`;
    let t = this.threads.get(key);
    if (!t) {
      // An idle record with no streams is dropped; a stream that comes back later gets `reset`.
      const created: HostedThread = new HostedThread(this.opts, userId, pool, threadId, () => {
        if (this.threads.get(key) === created) this.threads.delete(key);
      }, this);
      // Held requests it shows come back with it, after a restart or once its record was dropped.
      for (const h of this.stored(userId)) {
        if (h.pool === pool && shownIn(h.threadId, h.request).includes(threadId)) created.markHeld(h.request, this.heldDone(userId, pool, h.threadId, h.request));
      }
      t = created;
      this.threads.set(key, t);
    }
    return t;
  }

  /**
   * A subagent's tool call: one request, shown in the subagent's thread and
   * its parent's. The first answer from either wins and both views update; a
   * timeout, Stop in either thread, or the subagent being stopped refuses it.
   */
  approveSubagent(r: SubagentApproval, signal: AbortSignal): Promise<Approval> {
    const holdable = !NOT_HELD.has(r.tool);
    const request: PermissionRequest = {
      requestId: randomBytes(8).toString("hex"), toolCallId: r.toolCallId, tool: r.tool, args: r.input, ...onMachine(r),
      askedAt: new Date().toISOString(), ...(holdable ? {} : { expiresAt: new Date(Date.now() + this.opts.permissionMs).toISOString() }),
      subagent: { runId: r.runId, threadId: r.threadId, parentThreadId: r.parentThreadId, role: r.role },
    };
    const threads = [r.parentThreadId, r.threadId].map((id) => this.get(r.userId, r.pool, id));
    return new Promise((resolve) => {
      let settled = false;
      const done = (allowed: boolean, reason: Ended) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", stopped);
        for (const t of threads) t.endPermission(request.requestId, allowed, reason);
        resolve(allowed || (reason === "timeout" ? "timeout" : false));
      };
      // Past the wait, a holdable request stays on its card and the subagent's turn ends (`hold`); the parent hears the answer.
      const hold = () => {
        if (settled) return;
        if (!this.hold(r.userId, r.pool, r.threadId, request)) return done(false, "timeout");
        settled = true;
        signal.removeEventListener("abort", stopped);
        resolve("held");
      };
      const timer = setTimeout(() => (holdable ? hold() : done(false, "timeout")), this.opts.permissionMs);
      const stopped = () => done(false, "stopped");
      signal.addEventListener("abort", stopped, { once: true });
      for (const t of threads) t.addPermission(request, done);
      if (signal.aborted) stopped();
    });
  }

  /**
   * Settings changed: an open session reopens with them, and open views fetch
   * them again. A thread with no record needs nothing. Returns whether a turn
   * will go on by itself with `goOn`.
   */
  reload(userId: string, pool: Pool, threadId: string, goOn?: string): boolean {
    const t = this.threads.get(`${userId}/${pool}/${threadId}`);
    const going = t?.reload(goOn) ?? false;
    t?.publish({ type: "settings" });
    return going;
  }

  /** Something every thread of the user reads changed (an MCP server): each open session reopens at its next turn, and open views fetch settings again. */
  reloadUser(userId: string): void {
    for (const t of this.threads.values()) if (t.userId === userId) { t.reload(); t.publish({ type: "settings" }); }
  }

  /** A project's thread changed state: the project chat's open views update its card. Creates no record. */
  changed(userId: string, pool: Pool, parent: string, threadId: string): void {
    this.threads.get(`${userId}/${pool}/${parent}`)?.publish({ type: "child", threadId });
  }

  /** Working (a turn runs), waiting (for an approval, a held one too) or idle, without creating a record. */
  status(userId: string, pool: Pool, threadId: string): ChildStatus {
    const t = this.threads.get(`${userId}/${pool}/${threadId}`);
    return t?.waiting || this.holds(userId, threadId) ? "waiting" : t?.busy ? "working" : "idle";
  }

  /** The approvals the thread waits for now: its open requests, or the held one kept while its record isn't there. */
  approvals(userId: string, pool: Pool, threadId: string): PermissionRequest[] {
    const open = this.threads.get(`${userId}/${pool}/${threadId}`)?.permissions ?? [];
    if (open.length) return open;
    try {
      const h = this.opts.workspace.settings(userId).held(threadId);
      return h && "request" in h ? [h.request as unknown as PermissionRequest] : [];
    } catch { return []; }
  }

  /** Whether a held request waits in the thread, kept while its record isn't there. */
  private holds(userId: string, threadId: string): boolean {
    try { const h = this.opts.workspace.settings(userId).held(threadId); return !!h && "request" in h; } catch { return false; }
  }

  /** Something was delivered into the thread: its open views see it, once, however it got there. */
  delivered(userId: string, pool: Pool, threadId: string, content: string, details: unknown): void {
    this.threads.get(`${userId}/${pool}/${threadId}`)?.delivered(content, details);
  }

  /** Threads with a turn running: what an update's drain waits for. A message that waits for a model or an answer isn't one; it goes after the restart (`close`). */
  working(): { userId: string; pool: Pool; threadId: string }[] {
    return [...this.threads].filter(([, t]) => t.busy).map(([k]) => {
      const [userId, pool, ...rest] = k.split("/");
      return { userId: userId!, pool: pool as Pool, threadId: rest.join("/") };
    });
  }

  /** The user's threads where something waits for a plan's usage limit to reset, with no wake-up of its own (wakeups.ts). */
  waitingForPlans(userId: string): { pool: Pool; thread: string }[] {
    return [...this.threads.values()].filter((t) => t.userId === userId && t.planWaits).map((t) => ({ pool: t.pool, thread: t.threadId }));
  }

  /** Whether a turn is running in the thread, without creating a record. */
  busy(userId: string, pool: Pool, threadId: string): boolean {
    return this.threads.get(`${userId}/${pool}/${threadId}`)?.busy ?? false;
  }

  /** A clip is being made for the thread in the background, after its turn ended. */
  makingClip(userId: string, pool: Pool, threadId: string): boolean {
    return (this.opts.clipsMaking?.(userId, pool, threadId).length ?? 0) > 0;
  }

  /** A hosted thread's context now, if its session is open. */
  context(userId: string, pool: Pool, threadId: string): Api.ContextInfo | undefined {
    return this.threads.get(`${userId}/${pool}/${threadId}`)?.context();
  }

  /**
   * Stops and drops every thread of the user (Lock), or of everyone. One that hasn't stopped at `late` is left to
   * end by itself: a Lock doesn't wait for a tool that ignores its stop.
   */
  async close(userId?: string, late?: Promise<void>): Promise<void> {
    const mine = [...this.threads].filter(([k]) => !userId || k.startsWith(`${userId}/`));
    await Promise.all(mine.map(async ([k, t]) => {
      this.threads.delete(k);
      if (!await inTime(t.close(), late)) this.opts.log(`thread ${t.threadId} didn't stop in time for the lock: messages waiting in it weren't stored`);
    }));
  }

  /** Drops one thread's record, after it is forgotten. */
  async forget(userId: string, pool: Pool, threadId: string): Promise<void> {
    const key = `${userId}/${pool}/${threadId}`;
    await this.threads.get(key)?.close(false);
    this.threads.delete(key);
    this.withdrawHeld(userId, pool, threadId);
  }
}

/** Waits for `work`, but no longer than `late`; says whether it ended. */
export async function inTime(work: Promise<unknown>, late?: Promise<void>): Promise<boolean> {
  if (!late) { await work; return true; }
  return Promise.race([work.then(() => true), late.then(() => false)]);
}

/** What to do with the threads the user ticked in Set up from recent work; the user's own message stays short. */
const RECENT_WORK_DIRECTIONS = [
  "The person ticked these threads to set this project up from their recent work. To answer:",
  "1. Store draft Instructions for the project with `threads draft`; they show on Project settings for the person to edit and save.",
  "2. Suggest which of these threads to bring into the project with `threads fold` and their thread ids.",
  "3. Reply with what you drafted and why, ending with a link to Project settings.",
].join("\n");

/**
 * One thread: its Pi session while active, its event stream, and its
 * permission prompts. One turn runs at a time; the person's messages sent
 * meanwhile wait and go together as the next turn, and marked ones (from
 * another thread, or a look) join the running turn as a steer.
 */
export class HostedThread {
  private opened: Opened | undefined;
  /** The thread's image files as the open session's attach extension reads them, for the images a steer names. */
  private attachFiles: AttachTools["files"] | undefined;
  /** A retry's re-resolution, still running, which the next turn waits for. */
  private retrying: Promise<unknown> | undefined;
  private opening: Promise<Opened> | undefined;
  private dispatch: PendingDispatch | undefined;
  /** The event stream its open views read (hosted/stream.ts). */
  private readonly stream: ThreadStream;
  readonly handover = new BrowserHandover();
  /** Its permission requests, live and held (hosted/permissions.ts). */
  private readonly permissionQueue: PermissionQueue;
  /** The person's follow-ups (and a message held for a model): shown as waiting, and Stop gives them back. Each is named by an `id` that stays with it while it waits. */
  private queued: Queued[] = [];
  /** An old action must not name a new item after this thread's live record is recreated. */
  private queueItem(input: PendingText): Queued { return { ...input, id: randomUUID() }; }
  /** Marked messages on their way into a turn (hosted/steering.ts). */
  private readonly steering = new Steering();
  /** The latest model reply of the running turn ended in an error. */
  private failed = false;
  /** The plan whose usage limit ended the latest reply, while no later reply has started. */
  private limitCut: string | undefined;
  /** Plans whose usage limit the person has heard of this turn. */
  private readonly limitNoticed = new Set<string>();
  private idle: NodeJS.Timeout | undefined;
  /** No model could be reached: the queued messages wait, and this asks again until one answers. */
  private held: NodeJS.Timeout | undefined;
  /** The turn's model has no known context window: the queued messages wait for the person to set one (`answerContext`). */
  private contextAsk: Api.ContextAsk | undefined;
  /** What was tried when no model could be reached, while a message waits for one. */
  private offline: Api.Unreached | undefined;
  /** The plan at its usage limit that what waits here waits for (`hold`). */
  private limitedPlan: string | undefined;
  /** A wake that came while nothing could answer: it goes, as a wake, once something can. */
  private heldWake: string | undefined;
  /** Settings changed during a turn: reopen the session once it ends. */
  private stale = false;
  /** The note a turn on the reloaded session starts with, when this turn asked for one (`reload`). */
  private goOn: string | undefined;
  /** This turn is itself a go-on turn: a switch it makes waits for the person, so switches can't chain unattended. */
  private goingOn = false;
  /** Closed by Lock, forgetting or shutdown. */
  closed = false;
  private closing = false;
  busy = false;
  /** Only the current turn was started by a child; a queued user follow-up is its own turn. */
  childWakeTurn = false;
  /** The running or last turn's number, a queued follow-up counting as its own. No two turns of this process share one, so it still tells them apart after the record was dropped and made again. */
  turn = 0;
  /** The last turn here that carried the person's own words; 0 for none. */
  personTurn = 0;
  /** This turn was stopped by the turn tool limits (or two cut-off replies), so its work may be unfinished. */
  toolLimited = false;
  /** The chat request waiting for a model host's GPU now, if one is. */
  private gpuWait: Api.GpuWait | null = null;

  constructor(private readonly o: HostOptions, readonly userId: string, readonly pool: Pool, readonly threadId: string,
    private readonly release: () => void, private readonly host: ThreadHost) {
    this.stream = new ThreadStream((event) => this.o.onEvent?.(this.userId, this.pool, this.threadId, event));
    this.permissionQueue = new PermissionQueue({
      pool, threadId, permissionMs: o.permissionMs,
      emit: (event) => this.emit(event),
      ended: () => { if (!this.busy && !this.asking && !this.stream.size) this.startIdle(); },
      hold: (request) => host.hold(userId, pool, threadId, request),
      settings: () => o.workspace.settings(userId),
      projectFor: (id) => {
        const view = o.memory.openThreadView(userId, pool);
        try { return view.own.projectFor(id); } finally { view.close(); }
      },
    });
    this.startIdle();
  }

  // --- Reactions ---

  /** The user's reactions since the agent's last turn, told to it in the next one (extension `reactions`). */
  private unseenReactions: UserReaction[] = [];

  /**
   * Message n's reactions changed: every open tab hears. `by` is the user's own
   * reaction, which the agent is told of in its next turn; the agent's own (the `react` tool) only
   * publish.
   */
  reacted(n: number, reactions: Api.Reaction[], by?: { emoji: string; on: boolean; onAgentMessage: boolean }): void {
    if (by) {
      this.unseenReactions = this.unseenReactions.filter((r) => !(r.n === n && r.emoji === by.emoji));
      this.unseenReactions.push({ n, ...by });
    }
    this.emit({ type: "reactions", n, reactions });
  }

  // --- The stream ---

  /** Subscribes a stream. Replays what came after `lastEventId`, or starts with `reset` if that's gone. */
  subscribe(client: Client, lastEventId?: string): () => void {
    const liveCall = this.stream.liveCall;
    const hello: ThreadEvent = { type: "hello", busy: this.busy, queued: [...this.queued], permissions: this.permissionQueue.requests,
      making: [...this.making.values(), ...this.o.clipsMaking?.(this.userId, this.pool, this.threadId) ?? []], ...(this.gpuWait ? { gpuWait: this.gpuWait } : {}), ...(this.contextAsk ? { contextAsk: this.contextAsk } : {}), ...(this.opened?.session.isCompacting ? { compacting: true as const } : {}), ...(liveCall ? { liveCall: { ...liveCall.call, ms: liveCall.call.ms + Date.now() - liveCall.at } } : {}),
      ...(this.offline && !this.busy && this.hasHeldInput() ? { offline: this.offline } : {}) };
    this.stream.add(client, hello, lastEventId);
    this.stopIdle();
    return () => {
      this.stream.remove(client);
      if (!this.stream.size && !this.busy) this.startIdle();
    };
  }

  private emit(event: ThreadEvent): void {
    // A turn that ended without ending a call (stopped mid-call, say) leaves no placeholder behind.
    if (event.type === "turn_end") for (const id of [...this.making.keys()]) { this.making.delete(id); this.emit({ type: "made", toolCallId: id }); }
    if (event.type === "turn_end" && this.gpuWait) { this.gpuWait = null; this.emit({ type: "gpu_wait", wait: null }); }
    if (event.type === "turn_end" && this.stream.liveCall) this.stream.liveCallChanged(null);
    this.stream.publish(event);
  }

  /**
   * Follows the agent's message still being written: its text so far, its tone
   * notes, and a wait for more. Undefined when nothing is being written.
   */
  following(): ReturnType<ThreadStream["following"]> {
    // Its tone notes, added to as they are found (in memory only): the reply's own list, taken while it is written.
    return this.stream.following(this.opened?.tones.live ?? [], () => this.closed);
  }

  // --- Turns ---

  /** Selection is held only in memory, and never enters stored messages. */
  private recentWorkSource: string | undefined;
  private recentWorkIds: string[] | undefined;
  private dropRecentWork(): void { this.recentWorkIds = this.recentWorkSource = undefined; }

  /** The threads whose artifacts this one may list and add versions to: itself, and its project's chat and threads. */
  private artifactThreads(view: PoolView): string[] {
    return [...new Set([this.threadId, ...view.own.projectThreads(this.threadId)])];
  }

  private recentWork(view: PoolView): string | undefined {
    if (!this.recentWorkIds) return undefined;
    const local = this.o.models.callContext(this.userId, this.pool, this.threadId).localOnly;
    const zone = zoneOf(this.o.users.get(this.userId)?.profile ?? {});
    const work = this.recentWorkIds.map(id => {
      const row = view.own.getThread(id);
      if (!row || !recentWorkAllowed(row, this.o.models.callContext(this.userId, this.pool, id).localOnly, local)) throw new Error("selected work is no longer readable by this project");
      return `[t:${id}]\n${view.own.latestEntries(id, WELCOME_LIMITS.entries).map((e) => formatEntry(e, zone)).join("\n\n")}`;
    }).join("\n\n").slice(0, WELCOME_LIMITS.chars);
    const keepsSource = this.recentWorkIds.length === 1 && this.recentWorkIds[0] === this.recentWorkSource;
    const directions = keepsSource
      ? "Continue from this thread, which stays in place. Store draft Instructions with `threads draft`, then reply ending with a link to Project settings."
      : RECENT_WORK_DIRECTIONS;
    return `${directions}\n\n${work}`;
  }

  /**
   * Starts a turn, or, while one runs, queues the person's message as a
   * follow-up; a marked message joins the running turn as a steer, after its
   * current tool call. `queued` is true when the message waits for a later
   * turn (behind the running one, or for a model to answer), false when it
   * started a turn or joined the running one. Throws, with the reason, if
   * the session can't open. Only a child's parent sends with `fromParent`,
   * in a project another of its threads with `fromThread`, only the
   * watcher with `watching`, and only a wake-up with `wakeup` (its mark);
   * anyone else's text can't carry the line that marks it. `keep`: an answer
   * that can't be given again, so one that can't start a turn stays in the thread.
   */
  async send(text: string, opts: { answer?: number; keep?: true; fromParent?: string; fromThread?: string; watching?: boolean; wakeup?: string; routine?: string; recentThreadIds?: string[]; recentWorkSource?: string; generated?: true } = {}): Promise<{ queued: boolean }> {
    if (!text.trim()) throw new Error("the message is empty");
    if (opts.answer !== undefined) {
      // A card answered while the agent still writes joins the running turn, as Steer now does: Pi takes it after the
      // current tool call or reply, and a Stop keeps it in the thread rather than handing it back to the composer.
      if (!this.busy) return this.post({ text: `${answerMark(opts.answer)}${text}`, generated: true }, false, opts.keep);
      await this.steerAttached(`${answerMark(opts.answer)}${text}`, true);
      return { queued: false };
    }
    if (ANSWER.test(text)) throw new MarkedText("a message can’t start with [Answer to q:");
    if (FROM_PARENT.test(text)) throw new MarkedText("a message can't start with a [From t:…] line");
    if (WATCHING.test(text)) throw new MarkedText("a message can't start with a [Watching threads] line");
    if (WAKEUP.test(text)) throw new MarkedText("a message can't start with a [Wake-up, …] line");
    if (ROUTINE.test(text)) throw new MarkedText("a message can’t start with a [Routine, …] line");
    if (!opts.fromParent && !opts.fromThread && !opts.watching && !opts.wakeup && !opts.routine) {
      const view = this.o.memory.openThreadView(this.userId, this.pool);
      try { if (view.own.closeQuestion(this.threadId, "words")) this.o.threads?.questionsChanged?.(this.userId, this.pool, this.threadId); } finally { view.close(); }
    }
    const input: PendingText = { text, generated: opts.generated };
    if (opts.recentThreadIds) {
      if (this.working || this.recentWorkIds) throw new Busy("recent work needs an idle project chat");
      this.recentWorkIds = opts.recentThreadIds;
      this.recentWorkSource = opts.recentWorkSource;
      try { return await this.post(input); } catch (err) { this.dropRecentWork(); throw err; }
    }
    const mark = opts.routine ?? opts.wakeup ?? (opts.watching ? WATCHING_MARK : undefined);
    if (mark) return this.post({ text: `${mark}${text}` }, true, true);
    const from = opts.fromParent ?? opts.fromThread;
    return from ? this.post({ text: `${fromParent(from)}${text}` }, true) : this.post(input);
  }

  /** The card a question tool just opened, as the messages page will show it, so the live card can be answered at once (a root step's with its kept password, as the card route gives it). */
  private questionState(n: unknown, root: Api.RootStep | undefined): Api.QuestionState | undefined {
    if (typeof n !== "number") return undefined;
    const view = this.o.memory.openThreadView(this.userId, this.pool);
    let q: Api.QuestionState | undefined;
    try { q = view.own.questions(this.threadId).find((x) => x.n === n); } catch { return undefined; } finally { view.close(); }
    if (!q || q.closed) return q;
    const kept = root && root.secret === undefined ? this.o.workspace.passwordKept(this.userId, root.machine) : undefined;
    return kept ? { ...q, kept } : q;
  }

  /**
   * The text as it goes to the session, its marks already checked. `marked`: from another thread or a look. `own`: from
   * lyricad itself, or can't be given again, so nobody sends it again, and one that can't start a turn is kept in the stored thread.
   */
  private async post(input: PendingText, marked = false, own = false): Promise<{ queued: boolean }> {
    const { text } = input;
    if (this.busy) {
      if (marked) {
        await this.steerAttached(text);
        return { queued: false };
      }
      this.queued.push(this.queueItem(input));
      this.emit({ type: "queue", queued: [...this.queued] });
      return { queued: true };
    }
    const steer: Steer | undefined = marked ? { text, handed: false, prompt: false } : undefined;
    if (steer) this.steering.add(steer);
    try {
      return await this.start(marked ? undefined : input);
    } catch (err) {
      // The sender is told it failed.
      if (own) {
        if (!steer) this.unsent = input;
        this.keep();
      }
      else if (steer) this.steering.remove(steer);
      throw err;
    }
  }

  /**
   * Starts a turn with the person's text: their messages already waiting (held while no model could be reached, say)
   * first, then `input`; with neither, the first marked message waiting. `alone` leaves what waits for the turn after.
   * One that can't start puts back what it took from the queue; `input` is its sender's to send again.
   */
  private async start(input?: PendingText, alone = false): Promise<{ queued: boolean }> {
    const waited = alone ? [] : this.queued.splice(0);
    const text = joinPending([...waited, ...(input ? [input] : [])]);
    const steer = text ? undefined : this.steering.first();
    const first = text ?? steer;
    if (!first) return { queued: false };
    if (steer) steer.prompt = true;
    this.unhold();
    this.dropContextAsk();
    this.begin();
    this.unsent = steer ? { text: steer.text, steer } : text;
    try {
      await this.open();
    } catch (err) {
      const stopped = this.aborted;
      this.takeBack();
      this.end();
      if (err instanceof Offline && !stopped) {
        this.hold(text, err);
        // A view that opened meanwhile shows Stop until this.
        this.emit({ type: "turn_end", aborted: false });
        return { queued: true };
      }
      if (waited.length) {
        this.queued.unshift(...waited);
        this.emit({ type: "queue", queued: [...this.queued] });
      }
      const message = plainError(refusal(err));
      this.emit({ type: "error", message });
      throw new Error(message);
    }
    if (waited.length) this.emit({ type: "queue", queued: [...this.queued] });
    // Every open view shows the message that starts the turn; `rewound` has already shown one sent again.
    if (input && !alone && input.text !== OPENING) this.emit({ type: "received", text: input.text });
    // Text given here is the person's (held or unmarked); a turn started from steering isn't.
    void this.run(first.text, { person: !steer });
    return { queued: false };
  }

  /**
   * The person moves a waiting follow-up into the running turn: Pi takes it
   * after the current tool call, or after the reply being written, as it
   * takes a marked message. False when no turn is running to take it, or
   * the follow-up at `index` is no longer the one `id` names (sent, or the
   * queue moved since the page read it); the text steered is the one the
   * queue holds there, not the page's.
   */
  async steerQueued(index: number, id: string): Promise<boolean> {
    const item = this.queued[index];
    if (!item || item.id !== id || !this.busy || !this.opened) return false;
    this.queued.splice(index, 1);
    this.emit({ type: "queue", queued: [...this.queued], steered: true });
    await this.steerAttached(item.text, true);
    return true;
  }

  /**
   * The person edits a waiting follow-up in place: the new text takes the old
   * one's place in the queue, and how it goes (as the next message when the
   * turn ends, or into the running turn through Steer now) is untouched.
   * False when the follow-up at `index` is no longer the one `id` names — it
   * went, was steered, or another took its place — and nothing changes: two
   * identical texts are never confused for one another.
   */
  editQueued(index: number, id: string, text: string): boolean {
    const item = this.queued[index];
    if (!item || item.id !== id) return false;
    this.queued[index] = { ...item, text };
    this.emit({ type: "queue", queued: [...this.queued] });
    return true;
  }

  /** Only a follow-up still in the person's queue can be deleted. Its index may have changed. */
  deleteQueued(id: string): boolean {
    const index = this.queued.findIndex((item) => item.id === id && !item.generated);
    if (index < 0) return false;
    this.queued.splice(index, 1);
    if (!this.hasHeldInput()) { this.unhold(); this.waitsForPlan(undefined); }
    // The set-up message it was picked for may be the one deleted.
    if (!this.queued.length && !this.busy) this.dropRecentWork();
    this.emit({ type: "queue", queued: [...this.queued], deleted: true });
    return true;
  }

  /**
   * A steer with the images it names on lines of their own: Pi's steers skip the input event, so lyricad reads them
   * here, as attach.ts reads a prompt's, through the thread's own files. It is among those waiting meanwhile, so
   * whatever ends the turn finds it: the next turn may start with it (the attach extension reads its images then),
   * and Stop keeps it in the stored thread.
   */
  private steerAttached(text: string, person?: true): Promise<unknown> {
    const s: Steer = { text, handed: false, prompt: false, reading: true, ...(person && { person }) };
    this.steering.add(s);
    return this.steering.inOrder(async () => {
      let images: ImageContent[] = [], opened: Opened | undefined;
      // Another session may have another model, one that sees or doesn't: read for the one it goes to.
      while (this.opened && this.opened !== opened && this.steering.has(s)) {
        opened = this.opened;
        images = this.attachFiles ? await attachImages(this.attachFiles, opened.session.model, text) : [];
      }
      s.reading = undefined;
      if (images.length) s.images = images;
      // With no session open, it goes at the next turn's start (`handWaiting`).
      if (this.busy && this.opened && !s.prompt && this.steering.has(s)) this.steering.hand(this.opened, s);
    });
  }

  /** Pi took a user message: a marked one shows in the views now. */
  private took(text: string): void {
    if (this.steering.took(text)) this.emit({ type: "received", text });
  }

  /**
   * Messages no turn will take (it was stopped or failed, or the thread is
   * closing), the marked ones and the one a turn was to start with: appended to the stored thread
   * after what Pi stored, as the user messages they would have been, and
   * shown. The open session lacks them, so the next turn opens a fresh one.
   */
  private keep(): void {
    const opened = this.opened;
    const first = this.takeBack();
    this.steering.untake(opened);
    const kept = [...(first ? [first] : []), ...this.steering.takeAll()];
    if (!kept.length) return;
    try {
      const view = this.o.memory.openThreadView(this.userId, this.pool);
      try {
        if (!view.own.getThread(this.threadId)) return;
        if (opened && !this.holdingDispatch()) syncEntries(opened.session.sessionManager, view.own, this.threadId);
        for (const s of kept) appendUserMessage(view.own, this.threadId, s.text);
      } finally {
        view.close();
      }
    } catch (err) {
      this.o.log(`keeping ${kept.length} message(s) in a ${this.pool} thread failed: ${(err as Error).name}`);
      return;
    }
    for (const s of kept) this.emit({ type: "received", text: s.text, stored: true });
    if (this.busy) this.stale = true;
    else this.dispose();
  }

  // The thread is held (`busy`) for one stretch at a time: a turn, from opening its session through the turns queued behind
  // it, a compaction, a rewind or an image retry. Each begins with `begin` and ends with `end`, so a Stop counts for
  // the stretch it came in and no other, and `settled` waits for any of them. One that wasn't a turn then sends what
  // came meanwhile (`sendWaiting`), as a turn does itself.

  private freed: Promise<void> = Promise.resolve();
  private free = (): void => {};

  private begin(): void {
    this.busy = true;
    this.aborted = false;
    this.unsent = undefined;
    this.stopIdle();
    this.freed = new Promise((resolve) => { this.free = resolve; });
  }

  private end(): void {
    this.busy = false;
    this.aborted = false;
    this.startIdle();
    this.free();
  }

  /** Resolves when nothing holds the thread: its turn and the messages queued behind it, or a compaction, a rewind or an image retry, are done. */
  async settled(): Promise<void> { while (this.busy) await this.freed; }

  /** The message a turn starts with, until Pi takes it: whatever ends the turn before then keeps it or puts it back. */
  private unsent: (PendingText & { steer?: Steer }) | undefined;

  /** The turn's first message if nothing took it. A marked one goes back among those waiting instead. */
  private takeBack(): PendingText | undefined {
    const first = this.unsent;
    this.unsent = undefined;
    if (!first?.steer) return first;
    first.steer.prompt = false;
    return undefined;
  }

  /** Waiting for an answer to a permission request, a held one included. */
  get waiting(): boolean { return this.permissionQueue.waiting; }

  /** A request waits inside a turn: the record and its session stay. A held one keeps neither. */
  private get asking(): boolean { return this.permissionQueue.asking; }

  /** Whether the request is held past its turn. */
  isHeld(requestId: string): boolean { return this.permissionQueue.isHeld(requestId); }

  /** Shows a held request here (`ThreadHost.hold`), or takes over one already shown, with what settles it now. */
  markHeld(request: PermissionRequest, done: Done): void { this.permissionQueue.markHeld(request, done); }

  /** Answers to held requests the agent hasn't been told yet, each with the thread whose grant its yes left. */
  private answers: { note: string; grant?: string }[] = [];
  /** The answers the running turn was told: their grants end with it, and they wait again if nothing could answer. */
  private answering: { note: string; grant?: string }[] = [];

  /**
   * The person answered a held request: the agent hears it as a wake, now, or
   * after the turn running. A yes's grant (`grant`, the thread it is for)
   * lasts only for the turn that tells the agent, or, for a subagent that turn
   * continued in the background, until the subagent ends: used or not, it ends with it, and
   * Stop or an answer the agent is never told takes it too.
   */
  async resume(note: string, grant?: string): Promise<void> {
    if (this.closed) { if (grant) this.clearGrant(grant); return; }
    this.answers.push({ note, ...(grant ? { grant } : {}) });
    await this.tellAnswers();
  }

  private async tellAnswers(): Promise<void> {
    if (this.busy || this.closed || !this.answers.length) return;
    try { await this.wakeChild(""); }
    catch (err) { this.dropAnswers(); throw err; }
  }

  /** The answers waiting go with the turn that starts now, whatever started it. */
  private takeAnswers(): string {
    this.answering.push(...this.answers.splice(0));
    return this.answering.map((a) => a.note).join("\n\n");
  }

  /** The grants the running turn was told of end with it. One for a subagent still at work stays with the subagent, unless the turn was stopped. */
  private endGrants(stopped = false): void {
    for (const { grant } of this.answering.splice(0)) {
      if (grant && (stopped || !this.host.lend(this.userId, this.pool, grant, this.threadId))) this.clearGrant(grant);
    }
  }

  /** Answers the agent won't be told, and their grants, go. */
  private dropAnswers(): void { for (const a of this.answers.splice(0)) if (a.grant) this.clearGrant(a.grant); }

  private clearGrant(thread: string): void {
    try { this.o.workspace.settings(this.userId).clearGrant(thread); } catch { /* locked: nothing to use it either */ }
  }
  get permissions(): PermissionRequest[] { return this.permissionQueue.requests; }

  /** A turn runs, or a message waits: for a model to answer, or for the context window question. Neither is stored yet. */
  get working(): boolean { return this.busy || this.hasHeldInput(); }

  /**
   * Child notices are already delivered; wake once without inventing a user message.
   * With `note`, a wake of another kind (a job's end, a message saved while no slot was free): not a child-woken turn.
   * An empty one is for answers to held requests alone, which every turn takes with it.
   */
  async wakeChild(note?: string): Promise<void> {
    if (this.busy || this.closed) return;
    this.begin();
    try { await this.open(); }
    catch (err) { this.end(); throw err; }
    void this.run(CHILD_WAKE, { childWake: note === undefined, wake: note ?? CHILD_WAKE_NOTE });
  }

  private readonly parentReplies: string[] = [];

  /** A reply from a parent woken by this child is saved, never steered or run. */
  appendParent(text: string, parent: string): void {
    this.parentReplies.push(`${fromParent(parent)}${text}`);
    if (!this.busy) this.keepParentReplies();
  }

  private keepParentReplies(): void {
    if (!this.parentReplies.length) return;
    const view = this.o.memory.openThreadView(this.userId, this.pool);
    try {
      if (!view.own.getThread(this.threadId)) { this.parentReplies.length = 0; return; }
      if (this.opened) syncEntries(this.opened.session.sessionManager, view.own, this.threadId);
      for (const text of this.parentReplies.splice(0)) {
        appendUserMessage(view.own, this.threadId, text);
        this.emit({ type: "received", text, stored: true });
      }
      this.dispose();
    } finally { view.close(); }
  }

  private savedRoute(): string {
    const models = this.o.models;
    return models.conversationRoute(models.callContext(this.userId, this.pool, this.threadId));
  }

  private holdingDispatch(): boolean { return !!this.dispatch && !this.dispatch.accepted; }

  private superseded(d: PendingDispatch): boolean {
    return d.superseded ||= !d.accepted && !this.aborted && !this.closed && this.savedRoute() !== d.route;
  }

  /** Publish exactly the attempt that will run (or whose ordinary error ends the turn). */
  private acceptDispatch(d: PendingDispatch, opened: Opened): void {
    if (d.accepted) return;
    d.accepted = true;
    d.record?.();
    const reactions = d.reactions;
    if (reactions) this.unseenReactions = this.unseenReactions.filter(r => !reactions.includes(r));
    syncEntries(opened.session.sessionManager, opened.view.own, this.threadId);
    for (const e of d.events.splice(0)) this.forward(e);
  }

  private beforeDispatch(): void {
    const d = this.dispatch;
    if (!d || d.accepted || !this.opened) return;
    if (this.aborted) {
      // Stopped before Pi had a request to abort: the turn ends here, its message stored.
      void this.opened.session.abort().catch(() => {});
      throw new Error("The turn was stopped before dispatch");
    }
    if (this.superseded(d)) {
      // Stop Pi's internal retry and continuation lifecycle for this attempt. Its entries and events are still private to it.
      void this.opened.session.abort().catch(() => {});
      throw new Error("The saved conversation model changed before dispatch");
    }
    this.acceptDispatch(d, this.opened);
  }

  /** The user's endpoints or models have changed since the session opened, which holds them as they were. */
  private outdated(): boolean {
    return !!this.opened && this.opened.runtimeKey !== runtimeKey(this.o.models, this.o.models.callContext(this.userId, this.pool, this.threadId));
  }

  private discardDispatch(): void {
    // The discarded session may already have drained its steering queue. Nothing took those messages yet.
    this.steering.unhand();
    this.dispose();
  }

  /** Retry an unsent turn on a fresh session, including the new model's prompt and tools. */
  private async promptTurn(next: string, wake: string | undefined, answers: string): Promise<Opened | undefined> {
    let started = false;
    while (!this.closed && !this.aborted) {
      if (this.stale || this.outdated()) this.discardDispatch();
      const d: PendingDispatch = this.dispatch = { route: this.savedRoute(), events: [] };
      let prompted = false;
      try {
        const opened = await this.open();
        await this.retrying;
        if (this.superseded(d)) continue;
        await opened.prepare({ deferRecord: record => { if (d.accepted) record(); else d.record = record; } });
        if (this.superseded(d)) continue;
        if (this.closed || this.aborted) return;
        // Marked messages that came while no session was open: Pi takes them after this turn's first message.
        this.steering.handWaiting(opened);
        if (!started) {
          this.emit({ type: "turn_start" });
          this.waitsForPlan(undefined);
          this.offline = undefined;
          this.limitNoticed.clear();
          this.limitCut = undefined;
          this.toolLimited = false;
          started = true;
        }
        // A compaction belongs to the turn that asked for it, even one that failed.
        opened.meter.pending = undefined;
        this.failed = false;
        prompted = true;
        // On restart, Pi may have stored prompt metadata after this still-unanswered opening.
        const last = next === OPENING ? opened.session.messages.findLast(m => m.role === "user" || m.role === "assistant") : undefined;
        const note = [wake, answers].filter(Boolean).join("\n\n");
        const woken = wake !== undefined;
        if (note) await opened.session.sendCustomMessage({ customType: CHILD_WAKE, content: note, display: false }, { triggerTurn: woken });
        if (!woken && last?.role === "user" && textOf(last.content) === OPENING) { this.unsent = undefined; await this.answerOpening(opened.session); }
        else if (!woken) await opened.session.prompt(next);
        if (this.superseded(d)) continue;
        if (!this.closed && this.opened === opened) this.acceptDispatch(d, opened);
        return opened;
      } catch (err) {
        if (this.closed || this.aborted) return;
        if (this.superseded(d)) continue;
        if (prompted && this.opened) this.acceptDispatch(d, this.opened);
        throw err;
      } finally {
        this.dispatch = undefined;
        if (!d.superseded && prompted && wake === undefined && next !== OPENING) this.dropRecentWork();
        if (d.superseded) this.discardDispatch();
      }
    }
  }

  private async run(text: string, opts: { childWake?: boolean; wake?: string; person?: boolean } = {}): Promise<void> {
    let aborted = false;
    // Whether the person's own text is part of this turn: a child's wake or a marked message isn't.
    let theirs = !!opts.person;
    let person = theirs;
    let childWake = !!opts.childWake, wake = opts.wake;
    this.o.onTurn?.(this.userId, this.pool, this.threadId, true, theirs);
    try {
      for (let next: string | undefined = text; next !== undefined;) {
        this.childWakeTurn = childWake;
        this.turn = ++turnCount;
        if (person) this.personTurn = this.turn;
        person = false;
        let opened: Opened | undefined;
        try {
          opened = await this.promptTurn(next, wake, this.takeAnswers());
        } catch (err) {
          if (!(err instanceof Offline) && !(err instanceof PlanWaiting) && !(err instanceof ContextUnknown)) throw err;
          // Nothing is stored yet: the messages wait, and go once a model answers again. Marked ones wait apart.
          const first = this.takeBack();
          // A wake (a child's notices, a job's end, a wake-up) isn't a message: it is kept apart and goes as a wake.
          if (wake) this.heldWake = wake;
          // Nor is the person's answer to a held request: it waits with its grant, and the next turn takes it.
          this.answers.unshift(...this.answering.splice(0));
          this.hold(joinPending([...(first ? [first] : []), ...this.queued.splice(0)]), err);
          if (err instanceof PlanWaiting) this.planWaiting(err.endpointId, err.until);
          // A view that opened meanwhile shows Stop until this.
          this.emit({ type: "turn_end", aborted: false });
          break;
        }
        aborted = this.aborted;
        this.heldWake = undefined;
        childWake = false;
        wake = undefined;
        // A yes the agent was told in this turn lasts only for it, and for a subagent it continued or can continue later.
        this.endGrants(aborted);
        this.host.endUnusedLent(this.userId, this.pool, this.threadId);
        // None opened: it was stopped before anything was sent.
        if (opened) {
          await this.afterTurn(opened, aborted);
          // Stopped while it compacted: what waits doesn't start.
          aborted = this.aborted;
          // What the turn didn't take goes next, or, if it was stopped or failed, is kept in the stored thread.
          this.steering.untake(opened);
        }
        if (aborted || this.failed || this.closing) this.keep();
        this.emit({ type: "turn_end", aborted });
        if (this.limitCut && !aborted) this.resumeAfterLimit(this.limitCut);
        this.limitCut = undefined;
        this.aborted = false;
        if (opened) void this.maybeTitle(opened);
        if (this.stale) this.dispose();
        this.keepParentReplies();
        if (this.closing) break;
        const nxt = this.next();
        if (nxt.person) theirs = person = true;
        next = nxt.text;
        this.goingOn = next === undefined && !!this.goOn && !aborted && !this.failed;
        if (this.goingOn) { wake = this.goOn; next = CHILD_WAKE; }
        this.goOn = undefined;
        // Answers to held requests that came during the turn go next, unless the person stopped it.
        if (aborted) this.dropAnswers();
        else if (next === undefined && this.answers.length) {
          wake = "";
          next = CHILD_WAKE;
        }
      }
    } catch (err) {
      this.emit({ type: "error", message: plainError(refusal(err)) });
      // The person's message the turn never took waits with their follow-ups, for their next message or a change of settings.
      const first = this.takeBack();
      if (first) {
        this.queued.unshift(this.queueItem(first));
        this.emit({ type: "queue", queued: [...this.queued] });
      }
      this.keep();
      this.emit({ type: "turn_end", aborted });
    } finally {
      this.end();
      this.childWakeTurn = false;
      this.goingOn = false;
      this.keepParentReplies();
      // A session that lacks what keep stored: the next turn opens afresh.
      if (this.stale) this.dispose();
      // Shutdown, Lock or forgetting closes it: a child keeps its record of working, so a restart tells its parent.
      if (!this.closing) this.o.onTurn?.(this.userId, this.pool, this.threadId, false, theirs);
      // A turn that failed or couldn't start takes the grants it was told of; answers that came as it ended go now.
      this.endGrants(aborted);
      if (this.closing) this.dropAnswers();
      else if (this.answers.length && !this.held && !this.contextAsk) queueMicrotask(() => { this.tellAnswers().catch(() => {}); });
    }
  }

  private aborted = false;

  /** The next turn's message and whether it is the person's own text: their follow-ups together, else the first marked message waiting. */
  private next(): Partial<PendingText> & { person: boolean } {
    if (this.queued.length) {
      const input = joinPending(this.queued.splice(0));
      this.unsent = input;
      this.emit({ type: "queue", queued: [] });
      return { ...input, person: true };
    }
    const s = this.steering.first();
    this.unsent = s && { text: s.text, steer: s };
    if (!s) return { person: false };
    s.prompt = true;
    return { text: s.text, person: !!s.person };
  }

  /**
   * Nothing can answer now: the person's text waits in the queue (marked
   * messages wait apart, a wake waits as `heldWake`) and goes in one turn once
   * a model can. Offline is told once and asks the machines again every
   * HEALTH_MS (resolveLive); a plan at its usage limit says so once and waits
   * for its reset. Stop, or a new message (which goes with it), ends the wait.
   */
  private hold(input: PendingText | undefined, err: Offline | PlanWaiting | ContextUnknown): void {
    if (input) this.queued.unshift(this.queueItem(input));
    this.emit({ type: "queue", queued: [...this.queued] });
    this.waitsForPlan(err instanceof PlanWaiting ? err.endpointId : undefined);
    this.offline = err instanceof Offline ? { task: err.task, tried: err.tried } : undefined;
    if (err instanceof ContextUnknown) {
      // No retry: nothing changes until the person sets the window (or sends again, which asks again).
      this.contextAsk = { offeringId: err.offeringId, model: err.model, canSet: err.canSet };
      this.emit({ type: "context_unknown", ask: this.contextAsk });
      return;
    }
    if (err instanceof Offline) {
      this.emit({ type: "offline", ...this.offline! });
      return this.waitForModel();
    }
    if (!this.limitNoticed.has(err.endpointId)) {
      this.limitNoticed.add(err.endpointId);
      this.emit({ type: "notice", text: this.limitNotice(err.endpointId), status: "limit" });
    }
    this.waitForModel(Math.max(0, err.until - Date.now()) + 60_000);
  }

  /** Whether what waits here waits for a plan's usage limit to reset: the thread's settings say so (plan-waits.ts), so its views read them again. */
  private waitsForPlan(endpointId: string | undefined): void {
    if (this.limitedPlan === endpointId) return;
    this.limitedPlan = endpointId;
    this.emit({ type: "settings" });
  }

  get planWaits(): boolean { return this.limitedPlan !== undefined; }

  /** The plan it waits for was cleared or passed over: what waits goes now. */
  planOver(): void { if (this.planWaits && !this.busy && this.hasHeldInput()) this.waitForModel(0); }

  private hasHeldInput(): boolean {
    return this.queued.length > 0 || this.steering.size > 0 || this.heldWake !== undefined || this.answers.length > 0;
  }

  /** What waits goes now: the messages in one turn, or a held wake or the answers to held requests alone as a wake. */
  private async sendHeld(): Promise<void> {
    // A paused or hidden project starts nothing: they wait on.
    if (this.o.paused?.(this.userId, this.pool, this.threadId)) return this.waitForModel();
    const wake = this.heldWake;
    this.heldWake = undefined;
    if (this.queued.length || this.steering.size) await this.start();
    else await this.wakeChild(wake ?? "");
  }

  /**
   * After a stretch that wasn't a turn: a /compact asked meanwhile runs, then what came meanwhile goes, the person's
   * messages together as one turn, else a marked message, else the answers to held requests. A marked message is kept in
   * the stored thread instead if the stretch was stopped or no turn can start; the person's go back to waiting.
   */
  private async sendWaiting(stopped: boolean): Promise<void> {
    // A turn has started meanwhile: it sends them as it ends.
    if (this.busy && !this.closing) return;
    if (this.closing) this.keep();
    this.keepParentReplies();
    if (this.closing) return;
    this.steering.untake(this.opened);
    if (stopped) this.keep();
    const asked = this.compactAsked;
    // It sends what waits itself, and says its own failure.
    if (asked) return void await this.compact(asked.notes).catch(() => {});
    try {
      if (this.hasHeldInput()) await this.sendHeld();
    } catch { this.keep(); }
  }

  private waitForModel(ms = this.o.offlineRetryMs ?? HEALTH_MS): void {
    this.unhold();
    this.held = setTimeout(() => {
      this.held = undefined;
      const waiting = () => !this.closed && !this.busy && this.hasHeldInput();
      if (!waiting()) return;
      const send = () => { if (waiting()) this.sendHeld().catch(() => this.keep()); };
      // Anything but Offline (the list was changed to one that can't work, say) is said by the turn itself.
      this.o.models.resolveLive("chat", this.o.models.callContext(this.userId, this.pool, this.threadId))
        .then(send, (err) => {
          if (!(err instanceof Offline)) return send();
          if (waiting()) this.waitForModel();
        });
    // Node's timer fires at once past 24.8 days, which a monthly limit can be: a longer wait asks again each day.
    }, Math.min(ms, 86_400_000));
    this.held.unref();
  }

  /** The context window question a turn is waiting on, if one is. */
  get contextQuestion(): Api.ContextAsk | undefined { return this.contextAsk; }

  /**
   * The person answered the context window question: with the window now set
   * (`tokens`), the waiting messages go; with Not now, they keep waiting (the
   * question stays, dismissed, so the thread still says why) and go with the
   * next message, which asks again if the window is still unknown.
   */
  answerContext(tokens?: number): void {
    if (!this.contextAsk) return;
    if (tokens === undefined) {
      this.contextAsk = { ...this.contextAsk, dismissed: true };
      this.emit({ type: "context_unknown", ask: this.contextAsk });
      return;
    }
    this.contextAsk = undefined;
    this.emit({ type: "context_unknown", answered: tokens });
    if (!this.busy && !this.closed && this.hasHeldInput()) void this.sendHeld().catch(() => this.keep());
  }

  private dropContextAsk(): void {
    if (!this.contextAsk) return;
    this.contextAsk = undefined;
    this.emit({ type: "context_unknown" });
  }

  private unhold(): void {
    if (this.held) clearTimeout(this.held);
    this.held = undefined;
  }

  /** The thread's context now, from its open session. */
  context(): Api.ContextInfo | undefined {
    return this.opened?.meter.report();
  }

  /**
   * After a turn: its counts and times go on the call record (never text, so
   * a "Do not log" thread records them too), a compaction the agent asked for runs
   * unless the turn was stopped, and the stream gets the context as it now stands.
   */
  private async afterTurn(opened: Opened, aborted: boolean): Promise<void> {
    const pace = opened.meter.takePace();
    if (pace) this.o.models.recordPace(this.userId, this.threadId, pace, "chat", this.pool);
    // The agent's own compaction wins over the person's /compact asked during the turn: either way the thread compacts once.
    const asked = opened.meter.pending ?? this.compactAsked;
    opened.meter.pending = undefined;
    this.compactAsked = undefined;
    // Stop means stop: a stopped turn's compaction is dropped.
    if (asked && !aborted) await this.compactNow(opened, asked);
    const context = opened.meter.report();
    if (context) this.emit({ type: "context", context });
  }

  /** Runs a compaction: with the agent's summary, session_before_compact hands it to Pi; without, Pi writes one with the notes. */
  private async compactNow(opened: Opened, asked: { summary?: string; notes?: string }): Promise<boolean> {
    opened.meter.running = asked;
    try {
      await opened.session.compact(asked.summary ? undefined : asked.notes || undefined);
      return true;
    } catch (err) {
      const why = (err as Error).message;
      // Pi keeps the newest quarter of the window: a short conversation has nothing older to summarise.
      this.emit({ type: "error", message: /nothing to compact/i.test(why) ? "Nothing to compact yet: the whole conversation still fits in what a compaction keeps." : `The thread couldn't compact: ${plainError(why)}` });
      return false;
    } finally {
      opened.meter.running = undefined;
    }
  }

  /** A compaction asked for is running (`compactNow`): its failure is shown, but the turn it follows did its work. */
  get compacting(): boolean { return !!this.opened?.meter.running; }

  /** The person's /compact while a turn runs: it compacts when the turn ends. */
  private compactAsked: { notes: string } | undefined;

  /**
   * The person's `/compact`: Pi's compaction with the thread's chat model, `notes` (what the summary must keep) as its
   * instructions. Idle, it runs now, holding the turn so nothing starts meanwhile; while a turn runs, it waits for the
   * turn's end, as the agent's does. A stopped turn drops it.
   */
  async compact(notes: string): Promise<{ queued: boolean }> {
    if (this.busy) {
      this.compactAsked = { notes: notes.trim() };
      return { queued: true };
    }
    this.begin();
    let failed: Error | undefined, stopped = false;
    try {
      let opened: Opened;
      do {
        // Settings changed since the session opened, or while it did (local-only, or the models): the summary goes by the ones now.
        if (this.stale || this.outdated()) this.dispose();
        opened = await this.open();
        // The model that would answer now, as a turn picks it: the first may be away.
        await opened.prepare({ forCompaction: true });
      } while (this.stale && !this.aborted);
      // A failure shows in the thread's error line (compactNow), so the request itself succeeds.
      if (!this.aborted) await this.compactNow(opened, { notes: notes.trim() });
      const context = opened.meter.report();
      if (context) this.emit({ type: "context", context });
    } catch (err) {
      failed = new Error(plainError(refusal(err)));
    } finally {
      // Another /compact asked meanwhile is this one.
      this.compactAsked = undefined;
      stopped = this.aborted;
      // A view that opened meanwhile shows Stop until this.
      this.emit({ type: "turn_end", aborted: stopped });
      this.end();
    }
    await this.sendWaiting(stopped);
    if (failed) throw failed;
    return { queued: false };
  }

  /**
   * Changes the stored thread while holding its turn, so nothing runs
   * meanwhile: the session closes first, so the next turn loads what is
   * left. `change` returns the first entry number it removed. Then `then` is
   * sent, if given. Throws while a turn runs.
   */
  async rewind(change: () => Promise<number>, then?: string): Promise<void> {
    if (this.busy) throw new Busy("a turn is running: stop it or wait for it to end");
    this.begin();
    let from: number | undefined, failed: unknown, stopped = false, resend = false;
    try {
      this.dispose();
      from = await change();
      resend = then !== undefined && !this.aborted;
    } catch (err) {
      failed = err;
    } finally {
      stopped = this.aborted;
      // A view that opened meanwhile shows Stop until this, or until the end of the turn that follows.
      if (!resend) this.emit({ type: "turn_end", aborted: stopped });
      this.end();
    }
    if (from === undefined) {
      // Nothing was changed, so what came meanwhile goes as it would have.
      await this.sendWaiting(stopped);
      throw failed;
    }
    this.emit({ type: "rewound", from, ...(resend ? { resend: then! } : {}) });
    if (then === undefined) return this.sendWaiting(stopped);
    try {
      // Messages sent meanwhile go after what replaces the removed turns.
      if (resend) { await this.start({ text: then }, true); return; }
    } catch (err) {
      this.unsent = { text: then };
      this.keep();
      this.emit({ type: "turn_end", aborted: false });
      throw err;
    }
    // Stopped: it stays in the thread, unanswered, in place of what was removed.
    this.unsent = { text: then };
    await this.sendWaiting(stopped);
  }

  /**
   * Within `rewind`'s change: marked messages from `threads` (child threads whose part in the removed turns is being
   * undone) that came while the thread was held are dropped, so no turn starts on them afterwards.
   */
  dropMarked(threads: ReadonlySet<string>): void {
    this.steering.dropFrom(threads);
  }

  /**
   * Stop: aborts the running turn and denies waiting permission requests.
   * Marked messages no turn took are kept in the stored thread. The person's
   * own Stop (`byPerson`) drops their queued messages and answers them, for
   * the view they pressed it in to give back, and withdraws an open question. Any other stop
   * (a parent's `threads stop`, lock, pause) keeps those messages in the
   * stored thread too, while the key is there, and the question for the
   * person to answer.
   */
  async stop(byPerson = false): Promise<Queued[]> {
    if (byPerson) {
      const view = this.o.memory.openThreadView(this.userId, this.pool);
      try { if (view.own.closeQuestion(this.threadId, "withdrawn")) this.o.threads?.questionsChanged?.(this.userId, this.pool, this.threadId); } finally { view.close(); }
    }

    this.unhold();
    this.waitsForPlan(undefined);
    this.dropContextAsk();
    this.heldWake = undefined;
    const retry = this.imageRetryAbort;
    retry?.abort();
    // A held request stays for the person, unless it is the person's own Stop, which also takes any unused yes.
    this.permissionQueue.stop(byPerson);
    if (byPerson) {
      this.dropAnswers();
      this.clearGrant(this.threadId);
      this.host.endLent(this.userId, this.pool, (_, parent) => parent === this.threadId);
    }
    const waiting = this.queued.splice(0);
    if (waiting.length) {
      if (!byPerson) for (const { text } of waiting) this.steering.add({ text, handed: false, prompt: false, person: true });
      // Kept ones show as each is stored (`received`), so not as sent here.
      this.emit({ type: "queue", queued: [], ...(byPerson ? { deleted: true as const } : { steered: true as const }) });
    }
    this.dropRecentWork();
    this.compactAsked = undefined;
    const dropped = byPerson ? waiting : [];
    if (!this.busy) { this.keep(); return dropped; }
    // A session still opening has nothing to abort yet: the turn ends once it is open.
    this.aborted = true;
    const { freed } = this;
    await this.opened?.session.abort();
    // Lock, forgetting or shutdown disposes the session next: what no turn took is stored by then.
    if (retry || this.closing) await freed;
    return dropped;
  }

  private imageRetryAbort?: AbortController;

  /** Explicit image retry: same executor and consent checks, no changes to saved task lists. */
  async retryImage(args: Parameters<typeof executeImage>[2], offeringId: string, userMessageN?: number): Promise<void> {
    if (this.closed) throw new Error("this thread was closed");
    if (this.busy) throw new Busy("a turn is running: stop it or wait for it to end");
    const view = this.o.memory.openThreadView(this.userId, this.pool);
    this.begin();
    const controller = this.imageRetryAbort = new AbortController();
    const id = `image-retry-${randomBytes(12).toString("hex")}`;
    const { workspace, models } = this.o;
    this.o.onTurn?.(this.userId, this.pool, this.threadId, true);
    try {
      this.dispose();
      const tools = workspace.forThread({ userId: this.userId, pool: this.pool, threadId: this.threadId, project: view.own.projectOf(this.threadId), coordinates: !!view.own.getThread(this.threadId)?.project });
      this.emit({ type: "turn_start" });
      this.emit({ type: "message_start" });
      this.emit({ type: "tool_start", toolCallId: id, name: "image", args });
      const making: Api.Making = { toolCallId: id, startedAt: new Date().toISOString() };
      this.makingNow(making);
      let result;
      try {
        result = await executeImage({ models, threadId: this.threadId,
          call: () => { const ctx = models.callContext(this.userId, this.pool, this.threadId); return { ...ctx,
            overrides: { ...ctx.overrides, [args.action === "create" ? createTask(args.tier) : `image.${args.action}`]: [{ offeringId }] }, fallback: false }; },
          files: workspace.imageFiles({ userId: this.userId, pool: this.pool, threadId: this.threadId, coordinates: !!view.own.getThread(this.threadId)?.project }),
          enabled: () => tools.settings().images && tools.settings().mode !== "plan",
          // The retry's chosen model only: a model or a machine named in the first call doesn't go before it.
        }, id, { ...args, model: undefined, host: undefined }, controller.signal, (p) => this.makingNow({ ...making, ...progressOf(p) }));
      } catch (err) { result = { content: [{ type: "text" as const, text: plainError((err as Error).message) }], isError: true, details: undefined }; }
      finally { this.making.delete(id); this.emit({ type: "made", toolCallId: id }); }
      const isError = "isError" in result && !!result.isError;
      const manager = SessionManager.inMemory(this.o.cwd, undefined, view.own.loadEntries(this.threadId) as never);
      manager.appendCustomMessageEntry("lyrica-image-retry", result.content, true,
        { toolCallId: id, args, result: { details: result.details, isError }, userMessageN });
      syncEntries(manager, view.own, this.threadId);
      this.emit(toolEndEvent({ toolCallId: id, toolName: "image", isError, result }, this.pool));
    } finally {
      view.close(); this.imageRetryAbort = undefined;
      this.end();
      this.o.onTurn?.(this.userId, this.pool, this.threadId, false);
      this.emit({ type: "turn_end", aborted: controller.signal.aborted });
      await this.sendWaiting(controller.signal.aborted);
    }
  }

  // --- Permission prompts ---

  /** What the agent's `models` tool reaches: the thread's context is read again on each call, so a thread turned local-only loses it at once. */
  private modelsHost(): ModelsHost {
    const { models, users } = this.o;
    const actor = () => users.get(this.userId)!;
    const copies = () => models.hostCopies(actor(), models.callContext(this.userId, this.pool, this.threadId));
    const mine = (offering: string) => {
      if (!copies().some((c) => c.offering === offering)) throw new Error("That isn't a host model you can manage here.");
      return offering;
    };
    const ctx = () => models.callContext(this.userId, this.pool, this.threadId);
    const localCopies = () => models.localCopies(actor(), ctx());
    const local = (offering: string) => {
      if (!localCopies().some((c) => c.offering === offering)) throw new Error("That isn't a model you can manage here.");
      return offering;
    };
    return {
      copies,
      localCopies,
      // The model the session talks to now, else the one the router would pick.
      current: () => {
        const m = this.opened?.session.model;
        const found = m && models.allowed(ctx()).find(({ endpoint }) => endpoint.id === m.provider)?.offerings.find((o) => o.modelId === m.id);
        if (found) return found.id;
        try { return models.resolve("chat", ctx()).ref.offeringId; } catch { return undefined; }
      },
      window: (offering) => models.offering(this.userId, offering)?.offering.contextWindow,
      localContext: (offering) => models.localContext(this.userId, local(offering)),
      loadLocal: async (offering, contextLength) => { await models.loadLocalContext(actor(), local(offering), contextLength); this.reload(); this.publish({ type: "settings" }); },
      // Saved with the thread's choices; the session reopens with it once this turn ends.
      limit: (tokens) => { models.setContextLimit(this.userId, this.threadId, tokens); this.reload(); this.publish({ type: "settings" }); },
      serving: (offering) => models.servingSettings(this.userId, mine(offering)),
      lookup: (offering, repo) => models.lookupRecommended(actor(), mine(offering), repo),
      propose: async (p) => (await this.permissionQueue.ask(p.toolCallId, "models", { action: "propose", name: p.name, host: p.host, contextLength: p.contextLength, stretch: p.stretch, kvBytes: p.kvBytes, documented: p.documented ?? null, ...(p.now ? { now: true } : {}) })).allowed,
      apply: async (offering, settings, anyway) => {
        await models.setServingSettings(actor(), mine(offering), settings, { anyway });
        // Loaded and idle: reload now. In use or not loaded: it applies at the next load.
        const reloaded = await models.reloadModel(actor(), offering).then(() => true, () => false);
        // The thread plans by the new window next turn, and the Models page reads it again (live sync).
        this.reload(); this.publish({ type: "settings" });
        return { reloaded };
      },
      workflowHosts: () => models.workflowHosts(actor(), ctx()),
      workflowCall: (hostId, method, path, body) => {
        if (!models.workflowHosts(actor(), ctx()).some((h) => h.id === hostId)) throw new Error("That isn't a model host whose workflows you can manage here.");
        if (!path.startsWith("/host/v1/workflows")) throw new Error(`${path} isn't a workflow route.`);
        return models.manageHost(actor(), hostId, method, path, body);
      },
    };
  }

  /** What the agent's download tools reach: read again on each call, so a thread turned local-only loses its hosts at once. */
  private downloadsHost(): DownloadsHost {
    const { models, users } = this.o;
    const actor = () => users.get(this.userId)!;
    const hosts = () => models.downloadHosts(actor(), models.callContext(this.userId, this.pool, this.threadId));
    const mine = (id: string) => {
      if (!hosts().some((h) => h.id === id)) throw new Error("That isn't a model host you can manage here.");
      return id;
    };
    return {
      hosts,
      files: async (id, source, repo) => (await models.hubFiles(actor(), mine(id), { source, repo })) as HubListing,
      start: async (id, source, repo, files) => { await models.startDownload(actor(), mine(id), { source, repo, files }); },
    };
  }

  /** Asks every open view of the thread. Stop denies; a timeout answers "timeout", so the tool's result says nobody answered. */
  private async approve(r: ApprovalRequest): Promise<Approval> {
    const { allowed, reason } = await this.permissionQueue.ask(r.toolCallId, r.tool, r.input, onMachine(r), !NOT_HELD.has(r.tool));
    return allowed || (reason === "timeout" || reason === "held" ? reason : false);
  }

  /** A plan, the same way: approving it says which mode to go ahead in; anything else keeps planning. */
  private async proposePlan(r: PlanRequest): Promise<GoAhead | undefined | "held"> {
    const { allowed, mode, reason } = await this.permissionQueue.ask(r.toolCallId, "propose_plan", { plan: r.plan }, {}, true);
    return reason === "held" ? "held" : allowed ? mode : undefined;
  }

  /** Shows a request in this thread's views; `done` settles it, here and wherever else it shows. */
  addPermission(request: PermissionRequest, done: Done): void { this.permissionQueue.add(request, done); }

  /** The request was settled: its prompt goes from this thread's views. */
  endPermission(requestId: string, allowed: boolean, reason: Ended): void { this.permissionQueue.end(requestId, allowed, reason); }

  /**
   * Answers a permission request; approving a plan needs the mode to go ahead
   * in. Allowing a suspect command in this thread stores that exact command
   * for the thread it runs in, and only that one. Returns false if it's no
   * longer waiting.
   */
  answer(requestId: string, allow: boolean, mode?: GoAhead, allowInThread?: boolean, alwaysAllow?: boolean): boolean {
    if (allow && this.handover.waiting(requestId)) return false;
    return this.permissionQueue.answer(requestId, allow, mode, allowInThread, alwaysAllow);
  }

  // --- The Pi session ---

  private open(): Promise<Opened> {
    if (this.closed) return Promise.reject(new Error("this thread was closed"));
    if (this.opened) return Promise.resolve(this.opened);
    this.opening ??= this.create().then((o) => {
      this.opened = o;
      return o;
    }).finally(() => { this.opening = undefined; });
    return this.opening;
  }

  private async create(): Promise<Opened> {
    const { users, memory, models, workspace, persona, delegation } = this.o;
    const user = users.get(this.userId);
    if (!user) throw new Error("no such user");
    const view = memory.openThreadView(this.userId, this.pool);
    try {
      const thread = view.own.getThread(this.threadId);
      if (!thread) throw new Error("no such thread");
      // The project chat this thread belongs to (its own if it is one, or the ancestor's for a subagent): a skill it
      // proposes is offered as that project's skill or a universal one.
      const skillProject = view.own.projectFor(this.threadId);
      // The context the session's models were chosen in. A switch to local-only while a turn runs reopens the session
      // only after the turn, so calls made meanwhile go by `live()`, the thread's settings now.
      const call = models.callContext(this.userId, this.pool, this.threadId);
      const key = runtimeKey(models, call);
      const live = () => models.callContext(this.userId, this.pool, this.threadId);
      // A project chat coordinates: its folders and clones are read-only to it, and its threads make the changes.
      const tools = workspace.forThread({ userId: this.userId, pool: this.pool, threadId: this.threadId, project: view.own.projectOf(this.threadId), coordinates: !!thread.project });
      // Page reader: while the thread's switch is on, web_fetch answers through the thread's Cheap subagents model.
      const reader = createPageReader({ models, threadId: this.threadId, call: () => models.callContext(this.userId, this.pool, this.threadId) });
      const ctx: ThreadContext = { user, pool: this.pool, interface: thread.interface, threadId: this.threadId, view, call };
      // delegate is offered where the depth limit allows; it attaches itself, so background results reach this session.
      const canDelegate = delegation.depth(ctx) < delegation.limits.depth;
      // The models tool and the download tools: general threads only, for a user who can manage a host. Never a subagent's.
      const offersModels = !thread.subagent && (models.hostCopies(user, call).length > 0 || models.localCopies(user, call).length > 0 || models.workflowHosts(user, call).length > 0);
      const managesHosts = offersModels || (!thread.subagent && models.downloadHosts(user, call).length > 0);
      const meter = new ContextMeter();
      // What this thread has used so far, so the agent can say what a change cost.
      meter.spent = () => models.usage(this.userId, this.pool, [this.threadId]).reduce((n, r) => n + r.tokens, 0);
      // Mid-turn, each request's counts go on the turn's call record and the stream gets the context, as after a turn.
      meter.onProgress = () => {
        const pace = meter.takePace();
        if (pace) models.recordPace(this.userId, this.threadId, pace, "chat", this.pool);
        const context = meter.report();
        if (context) this.emit({ type: "context", context });
      };
      // Repository skills by checkout and HEAD, so an unchanged checkout costs one git call a turn.
      const repoSkillsSeen = new Map<string, ListedSkill[]>();
      // Repository instructions the same way, by checkout, HEAD and when AGENTS.md and CLAUDE.md last changed.
      const rulesSeen: RulesCache = new Map();
      // Tone notes for Read aloud (docs/memory.md, "Tone notes are not memory"): asked for and kept only while the thread's Read aloud
      // model takes a tone, and lifted out of every reply of the agent's own threads (never a subagent's or sleep's).
      const own = !thread.subagent && thread.interface !== "sleep";
      // A Claude plan endpoint with Plain prompt on: the agent's prompt stays unsent (docs/models.md, "Claude on the user's plan").
      // Whether the thread has a repository now (docs/workspace.md): lyricad decides it each turn, never the model.
      // A target that can't be built (the home workspace not mounted) fails loudly: a notice in the thread and a line in
      // lyricad's log each time it is asked (turn start, and the checks after a change), and the turn goes on without the coding context. The persona, memory and project
      // sections never depend on it (no quiet fallback, and no lost prompt).
      const repository = async () => {
        try {
          return await hasRepository(() => tools.target(), tools.settings(), workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId }));
        } catch (err) {
          const reason = (err as Error).message;
          this.o.log(`repository check for a ${this.pool} thread failed: ${reason}`);
          this.emit({ type: "notice", text: `Couldn't look at this thread's folders, so this turn has no repository rules or checks: ${reason}`, status: "error" });
          return false;
        }
      };
      const plainPrompt = (provider: string | undefined) => !!provider && models.endpoint(this.userId, provider)?.api === "claude" && models.plainPrompt(this.userId, provider);
      const tones = () => own && models.speaksWithTone(models.callContext(this.userId, this.pool, this.threadId));
      let lyrica: ReturnType<typeof createLyricaExtension>;
      const { session, runtime, prepare, dispose, tones: toneNotes } = await openThreadSession({
        ...(own ? { tones } : {}),
        thread: ctx, models, cwd: this.o.cwd,
        // A reply waiting for a host's GPU (up to 15 minutes, then the next model) has the views say what it waits for.
        onGpuWait: (wait) => { this.gpuWait = wait; this.emit({ type: "gpu_wait", wait }); },
        // The request it waits on, as counts and times, in place of the dots until the reply's words start.
        onLiveCall: (call) => this.stream.liveCallChanged(call),
        beforeDispatch: () => this.beforeDispatch(),
        holdEntries: () => this.holdingDispatch(),
        extensions: [
          lyrica = createLyricaExtension(ctx, {
            build: { version: BUILD.version ?? "0", build: BUILD.build ?? "dev" },
            repository,
            plainPrompt,
            // Recall by meaning: the message as a vector for each pool searched, from the model that pool's vectors were
            // made with, in a few seconds or not at all. Asked in the thread's context, so a private or local-only
            // thread's words never reach a cloud model: that pool is searched by words alone, and recall says so.
            embed: (text, pools) => models.queryVectors(live(), text, pools, { timeoutMs: 8_000 }),
            // Recall's last step: the thread's Reranking list says which hits are about the message. With no reranker
            // set, recall doesn't ask (`hasReranker`); with none answering within a few seconds, it shows its hits as
            // found. Giving up is this call's own abort, not a timeout, so a reranker still loading doesn't mark its host as away.
            hasReranker: () => models.hasList("rerank", live()),
            rerank: async (message, texts) => {
              const limit = new AbortController(), timer = setTimeout(() => limit.abort(), RERANK_WAIT_MS);
              try {
                return (await models.rerank(live(), message, texts, { signal: limit.signal })).scores;
              } catch (err) {
                // How it failed is kept with the turn (aboutMessage's outcome): none set, too slow, or a bad answer.
                if (limit.signal.aborted) throw Object.assign(new Error("the reranker was too slow"), { name: "TimeoutError" });
                if (err instanceof NoModel || err instanceof CloudModelForbidden || err instanceof Offline) return undefined;
                throw err;
              } finally {
                clearTimeout(timer);
              }
            },
            codeRepositories: () => codeRepositories(tools.target(), workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId }), this.o.codePulls?.(this.userId, this.pool, this.threadId)),
            harnessRepository: () => workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId }).some((r) => isHarnessRepository(r.name)),
            repoRules: () => repoRules(tools.target(), checkoutsOf(tools.settings(), workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId })), rulesSeen),
            skills: {
              // The universal skills in this thread's own pool and the pools it reads (a Private thread's General ones),
              // its project's own when it is in one, then each checkout's own (DESIGN.md, "Skills"). A name in its own
              // pool wins, and the project skill wins over a universal one of the same name. Lyrica's own skills come
              // after the library's, unless a library skill takes the name: add-machine in every thread, since
              // the person asks for it where there is no machine yet, pdf in every thread, since a PDF can come up
              // in any, model-host, secrets, gentoo and nixos while the thread has an SSH machine, and video and
              // image-translate while the image tool offers clips or translation, whose guidance they hold (images.ts).
              index: async () => {
                const checkouts = checkoutsOf(tools.settings(), workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId }));
                const library = librarySkills(view, skillProject);
                const ssh = tools.machines?.().some((m) => m.kind === "ssh");
                const reach = tools.settings().images ? imageReach(models, models.callContext(this.userId, this.pool, this.threadId)) : undefined;
                const own = ["add-machine", "pdf", ...ssh ? ["model-host", "secrets", "gentoo", "nixos"] : [], ...reach?.video ? ["video"] : [], ...reach?.translate ? ["image-translate"] : []]
                  .filter((name) => !library.some((s) => s.name === name));
                return skillsIndex([
                  ...library.map((s) => ({ name: s.name, description: s.description, at: `s:${s.name}` })),
                  ...own.map((name) => BUILTIN_SKILLS[name]!.listed),
                  ...checkouts.length ? await repoSkills(tools.target(), checkouts, repoSkillsSeen) : [],
                ]);
              },
              read: (name) => [view.own.skills.read(name, skillProject), ...view.reads.map((r) => r.skills.read(name))].find(Boolean)?.body ?? BUILTIN_SKILLS[name]?.body,
              propose: (input, call) => view.own.skills.propose(input, this.threadId, call, skillProject),
            },
            persona: () => persona.read(), profile: () => users.get(this.userId)!.profile, meter,
            // A local-only thread's words never reach a cloud model: while this one may call one, recall and read_memory skip them.
            // Only a thread local-only both when its session opened and now may read them: a session opened before the
            // switch still talks to the models chosen then until its turn ends.
            keepOut: () => call.localOnly && live().localOnly ? undefined : localOnlyWords(view, models.localOnlyThreads(this.userId)),
            recentWork: () => this.recentWork(view),
            tones,
            reactions: () => this.dispatch && !this.dispatch.accepted
              ? (this.dispatch.reactions = [...this.unseenReactions]) : this.unseenReactions.splice(0),
            ...(thread.project ? { projectThreads: () => this.o.projectThreads?.(this.userId, this.pool, this.threadId) } : {}),
          }),
          createWorkspaceExtension({
            ...tools,
            tokensUsed: () => meter.spent?.() ?? 0,
            sameFile: (path, inserts) => this.o.sameFile?.claim(this.userId, this.pool, this.threadId, tools.fileKey(path), path, inserts),
            // A command's other possible writes cannot be held before it runs.
            madeDuring: (since, until) => tools.madeDuring(since, until, (paths) => {
              this.o.sameFile?.changed(this.userId, this.pool, this.threadId, paths.map((p) => ({ key: tools.fileKey(p), path: p })), since.getTime());
            }),
            // The agent's page publish: into this thread's own pool, in its name; an artifact the call names must be this thread's or its project's.
            ...(!thread.subagent ? { artifacts: {
              publish: (p) => view.own.artifacts.publish({ ...p, thread: this.threadId, threads: this.artifactThreads(view), author: "lyrica" }),
              list: () => view.own.artifacts.list({ threads: this.artifactThreads(view) }),
            } } : {}),
            approve: (r) => this.approve(r),
            proposePlan: (r) => this.proposePlan(r),
            setMode: (mode) => { tools.setMode(mode); this.emit({ type: "settings" }); },
          }),
          createImageExtension({ models, threadId: this.threadId,
            call: () => models.callContext(this.userId, this.pool, this.threadId),
            files: workspace.imageFiles({ userId: this.userId, pool: this.pool, threadId: this.threadId, coordinates: !!thread.project }),
            enabled: () => tools.settings().images && tools.settings().mode !== "plan",
            ...(this.o.clips ? { background: (make: (signal: AbortSignal, onProgress: (p: JobProgress) => void) => Promise<ClipMade>, toolCallId: string) => this.o.clips!(this.userId, this.pool, this.threadId, make, toolCallId) } : {}),
          }),
          // Eyes for a model without vision of its own: the thread's Look at images model answers the agent's questions about images.
          createLookExtension({ models, threadId: this.threadId,
            call: () => models.callContext(this.userId, this.pool, this.threadId),
            files: workspace.imageFiles({ userId: this.userId, pool: this.pool, threadId: this.threadId, coordinates: !!thread.project }),
            frames: (path, count, signal) => workspace.files({ userId: this.userId, pool: this.pool, threadId: this.threadId, coordinates: !!thread.project }).frames(path, count, signal),
          }),
          // A model with vision gets the images sent with the person's message with it, rather than reading each.
          createAttachExtension({ files: this.attachFiles = workspace.imageFiles({ userId: this.userId, pool: this.pool, threadId: this.threadId, coordinates: !!thread.project }) }),
          // web_search and web_fetch, behind the Web search switch; a fetch runs in the thread's sandbox.
          // browse too: the thread's own browser, in a sandbox with its network and nothing else of the thread's. A project chat has it too (the owner, 2026-11-11); a subagent's is its own (delegate/runs.ts).
          createWebExtension({ searxng: () => this.o.searxng?.(), kiwix: () => this.o.kiwix?.(), botChecks: () => !!this.o.botChecks?.(), tally: (tool, refused) => this.o.tally?.(tool, refused), target: () => tools.target(),
            reader: () => (tools.network().pageReader ? reader : undefined),
            ...(!thread.subagent ? { browser: () => tools.browser(),
              handover: (id: string, signal?: AbortSignal) => tools.browser().handover((origin, view, closed) =>
                this.handover.offer(this.permissionQueue, id, origin, view, signal ? AbortSignal.any([signal, closed]) : closed)),
            } : {}) }),
          // A file the agent wrote that doesn't parse is said in the write's own result.
          createSyntaxExtension({ target: (m) => tools.target(m) }),
          // The project's checks, run when a turn that changed something ends in a thread with a repository. Never in a project chat or a subagent.
          createChecksExtension({ checks: () => tools.checks(), repository, plan: () => tools.settings().mode === "plan",
            checkouts: () => checkoutsOf(tools.settings(), workspace.repositoriesFor({ userId: this.userId, pool: this.pool, threadId: this.threadId })), target: () => tools.target(),
            exhausted: (report) => this.o.threads?.checksExhausted?.(this.userId, this.pool, this.threadId, report) }),
          // Pi's MCP client and tool_search, only while the thread has a server: a change of grants reopens the session.
          ...(tools.settings().mcpServers.length ? [createMcpServersExtension(tools)] : []),
          ...(canDelegate ? [createDelegateExtension(ctx, delegation)] : []),
          // Child threads and compacting. Never a subagent's: a subagent works for its run, not on streams of its own.
          ...(!thread.subagent ? [createThreadsExtension(ctx, this.o.threads, meter)] : []),
          // The agent's reactions. Never a subagent's: the messages there are the parent agent's.
          ...(!thread.subagent ? [createReactExtension(ctx, { reacted: (n, reactions) => this.reacted(n, toReactions(reactions, this.userId) ?? []) })] : []),
          // The models tool: general threads only, for a user who can manage a host. Never a subagent's.
          ...(offersModels ? [createModelsExtension(this.modelsHost())] : []),
          // Downloading models when asked: general threads only, for a user who can manage a host. Never a subagent's.
          ...(!thread.subagent && models.downloadHosts(user, call).length ? [createDownloadsExtension(this.downloadsHost())] : []),
          // Those tools are loaded with tool_search when a turn needs them: the MCP extension registers it where there is a server.
          ...(managesHosts ? [createDeferredToolsExtension({ search: !tools.settings().mcpServers.length })] : []),
          // A project chat with Check on threads off doesn't wait in its turn: its threads' reports wake it.
          ...(thread.project ? [createWaitForReportsExtension(() => !!this.o.waitsForReports?.(this.userId, this.pool, this.threadId))] : []),
          // After every extension that sets sections or turns tools on or off: the tool guidance for the tools on now, and the meter's count.
          lyrica.finish,
          // Last, after every extension that sets sections: the top stays as the model has it until a compaction, so its cache holds.
          createTopExtension(plainPrompt),
        ],
      });
      const unsubscribe = session.subscribe((e) => this.forward(e));
      // The thread's title, by the `title` task model through the thread's own CallContext.
      // Its machine away: the next title model tries; with none left, the thread stays untitled until a later turn.
      const title = async () => {
        const said = view.own.loadEntries(this.threadId).map(conversationLine).filter(Boolean).slice(0, 4).join("\n");
        const now = live();
        const reply = await models.callWithFallback("title", now, {}, async (resolution) => {
          const { model } = piModelFor(runtime, models, "title", now, resolution);
          models.recordCall(this.userId, { pool: this.pool, threadId: this.threadId, task: "title", resolution });
          const { reply: r, pace } = await timedReply(runtime.streamSimple(model, {
            systemPrompt: "Write a short title, at most six words, for the conversation below. Reply with the title only, no quotes.",
            messages: [{ role: "user", content: said, timestamp: Date.now() }],
          }), model.contextWindow);
          if (r.stopReason === "error") throw replyFailure(r.errorMessage ?? "the title model failed");
          if (pace) models.recordPace(this.userId, this.threadId, pace, "title", this.pool);
          return r;
        });
        const text = reply.content.filter((p) => p.type === "text").map((p) => (p as { text: string }).text).join("").trim();
        return text.replace(/^["'“]+|["'”.]+$/g, "").split("\n")[0]!.slice(0, 80) || undefined;
      };
      return { session, runtimeKey: key, view, meter, tones: toneNotes, title, prepare, dispose: () => { unsubscribe(); dispose(); view.close(); } };
    } catch (err) {
      view.close();
      throw err;
    }
  }

  /** Pi's session events, as the stream carries them. */
  private forward(e: AgentSessionEvent): void {
    const d = this.dispatch;
    if (d && !d.accepted && e.type !== "auto_retry_start") { d.events.push(e); return; }
    switch (e.type) {
      case "message_start": {
        if (e.message.role === "assistant") {
          this.limitCut = undefined;
          const { model, provider } = e.message;
          const modelDisplayName = this.o.models.displayNames(this.userId).byModel.get(provider + "/" + model);
          this.emit({ type: "message_start", model, ...(modelDisplayName ? { modelDisplayName } : {}) });
        }
        if (e.message.role === "user") { this.unsent = undefined; this.took(textOf(e.message.content)); }
        break;
      }
      // The recorder hears this first, so the step is stored by now (record.ts).
      case "turn_end":
        this.stream.stepStored();
        break;
      case "message_update": {
        const a = e.assistantMessageEvent;
        if (a.type === "text_delta") this.emit({ type: "text", delta: a.delta });
        if (a.type === "thinking_delta") this.emit({ type: "thinking", delta: a.delta });
        // Principle 1: a call shows as the model starts writing it, not when the reply ends, so a reply of many calls isn't silent.
        // Its arguments fill in as the agent writes them (`tool_args`), and are final with tool_start when it runs.
        if (a.type === "toolcall_start") {
          const call = a.partial.content[a.contentIndex];
          if (call?.type === "toolCall" && call.id && call.name) this.emit({ type: "tool_call", toolCallId: call.id, name: call.name });
        }
        if (a.type === "toolcall_delta" || a.type === "toolcall_end") {
          const call = a.type === "toolcall_end" ? a.toolCall : a.partial.content[a.contentIndex];
          if (call?.type === "toolCall" && call.id) this.stream.drafted(call.id, call.arguments, a.type === "toolcall_end");
        }
        break;
      }
      case "message_end": {
        const m = e.message;
        if (m.role === "custom" && m.customType === "lyrica-turn") {
          const recalled = turnRecall(m.details);
          if (recalled) this.emit(recalled);
        }
        // Delivered during a turn, as a follow-up.
        if (m.role === "custom" && m.customType === DELEGATE_MESSAGE) this.notice(m.content, m.details);
        if (m.role === "custom" && m.customType === TURN_TOOL_NOTICE) this.turnNotice(m.customType, m.content);
        if (m.role === "assistant") {
          this.failed = m.stopReason === "error";
          const u = m.usage;
          if (u) this.emit({ type: "usage", input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, total: u.totalTokens });
          if (m.stopReason === "error" && m.errorMessage) {
            // A machine that is off or away: the next turn falls back past it, and when none is left the views say so.
            const provider = this.opened?.session.model?.provider ?? "";
            // A plan out of usage: the thread waits for it to reset, the person hears so once a turn, and a turn it ends carries on then.
            const limited = this.planLimit(provider, m.errorMessage);
            this.limitCut = limited ? provider : undefined;
            const offline = this.wentAway(m.errorMessage)?.offline;
            if (offline) this.emit({ type: "offline", task: offline.task, tried: offline.tried });
            else this.emit({ type: "error", message: replyError(m.errorMessage), reply: true });
            if (limited && !this.limitNoticed.has(provider)) {
              this.limitNoticed.add(provider);
              this.emit({ type: "notice", text: this.limitNotice(provider), status: "limit" });
            }
          }
        }
        break;
      }
      case "entry_appended": {
        // Delivered while the agent was idle: appended straight to the session.
        const entry = e.entry as { type: string; customType?: string; content?: unknown; details?: unknown };
        // Two replies with only thinking: the turn failed, so a project hears it as it would an error.
        if (entry.type === "custom_message") this.turnNotice(entry.customType, entry.content);
        if (entry.type === "custom_message" && entry.customType === DELEGATE_MESSAGE) this.notice(entry.content, entry.details);
        break;
      }
      case "compaction_start":
        this.emit({ type: "compacting", running: true });
        break;
      case "compaction_end": {
        this.emit({ type: "compacting", running: false });
        // The agent's, or Pi's own at the window's edge: a marker that expands to the summary.
        const r = e.result;
        if (!r || e.aborted) break;
        // The agent's compaction stores its estimate with the entry, so the live marker and the stored one agree.
        const after = (r.details as { after?: number } | undefined)?.after ?? r.estimatedTokensAfter;
        if (after !== undefined) this.opened?.meter.compacted(after);
        this.emit({ type: "compacted", before: r.tokensBefore, ...(after !== undefined ? { after } : {}), summary: r.summary });
        break;
      }
      case "auto_retry_start": {
        // Pi is about to retry a model whose machine couldn't be reached: send the retry to the next model in the list instead.
        // Pi doesn't wait for listeners, but pauses two seconds before retrying; prepare probes for at most one, so it's done first.
        // A plan out of usage is never retried or passed over: the turn ends, and carries on once it resets.
        if (d && this.superseded(d)) {
          const session = this.opened?.session;
          queueMicrotask(() => { void session?.abort().catch(() => {}); });
          break;
        }
        if (this.planLimit(this.opened?.session.model?.provider ?? "", e.errorMessage)) {
          // Pi makes the retry's abort controller just after this event, so the abort waits a microtask for it.
          const session = this.opened?.session;
          queueMicrotask(() => session?.abortRetry());
          break;
        }
        const away = this.wentAway(e.errorMessage);
        if (away?.stuck) {
          const session = this.opened?.session;
          queueMicrotask(() => session?.abortRetry());
          break;
        }
        if (away && this.opened) {
          // With no model left to try, retrying the one that's away only keeps the agent waiting: the turn ends, and says so.
          const session = this.opened.session;
          this.retrying = this.opened.prepare({ retry: true, ...(d && !d.accepted ? { deferRecord: (record: () => void) => { d.record = record; } } : {}) })
            .catch((err) => { if (err instanceof Offline || err instanceof ContextUnknown) session.abortRetry(); });
        }
        break;
      }
      case "tool_execution_start":
        // A machine argument that means none shows as the sandbox, where the call runs (callArgs).
        this.emit({ type: "tool_start", toolCallId: e.toolCallId, name: e.toolName, args: callArgs(e.toolName, e.args) });
        if (makes(e.toolName, e.args)) this.makingNow({ toolCallId: e.toolCallId, startedAt: new Date().toISOString() });
        break;
      case "tool_execution_update": {
        const p = (e.partialResult as { details?: { progress?: JobProgress } } | undefined)?.details?.progress;
        const was = this.making.get(e.toolCallId);
        if (was && p) this.makingNow({ toolCallId: e.toolCallId, startedAt: was.startedAt, ...progressOf(p) });
        break;
      }
      case "tool_execution_end": {
        // A clip made in the background keeps its placeholder: its clip job reports it from here.
        if (this.making.delete(e.toolCallId) && (e.result as { details?: { clip?: string } } | undefined)?.details?.clip !== "started") this.emit({ type: "made", toolCallId: e.toolCallId });
        const content = (e.result as { content?: unknown } | undefined)?.content;
        const ended = toolEndEvent(e, this.pool, e.toolName === "delegate" ? this.started() : undefined);
        const question = !e.isError ? this.questionState((e.result as { details?: { question?: unknown } } | undefined)?.details?.question, ended.root) : undefined;
        this.emit({ ...ended, ...(question ? { question } : {}) });
        const full = Array.isArray(content) ? content.map((p: { text?: string }) => p.text ?? "").join("\n") : String(content ?? "");
        for (const m of markersFor(e.toolName, (e as { args?: unknown }).args, full)) this.emit(m);
        break;
      }
    }
  }

  /**
   * Whether `message` is a plan's usage limit. The router then skips the
   * plan until it resets: plans.ts reports it as the reply ends, and a reply
   * that didn't come through there is reported here.
   */
  private planLimit(endpointId: string, message: string | undefined): boolean {
    if (!isPlanLimit(message) || !isPlan(this.o.models.endpoint(this.userId, endpointId)?.api)) return false;
    if (this.o.models.planLimitedUntil(endpointId) === undefined) this.o.models.reportPlanLimit(endpointId, planLimitReset(message));
    return true;
  }

  /** What the person hears when a plan's usage limit stops a reply: when it resets, and that the thread waits for it. */
  private limitNotice(endpointId: string): string {
    const until = this.o.models.planLimitedUntil(endpointId) ?? Date.now();
    const name = this.o.models.endpoint(this.userId, endpointId)?.name ?? "The plan";
    const minutes = Math.max(1, Math.round((until - Date.now()) / 60_000));
    return `${name} reached its plan's usage limit. It resets in about ${minutes < 90 ? `${minutes} min` : `${Math.round(minutes / 60)} h`}. This thread waits and carries on then.`;
  }

  /** A turn a plan's usage limit ended carries on a minute after the plan resets. */
  private resumeAfterLimit(endpointId: string): void {
    const until = this.o.models.planLimitedUntil(endpointId) ?? Date.now();
    this.o.resume?.(this.userId, this.pool, this.threadId, new Date(until + 60_000), PLAN_LIMIT_RESUME);
    this.planWaiting(endpointId, until);
  }

  /** The thread waits for a plan's reset: a child's parent hears so (children.ts), instead of being asked to nudge it. */
  private planWaiting(endpointId: string, until: number): void {
    this.o.threads?.planWaiting?.(this.userId, this.pool, this.threadId, this.o.models.endpoint(this.userId, endpointId)?.name ?? "its plan", until);
  }

  /**
   * What a failed reply's text says of its model, if another one should answer: what failed is marked, so the next
   * resolve passes over it. `offline` when its machine is away and no model is left. A model its host can't run is
   * marked only when another can answer; else it is the reply's own failure, and `stuck` when it never fits there.
   */
  private wentAway(message: string): { offline?: Offline; stuck?: true } | undefined {
    const { models } = this.o;
    const at = this.opened?.session.model;
    const offering = at && models.offerings(this.userId, at.provider).find((o) => o.modelId === at.id);
    if (!offering) return undefined;
    const err = replyFailure(message);
    const call = models.callContext(this.userId, this.pool, this.threadId);
    const next = (tried?: ReadonlySet<string>): Offline | undefined => {
      try {
        models.resolve("chat", call, {}, tried ? { exceptModels: tried } : {});
        return undefined;
      } catch (e) {
        return e instanceof Offline ? e : undefined;
      }
    };
    if (cantRun(err) && next(new Set([offering.id]))) return err.code === "too_big" ? { stuck: true } : undefined;
    if (!models.passOver(offering.endpointId, offering.id, err)) return undefined;
    const offline = next();
    return offline ? { offline } : {};
  }

  /** Answer the stored opening, retaining Pi's prompt hooks, loadout and retry lifecycle. */
  private async answerOpening(session: AgentSession): Promise<void> {
    // AgentSession has no public continuation API. Omit its new opening at
    // the agent boundary; the existing user message is already in context.
    const agent = session.agent;
    const prompt = agent.prompt;
    agent.prompt = async (input: string | AgentMessage | AgentMessage[]) => {
      agent.prompt = prompt;
      if (!Array.isArray(input)) throw new Error("expected Pi's prepared prompt messages");
      await prompt.bind(agent)(input.filter((m) => !(m.role === "user" && textOf(m.content) === OPENING)));
    };
    try {
      await session.prompt(OPENING);
    } finally {
      agent.prompt = prompt;
    }
  }

  private readonly noticed = new Set<string>();

  /** A delivered result or update, once, however Pi reported it. */
  private notice(content: unknown, details: unknown): void {
    const { type: _part, ...notice } = delegationPart(content, details);
    // Two deliveries may say the same thing; each has its own ID.
    const id = (details as { id?: unknown } | undefined)?.id;
    const key = typeof id === "string" ? id : JSON.stringify(notice);
    if (this.noticed.has(key)) return;
    this.noticed.add(key);
    if (this.noticed.size > 100) this.noticed.delete(this.noticed.values().next().value!);
    this.emit(noticeEvent(content, details, this.pool, this.started()));
  }

  /** The turn's tool-call limit or empty-reply failure, live; the limit also ends the turn's tool calls. */
  private turnNotice(customType: string | undefined, content: unknown): void {
    const event = turnNoticeEvent(customType, content);
    if (!event) return;
    if (customType === TURN_TOOL_NOTICE) this.toolLimited = true;
    this.emit(event);
  }

  /** The subagents this thread started, for their cards' roles and models; none while the user is locked. */
  private started(): Started[] | undefined {
    try { return this.o.delegation.store.runs(this.userId, this.pool, { parent: this.threadId }); } catch { return undefined; }
  }

  private async maybeTitle(opened: Opened): Promise<void> {
    try {
      if (opened.view.own.getThread(this.threadId)?.title) return;
      const title = await opened.title();
      if (!title || this.closed) return;
      // The session may have closed while the title model worked (a settings change during the turn, or idle), and its
      // view with it: the title is written through a view of its own.
      const view = this.o.memory.openThreadView(this.userId, this.pool);
      try {
        const thread = view.own.getThread(this.threadId);
        if (!thread || thread.title) return;
        view.own.setTitle(this.threadId, title);
      } finally {
        view.close();
      }
      this.emit({ type: "title", title });
    } catch (err) {
      this.o.log(`title for a ${this.pool} thread failed: ${(err as Error).name}`);
    }
  }

  /**
   * Settings changed: the next turn opens a fresh session (with the new models).
   * With `goOn`, a turn running now is followed by one on the new session that
   * starts with that note, unless it is stopped or fails or a message is next,
   * or the turn running now is itself one of those: switches never chain.
   */
  reload(goOn?: string): boolean {
    // A thread switched to local-only while its turn runs on a cloud model: the turn stops before its next request,
    // since no more of a local-only thread may reach a cloud model (DESIGN.md, "Local-only threads"). A turn whose
    // first request isn't sent yet is retried on a fresh session with the new settings instead (`superseded`).
    if (this.busy && !(this.dispatch && !this.dispatch.accepted) && this.cloudAfterLocalOnly()) {
      this.emit({ type: "notice", text: "This turn was stopped because the thread is now local-only and its model is a cloud model.", status: "error" });
      this.stale = true;
      void this.stop().catch((err: Error) => this.o.log(`stopping a turn after local-only failed: ${err.name}`));
      return false;
    }
    if (this.busy) { this.stale = true; if (goOn && !this.goingOn) this.goOn = goOn; }
    else this.dispose();
    // Another model answers here now, so the question about the old one's window no longer holds anything.
    if (!this.busy && this.contextAsk && ![undefined, this.contextAsk.offeringId].includes(this.answersWith())) this.dropContextAsk();
    // A message waiting for a model, or since no turn could start, tries the new settings at once.
    if (!this.busy && this.hasHeldInput() && !this.contextAsk) this.waitForModel(0);
    return !!goOn && this.goOn === goOn;
  }

  /** The offering a turn here would start with now; undefined when none can. */
  private answersWith(): string | undefined {
    try { return this.o.models.resolve("chat", this.o.models.callContext(this.userId, this.pool, this.threadId)).ref.offeringId; } catch { return undefined; }
  }

  /** The thread is local-only now, and its open session talks to a model that isn't on a local endpoint. */
  private cloudAfterLocalOnly(): boolean {
    const provider = this.opened?.session.model?.provider;
    if (!provider || !this.o.models.callContext(this.userId, this.pool, this.threadId).localOnly) return false;
    return this.o.models.endpoint(this.userId, provider)?.kind !== "local";
  }

  /** Delivered into the stored thread or the live session: shown once either way. */
  delivered(content: unknown, details: unknown): void { this.notice(content, details); }

  /** A forwarded event from elsewhere, such as Delegation's runs. */
  publish(event: ThreadEvent): void { this.emit(event); }

  /** An event for the open views now, never kept for replay: a view that opens later reads the state instead. */
  unbuffered(event: ThreadEvent): void { this.stream.unbuffered(event); }

  /** A running command printed something (docs/workspace.md, "Command output"): to the open views, a few times a second. */
  output(e: Api.OutputEvent): void { this.stream.output(e); }

  /** Images and clips the agent's image calls are making now, by call (docs/ux.md, "An image the agent made"). */
  private readonly making = new Map<string, Api.Making>();

  private makingNow(m: Api.Making): void {
    this.making.set(m.toolCallId, m);
    this.emit({ type: "making", ...m });
  }

  private dispose(): void {
    this.stale = false;
    this.opened?.dispose();
    this.opened = undefined;
  }

  /** After a while with no turn: the session is disposed, and with no stream open, the whole record with its buffer. */
  private startIdle(): void {
    this.stopIdle();
    this.idle = setTimeout(() => {
      // What waits is only here, not stored: the record stays with it.
      if (this.hasHeldInput()) return this.startIdle();
      if (this.busy || this.asking || this.opening) return;
      this.dispose();
      if (!this.stream.size) this.release();
    }, this.o.idleMs);
    this.idle.unref();
  }

  private stopIdle(): void { if (this.idle) clearTimeout(this.idle); }

  /**
   * Stops the turn and disposes the session. Streams are told to reset. What waited for a model (or for the context
   * window) is stored by the stop; with `resume`, a wake-up has the agent answer it after the restart or the next login.
   */
  async close(resume = true): Promise<void> {
    this.closing = true;
    const held = !this.busy && this.hasHeldInput() ? [HELD_RESUME, ...this.answers.map((a) => a.note)].join("\n\n") : undefined;
    if (!this.busy) this.dropAnswers();
    await this.stop().catch(() => {});
    if (held && resume) {
      try { this.o.resume?.(this.userId, this.pool, this.threadId, new Date(), held); } catch (err) { this.o.log(`keeping a ${this.pool} thread's wait failed: ${(err as Error).name}`); }
    }
    this.closed = true;
    this.unhold();
    this.stopIdle();
    await this.opening?.catch(() => {});
    this.dispose();
    this.emit({ type: "reset" });
    this.stream.clear();
  }
}

/** Turns started in this process, in any thread (`HostedThread.turn`). */
let turnCount = 0;

/** The thread is in a turn, so it can't be changed now. */
export class Busy extends Error {}

/** A message carries a mark only lyricad may put on it. */
export class MarkedText extends Error {}

/**
 * The active skills a thread's view sees: its own pool's universal and project skills, its project's own winning a
 * same name, then the universal skills of the pools it reads; a name once. A thread outside projects reads no
 * project skill.
 */
function librarySkills(view: PoolView, project?: string): Skill[] {
  const seen = new Set<string>();
  return [...view.own.skills.visible(project), ...view.reads.flatMap((r) => r.skills.visible())]
    .filter((s) => !seen.has(s.name) && !!seen.add(s.name));
}

function refusal(err: unknown): string {
  const message = (err as Error)?.message ?? String(err);
  if (err instanceof CloudModelForbidden) return `Refused: ${message}`;
  if (err instanceof NoModel) return `No model: ${message}`;
  return message;
}

/** A message's text parts, joined. */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  return Array.isArray(content) ? content.filter((p: { type?: string }) => p.type === "text").map((p: { text?: string }) => p.text ?? "").join("\n") : "";
}

/** "user: …" or "assistant: …" for the title model. */
function conversationLine(entry: unknown): string {
  const m = (entry as { type?: string; message?: { role: string; content?: unknown } }).message;
  if ((entry as { type?: string }).type !== "message" || !m || (m.role !== "user" && m.role !== "assistant")) return "";
  const text = typeof m.content === "string" ? m.content
    : Array.isArray(m.content) ? m.content.filter((p: { type: string }) => p.type === "text").map((p: { text: string }) => p.text).join(" ") : "";
  return text.trim() && text !== OPENING ? `${m.role}: ${text.trim().slice(0, 500)}` : "";
}

/** A call on a machine: its name and folder, and whether it is the thread's first there; and for a suspect command, wherever it runs, the warning. A browse question carries its warning only. */
function onMachine(r: ApprovalRequest): Partial<PermissionRequest> {
  if (r.server) return { server: r.server, ...(r.serverTool ? { serverTool: r.serverTool } : {}) };
  const always = r.alwaysAllow ? { alwaysAllow: r.alwaysAllow } : {};
  const suspect = r.warning && r.tool !== "browse" ? { suspect: true as const, warning: r.warning } : r.warning ? { warning: r.warning } : {};
  if (!r.machine) return { ...suspect, ...always };
  return { machine: r.machine, ...(r.cwd ? { cwd: r.cwd } : {}), ...(r.firstUse ? { firstUse: true as const } : {}), ...suspect };
}

