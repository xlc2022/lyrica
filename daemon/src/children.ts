import { randomBytes } from "node:crypto";
import {
  makeWorktrees, zoneOf, worktreeGrants, removeWorktrees, DEFAULT_THREADS_LIMITS, claudePlanModel, handoff, isClaudeModel, isRestricted, latestPersonWords, matchModel, namedOutright, personWords, singledOut, quotesPerson, REQUEST_REFUSED, REQUEST_SOURCE_REFUSED, posesAsForward, FORWARD_MARK_REFUSED, FORWARD_SOURCE_REFUSED, forwarded, unmatched, type ChildInfo, type Memory, type ModelRef, type Models, type Pool, type StartRequest, type ThreadsLimits, type ThreadState, type ThreadStep, type Users, type Workspace, type UserDb, type PoolStore,
} from "@lyrica/core";
import { appendNotice, CHECK_ROUNDS, cleanRequest, INTERRUPTED, INTERRUPTED_NOTICE, type Delegation, type Delivery, type InstructionsResult, type ThreadContext, type ThreadsHost } from "@lyrica/extension";
import { waitingApproval } from "./approvals.ts";
import { inTime, type ThreadHost } from "./hosted.ts";
import type { ProjectSettings } from "./projects.ts";
import type { Wakeups } from "./wakeups.ts";

// Child threads Lyrica starts. Each is hosted like any thread; this keeps one
// row per child in user.db (no conversation text): whether it was working,
// for after a restart, and how many updates it posted that nobody has seen.
// A project's threads are child threads of the project chat, with an anchor
// (the project chat's entry they hang off), a resolved time, whether they
// wait on the user, and whether they are queued.

/** Turns a parent woken by a child may start in that child before the person writes in either. */
export const MAX_WAKE_ROUNDS = 3;

/** A project's thread idle this long is resolved by the nightly tick. */
export const AUTO_RESOLVE_DAYS = 7;

interface Row {
  pool: Pool; thread: string; parent: string; working: number; unseen: number;
  anchor: number | null; resolved_at: string | null; needs_you: number; queued: number; owes_report: number;
}

/** A project's thread for the project chat and the sidebar. */
export interface ProjectThreadInfo extends ChildInfo { worktreeReason?: string; state: ThreadState; held?: { thread: string; title?: string; path: string }; anchor?: number; unseen: number; resolvedAt?: string }

export interface ChildOptions {
  users: Users;
  memory: Memory;
  models: Models;
  workspace: Workspace;
  delegation: Delegation;
  host: () => ThreadHost;
  limits?: Partial<ThreadsLimits>;
  /** Whether a project is paused or hidden: its threads start nothing and take no messages. */
  paused?: (userId: string, pool: Pool, project: string) => boolean;
  /** The model and thinking a project's new threads start with, if the user chose them. */
  draft?: (userId: string, pool: Pool, project: string, change: { instructions: string }) => void;
  /** The agent's `threads instructions`: saves the project's instructions, or a draft while Ask first is on; `askFirst` turns it on. */
  instructions?: (userId: string, pool: Pool, project: string, change: { text?: string; askFirst?: true }) => InstructionsResult;
  project?: (userId: string, pool: Pool, project: string) => ProjectSettings;
  /** A project's thread posted to the project chat. */
  updated?: (userId: string, pool: Pool, project: string, thread: string) => void;
  /** The agent's `threads watch` (forge-watch.ts), and whether it is offered: the user has an account whose pull requests it can watch. */
  watch?: (userId: string, pool: Pool, thread: string, repo: string, number: number) => Promise<string>;
  watchable?: (userId: string, thread: string) => boolean;
  /** Wake-ups, which the agent's `threads later` sets. */
  wakeups?: () => Wakeups;
  /** The thread's unsettled same-file hold (same-file.ts), shown as Blocked while it is idle. */
  held?: (userId: string, pool: Pool, thread: string) => { other: string; path: string } | undefined;
  /** One of a project's threads messaged another: a hold between them is theirs to settle. */
  messaged?: (userId: string, pool: Pool, from: string, to: string) => void;
  /** lyricad's log: counts and reasons only, never a path, a name or message text. */
  log?: (line: string) => void;
  /** How long a child's report waits before it wakes its parent, so reports close together wake it once (`CHILD_WAKE_MS`). */
  wakeMs?: number;
  /**
   * What the thread waits on that will wake it, in words: its running background commands, its pull requests whose
   * checks haven't been reported on their head (or that weren't polled since `since`), and its wake-ups. Empty when nothing.
   */
  /** `own`: the pool's store when the caller has it open, so the answer needs no view of its own. */
  waits?: (userId: string, pool: Pool, thread: string, since?: number, own?: PoolStore) => string[];
}

/**
 * A child's report (its turn ended after messaging its parent, or without a
 * report) waits this long from the first one before it wakes the parent, so
 * reports from several children close together wake it once. A question,
 * the person needed or an error wakes it at once, and takes them along.
 */
export const CHILD_WAKE_MS = 60_000;

/**
 * A tasked child that ends a turn without a report while it waits on a background command, a pull request's checks or
 * a wake-up keeps its report until the wait is over; past this long, its parent hears where it stands anyway.
 */
export const WAIT_REPORT_MS = 60 * 60_000;
/** How long nothing must be left to wait on before a kept report goes: longer than a job's end takes to wake its thread. */
const WAIT_GRACE_MS = 15_000;
/** How many of the parent's newest replies and notices a wake reads back to find the notices it hasn't answered. */
const UNREAD_SCAN = 40;
/** The most of a child's last message that goes to its parent as its report. */
const IMPLICIT_REPORT_CHARS = 4000;
/** The most of a child's turn error, as the person saw it, that goes to its parent. */
const ERROR_CHARS = 1000;
/** A project idle this long with its checklist unfinished wakes its chat, at most this many times until its threads move. */
export const IDLE_WATCH = { ms: 10 * 60_000, wakes: 2 };
const IDLE_NOTE = "Nothing in this project is running, and its checklist isn't finished. Carry on, or tell the person what you're waiting for.";

export class ChildThreads implements ThreadsHost {
  readonly limits: ThreadsLimits;
  private readonly cleaning = new Map<string, Promise<void>>();
  private readonly cleanupAfterTurn = new Set<string>();
  private readonly recovered = new Set<string>();
  /** Starts under way, per user, with their thread once made: until its turn runs, each counts against the limit. */
  private readonly starting = new Map<string, Set<{ pool?: Pool; thread?: string }>>();
  /** Queued starts' tasks, held in memory only: a restart or Lock tells the project chat instead. */
  private readonly queue = new Map<string, { task: string; parent: string }>();
  /**
   * Children working on a task from their parent, by `user/pool/thread`:
   * whether they have messaged the parent since. While they haven't, their
   * row says so too (`owes_report`), so a restart keeps the debt (`recover`).
   */
  private readonly tasked = new Map<string, { reported: boolean; waiting?: { since: number; clear?: number } }>();
  /**
   * Children whose parent was told they ended badly, until they report or
   * the person writes in them: a second bad end tells nobody, so a child that
   * fails every time can't keep its parent taking turns.
   */
  private readonly noticed = new Set<string>();
  /** Children whose checks still failed after the last round this turn (checks.ts): the report their parent gets when the turn ends. */
  private readonly exhausted = new Map<string, string>();
  /** When the plan a thread waits for resets, by `user/pool/thread`: its parent was told, once per reset. */
  private readonly planWaits = new Map<string, number>();
  /** A report in this turn, including a turn started by the user. */
  private readonly reports = new Set<string>();
  private readonly locking = new Set<string>();
  /** One pending or running wake per parent, with the children whose messages woke it. */
  /**
   * `at`: when it may start (a report waits `CHILD_WAKE_MS`). While it runs, `unseen`: children whose notices were
   * stored without joining its turn; `late`: those of them that reported, which wake it again after.
   */
  private readonly parentWakes = new Map<string, { userId: string; pool: Pool; parent: string; children: Set<string>; running: boolean; at: number; timer?: NodeJS.Timeout; unseen: Set<string>; late: Set<string> }>();
  /**
   * A parent's last message to each child that the child hasn't answered yet, by `user/pool/child`: the parent's turn it was
   * sent in, and the parent's last turn by then that carried the person's words. Anything the child sends its parent
   * (a report, an update, an error) clears it. In memory only.
   */
  private readonly unanswered = new Map<string, { turn: number; person: number }>();
  /** Turns a child-woken parent started in each child since the person last wrote in either, by `user/pool/child`. */
  private readonly rounds = new Map<string, number>();
  /** Projects whose last turn was stopped, by `user/pool/project`: the idle watch leaves them alone until a turn there ends otherwise. */
  private readonly stoppedProjects = new Set<string>();
  /** The idle watch's wakes per project since the person last wrote in it, by `user/pool/project`. */
  private readonly idleWakes = new Map<string, number>();
  /** Idle threads holding a saved message until a slot frees, by `user/pool/thread`. In memory only: the message itself is stored. */
  private readonly waiting = new Map<string, { userId: string; pool: Pool; thread: string; parent: string }>();

  constructor(private readonly o: ChildOptions) {
    this.limits = { ...DEFAULT_THREADS_LIMITS, ...o.limits };
  }

  /** The user's preset with this name (any case, a trailing "preset" ignored) or ID. */
  private findPreset(userId: string, name: string): { id: string; name: string } | undefined {
    const all = this.o.models.presets(userId);
    let want = name.trim().toLowerCase();
    if (want.endsWith(" preset")) want = want.slice(0, -" preset".length).trimEnd();
    return all.find((p) => p.id === name.trim()) ?? all.find((p) => p.name.toLowerCase() === want);
  }

  /**
   * The user's preset with this name or ID; refused, naming the presets there are, when none matches. A name that is
   * (or looks like, `endpoint/model`) one of the thread's models is pointed to `model`: a bare "no preset" once read
   * as "a host model can't run a thread".
   */
  private presetNamed(userId: string, pool: Pool, threadId: string, name: string): { id: string; name: string } {
    const found = this.findPreset(userId, name);
    if (found) return found;
    const all = this.o.models.presets(userId).map((p) => `"${p.name}"`).join(", ");
    const list = this.o.models.textModels(this.o.models.callContext(userId, pool, threadId));
    const ref = this.o.models.find(userId, name);
    const known = ref && "offeringId" in ref ? list.find((x) => x.id === ref.offeringId) : undefined;
    const match = known ? { model: known } : matchModel(name, list);
    const model = "model" in match ? ` "${name}" is the model ${match.model.label}: pass a specific model as model, not preset.`
      : name.includes("/") ? ` "${name}" looks like a model: pass a specific model as model, not preset.` : "";
    throw new Error(`no preset named "${name}"; the presets are ${all}.${model}`);
  }

  /**
   * The one model `name` means among a thread's models, as `threads model` matches it; a preset's name is pointed to `preset`.
   * Claude in plain words means the user's Claude plan where the thread has it, and a Claude on a paid endpoint named in
   * words is refused unless `said` (the person's latest message) singles it out, as for a subagent step (docs/delegation.md).
   */
  private modelNamed(userId: string, pool: Pool, threadId: string, name: string, starting: boolean, said: string) {
    const { models } = this.o;
    const list = models.textModels(models.callContext(userId, pool, threadId));
    const found = models.find(userId, name);
    const m = found && "offeringId" in found ? list.find((x) => x.id === found.offeringId) : undefined;
    const outright = !!m || namedOutright(name, list);
    const plan = outright ? undefined : claudePlanModel(name, list);
    if (plan) return plan;
    const match = m ? { model: m } : matchModel(name, list);
    if (!("closest" in match)) {
      const picked = list.find((x) => x.id === match.model.id) ?? match.model;
      if (!outright && !("local" in picked && picked.local) && isClaudeModel(picked.originalLabel ?? picked.label) && !("claudePlan" in picked && picked.claudePlan) && !singledOut(said, picked, list)) {
        throw new Error(`"${name}" would be ${picked.label}, a Claude on a paid endpoint, not the Claude plan (which this thread doesn't have). Check with the person that they meant that one before using it; if they do, name it by its whole label.`);
      }
      return picked;
    }
    const preset = this.findPreset(userId, name);
    if (!preset) throw new Error(unmatched(name, match));
    throw new Error(starting
      ? `"${name}" is a model preset, not a model: pass it as preset.`
      : `"${name}" is a model preset, not a model. A thread takes a preset only when it is started (threads start with preset); here, name one model.`);
  }

  model(from: ThreadContext, name: string): { label: string; already?: boolean; goesOn?: boolean } {
    if (from.view.own.getThread(from.threadId)?.subagent) throw new Error("a subagent can't change its model");
    const { models, workspace } = this.o;
    const userId = from.user.id;
    const call = models.callContext(userId, from.pool, from.threadId);
    const match = { model: this.modelNamed(userId, from.pool, from.threadId, name, false, latestPersonWords(from.view.own, from.threadId)) };
    const ref = { offeringId: match.model.id };
    let now: string | undefined;
    try { now = models.resolveModel("chat", call).offeringId; } catch { /* no usable model now: switch */ }
    // Already on it: its list stays as it is, fallbacks too.
    if (now === ref.offeringId) return { label: match.model.label, already: true };
    models.setThreadModel(userId, from.pool, from.threadId, "chat", ref);
    // The turn that asked ends on the old model; the next starts by itself on the new one.
    // Not from a turn that itself went on after a switch: switches never chain unattended.
    const goesOn = this.o.host().reload(userId, from.pool, from.threadId, `You now run on ${match.model.label}. Go on with what you were doing.`);
    return { label: match.model.label, goesOn };
  }

  /**
   * A project's New threads settings, applied to a thread it starts: the one place for them, so a started thread and a
   * routine's thread can't drift apart (#1444). Unset fields, and a model that is switched off, leave what the thread inherited from the project chat;
   * for the model, returns the line that says so, which the Clean up tab shows too.
   */
  private applyNewThreadSettings(userId: string, pool: Pool, thread: string, project: string, chosen: ProjectSettings | undefined, take: { model?: boolean; loras?: boolean } = {}): string | undefined {
    if (!chosen) return;
    let off: string | undefined;
    if (chosen.model && take.model !== false) {
      const { models } = this.o;
      const set = [chosen.model].flat();
      const list = models.usable(models.callContext(userId, pool, thread), "chat", set);
      if (list.length) models.setThreadModel(userId, pool, thread, "chat", list);
      else models.tell(userId, off = `The ${set.length > 1 ? "models" : "model"} set for the new threads of ${project} ${set.length > 1 ? "are all" : "is"} switched off, so they use the project chat's model. Choose another under New threads in the project's settings, or switch ${set.length > 1 ? "one" : "the model"} on again.`);
    }
    if (chosen.thinking) this.o.models.setThinking(userId, thread, chosen.thinking);
    if (chosen.loras && take.loras !== false) this.o.models.setThreadLoras(userId, thread, chosen.loras);
    if (chosen.fallback !== undefined) this.o.models.setThreadFallback(userId, thread, chosen.fallback);
    return off;
  }

  async start(parent: ThreadContext, req: StartRequest): Promise<{ id: string; link: string; queued?: boolean; paused?: boolean; shared?: string; modelOff?: string }> {
    const userId = parent.user.id;
    const own = parent.view.own;
    const project = !!own.getThread(parent.threadId)?.project;
    // A request is the person's own words, quoted from their messages here (whitespace aside): the thread can tell
    // what was asked from what the project chat makes of it only if the quote really is theirs. The entry point enforces
    // all of it — the cap, no file in it, a project chat's own suggestion, and the quote — so no caller upstream of
    // here, however it reached this service, can talk a refused request into a thread.
    if (posesAsForward(req.task)) throw new Error(FORWARD_MARK_REFUSED);
    if (req.request !== undefined) {
      cleanRequest(req.request);
      if (!project) throw new Error(REQUEST_SOURCE_REFUSED);
      if (!quotesPerson(req.request, personWords(own, parent.threadId))) throw new Error(REQUEST_REFUSED);
    }
    if (project && this.o.paused?.(userId, parent.pool, parent.threadId)) throw new Error("this project is paused; nothing new starts until the person resumes it");
    if (project) this.checkSameTask(userId, parent, req.title);
    // In a project, past the limit the thread waits its turn; elsewhere the start is refused.
    const queued = project && this.workingCount(userId) >= this.limits.concurrency;
    if (!project) this.mayStartTurn(userId);
    // Counted at once, so starts made together can't all slip under the limit.
    const slot: { pool?: Pool; thread?: string } = {};
    const mine = this.starting.get(userId) ?? new Set();
    this.starting.set(userId, mine);
    if (!queued) mine.add(slot);
    try {
      const made = await this.create(parent, req, project, queued, slot);
      // Held until the thread's turn begins (`turn`), so a start right after this one still counts it.
      if (made.queued) mine.delete(slot);
      return made;
    } catch (err) {
      mine.delete(slot);
      this.slotFreed(userId);
      throw err;
    }
  }

  private async create(parent: ThreadContext, req: StartRequest, project: boolean, queued: boolean, slot: { pool?: Pool; thread?: string }): Promise<{ id: string; link: string; queued?: boolean; paused?: boolean; shared?: string; modelOff?: string }> {
    const userId = parent.user.id;
    const own = parent.view.own;
    // The store refuses a child of a child; the workspace refuses anything wider than the parent.
    const child = own.createThread({ interface: parent.interface, parent: parent.threadId, child: true, title: req.title.slice(0, 200) });
    Object.assign(slot, { pool: parent.pool, thread: child.id });
    let modelOff: string | undefined;
    try {
      const ws = this.o.workspace.settings(userId);
      const grants = ws.effective(parent.threadId).grants
        .filter((g) => !req.folders || req.folders.some((f) => f.replace(/\/+$/, "") === g.path.replace(/\/+$/, "")))
        .map((g) => (req.readOnly ? { ...g, writable: false } : g));
      if (req.folders && grants.length < req.folders.length) throw new Error("a child thread can only have folders its parent has");
      // Machines are reached through bash, which no folder, read-only or network narrowing covers: a narrowed child gets none.
      // Its repositories stay, read-only at the relay, so it can still clone, fetch and read the forge but never push.
      const noMachines = !!req.readOnly || !!req.folders || req.internet === false;
      const readRepos = () => ws.effective(parent.threadId).repositories.map((r) => ({ ...r, readOnly: true }));
      ws.inheritSettings(parent.threadId, child.id, parent.pool, { grants, ...(req.plan ? { mode: "plan" as const } : {}), ...(req.internet === false ? { internet: false } : {}), ...(noMachines ? { machines: [], repositories: readRepos(), mcpServers: [] } : {}) });
      // A thread that may write in a folder or has repositories works on its own branch (docs/workspace.md): unless it is a
      // base thread, each writable folder that is a repository gets a worktree, and one that isn't says why in its prompt.
      const ref = { userId, pool: parent.pool, threadId: child.id, ...(project ? { project: parent.threadId } : {}) };
      if (grants.some((g) => g.writable) || ws.effective(child.id).repositories.length) {
        ws.setThreadWork(child.id, { ...(req.base ? { base: true } : {}), worktrees: [] });
        if (!req.base) {
          const worktrees: import("@lyrica/core").Worktree[] = [];
          try {
            const target = this.o.workspace.targetFor(ref);
            const slug = (value: string) => value.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 50) || "thread";
            // Git metadata is outside the encrypted home: identifiers only, never conversation titles.
            const branch = `lyrica/${slug(parent.threadId)}/${slug(child.id)}`;
            // Process each grant separately: an ordinary folder must not prevent isolating a git repository.
            const reasons: string[] = [];
            for (const grant of grants.filter((g) => g.writable)) {
              try {
                const made = await makeWorktrees(target, [grant], child.id, 1, undefined, { branch, directory: `${await (target.worktreeRoot?.() ?? target.cwd())}/worktrees` });
                if (typeof made === "string") reasons.push(made); else worktrees.push(...made.flat());
              } catch (err) { reasons.push((err as Error).message); }
            }
            ws.setThread(child.id, parent.pool, { grants: worktreeGrants(grants, worktrees, true), ...(worktrees.length ? { machines: [], mcpServers: [] } : {}) });
            ws.setThreadWork(child.id, { worktrees, ...(reasons.length ? { reason: reasons.join("; ") } : {}) });
          } catch (err) {
            if (worktrees.length) await removeWorktrees(this.o.workspace.targetFor(ref), worktrees);
            ws.setThreadWork(child.id, { worktrees: [], reason: (err as Error).message });
          }
        }
      } else if (project && req.base) {
        ws.setThreadWork(child.id, { base: true, worktrees: [] });
      }
      this.o.models.inheritContext(this.o.models.callContext(userId, parent.pool, parent.threadId), child.id);
      // A cloud Dictation pick is consent for the thread it was made in: a new thread starts without it.
      this.o.models.setThreadModel(userId, parent.pool, child.id, "speech.transcribe");
      const chosen = project ? this.o.project?.(userId, parent.pool, parent.threadId) : undefined;
      // A model or preset named at the start beats the project's model (and its LoRAs, which go with a model).
      modelOff = this.applyNewThreadSettings(userId, parent.pool, child.id, own.getThread(parent.threadId)?.title || "a project", chosen, { model: !req.preset && !req.model, loras: !req.model });
      // A preset the person named: the child follows it alone, so the model picks it copied from its parent, which beat a preset, go.
      // Its local-only switch stays as inherited, and setThreadPreset refuses a general preset for a private or local-only child.
      if (req.preset) {
        const preset = this.presetNamed(userId, parent.pool, child.id, req.preset);
        for (const task of Object.keys(this.o.models.callContext(userId, parent.pool, child.id).overrides ?? {})) {
          this.o.models.setThreadModel(userId, parent.pool, child.id, task as import("@lyrica/core").Task);
        }
        this.o.models.setThreadPreset(userId, parent.pool, child.id, preset.id);
        // Refused here rather than at its first turn, so no child is left that can't talk.
        try { this.o.models.resolveModel("chat", this.o.models.callContext(userId, parent.pool, child.id)); }
        catch (err) { throw new Error(`the ${preset.name} preset has no model this thread can talk on: ${(err as Error).message}`); }
      }
      // A model the person named: the child talks on it. setThreadModel refuses a cloud model for a private or local-only child, before the child is kept.
      if (req.model) {
        const named = { offeringId: this.modelNamed(userId, parent.pool, child.id, req.model, true, latestPersonWords(own, parent.threadId)).id };
        this.o.models.setThreadModel(userId, parent.pool, child.id, "chat", named);
      }
    } catch (err) {
      await this.cleanupWorktrees(userId, parent.pool, child.id, true);
      own.forgetThread(child.id, "lyrica");
      throw err;
    }
    // Paused or hidden while its folders were set up: it waits for Resume, as a queued one does.
    const paused = project && !!this.o.paused?.(userId, parent.pool, parent.threadId);
    if (paused) queued = true;
    // The person's request, when the start carries one, opens the child's first message: their words, and the
    // brief that reads them — two parts, apart, so the thread can tell what was asked from what the chat makes of it.
    const first = req.request?.trim() ? handoff(req.request.trim(), req.task) : req.task;
    // A project's thread hangs off the first entry the calling turn writes.
    const anchor = project ? own.turnStartN(parent.threadId) : null;
    this.db(userId, (db) => db.prepare("INSERT INTO child_threads (pool, thread, parent, started_at, anchor, queued) VALUES (?, ?, ?, ?, ?, ?)")
      .run(parent.pool, child.id, parent.threadId, new Date().toISOString(), anchor, queued ? 1 : 0));
    const link = `#/u/${encodeURIComponent(userId)}/t/${parent.pool}/${encodeURIComponent(child.id)}`;
    // The one part of /shared it writes, for the agent's result to name: the rest is read-only to it.
    const { handover } = this.o.workspace.forThread({ userId, pool: parent.pool, threadId: child.id }).family();
    const facts = { ...(handover ? { shared: handover } : {}), ...(modelOff ? { modelOff } : {}) };
    if (queued) {
      this.queue.set(`${userId}/${parent.pool}/${child.id}`, { task: first, parent: parent.threadId });
      return { id: child.id, link, queued: true, ...(paused ? { paused } : {}), ...facts };
    }
    try {
      this.task(userId, parent.pool, child.id);
      // Its task is a message it owes an answer to, as a parent's message is.
      const at = this.o.host().get(userId, parent.pool, parent.threadId);
      this.unanswered.set(`${userId}/${parent.pool}/${child.id}`, { turn: at.turn, person: at.personTurn });
      await this.o.host().get(userId, parent.pool, child.id).send(first, { fromParent: parent.threadId });
    } catch (err) {
      this.tasked.delete(`${userId}/${parent.pool}/${child.id}`);
      // It never started: nothing is left of it.
      await this.o.host().forget(userId, parent.pool, child.id);
      await this.cleanupWorktrees(userId, parent.pool, child.id, true);
      this.forget(userId, parent.pool, [child.id]);
      own.forgetThread(child.id, "lyrica");
      this.o.models.forgetThread(userId, parent.pool, child.id);
      throw err;
    }
    return { id: child.id, link, ...facts };
  }

  /**
   * Start a thread: the user starts a project's thread from a message of the
   * project chat (`anchor`), with that message's text as its task, or with no
   * anchor, hanging under the chat's last message. Queued past the limit, like
   * a start of the agent's.
   */
  async startFrom(userId: string, pool: Pool, project: string, anchor: number | undefined, req: { title: string; task: string; request?: string; plan?: true }): Promise<string> {
    return this.asProjectChat(userId, pool, project, async (ctx) => {
      const made = await this.start(ctx, req);
      this.db(userId, (db) => db.prepare("UPDATE child_threads SET anchor = ? WHERE pool = ? AND thread = ?").run(anchor ?? null, pool, made.id));
      return made.id;
    });
  }

  /** A look's line to a thread (watch.ts): sent as the project chat's `threads message` sends it, marked as from the project chat. */
  tellFromProject(userId: string, pool: Pool, project: string, to: string, text: string): Promise<Delivery> {
    return this.asProjectChat(userId, pool, project, (ctx) => this.message(ctx, to, text, {}, false));
  }

  private async asProjectChat<T>(userId: string, pool: Pool, project: string, fn: (ctx: ThreadContext) => Promise<T>): Promise<T> {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const user = this.o.users.get(userId)!;
      return await fn({ user, pool, interface: view.own.getThread(project)!.interface, threadId: project, view, call: this.o.models.callContext(userId, pool, project) } as ThreadContext);
    } finally {
      view.close();
    }
  }

  /** A look's entry in the project chat, without a turn: as a delivery is stored. */
  storeLook(userId: string, pool: Pool, project: string, content: string, details: object): void {
    const ref = { user: { id: userId }, pool, threadId: project } as Parameters<Delegation["deliver"]>[0];
    const d = { ...details, id: randomBytes(8).toString("hex") };
    this.o.delegation.deliver(ref, content, d);
    this.o.host().delivered(userId, pool, project, content, d);
  }

  /** `task`: a parent's message is work its child reports back on; a look's line isn't. */
  async message(from: ThreadContext, to: string, text: string, opts: { needsYou?: boolean; question?: boolean; request?: string } = {}, task = true): Promise<Delivery> {
    const userId = from.user.id;
    let answers = false;
    // Only a checked forward carries the forward's heading, so a note can't pass the chat's words off as the person's.
    if (posesAsForward(text)) throw new Error(FORWARD_MARK_REFUSED);
    if (to === "parent") {
      const row = this.row(userId, from.pool, from.threadId);
      if (!row || !from.view.own.getThread(row.parent)) throw new Error("this thread's parent is gone");
      const t = this.tasked.get(`${userId}/${from.pool}/${from.threadId}`);
      if (t && !t.reported) {
        t.reported = true;
        this.owes(userId, from.pool, from.threadId, false);
      }
      this.reports.add(`${userId}/${from.pool}/${from.threadId}`);
      this.noticed.delete(`${userId}/${from.pool}/${from.threadId}`);
      const needsYou = !!opts.needsYou && !!from.view.own.getThread(row.parent)?.project;
      this.db(userId, (db) => db.prepare("UPDATE child_threads SET unseen = unseen + 1, needs_you = CASE WHEN ? THEN 1 ELSE needs_you END WHERE pool = ? AND thread = ?")
        .run(needsYou ? 1 : 0, from.pool, from.threadId));
      // The mention shows as the current title, so none is written beside it.
      const head = needsYou ? `Child thread [t:${from.threadId}] is waiting on the person` : `Update from child thread [t:${from.threadId}]`;
      const wakes = needsYou || !!opts.question;
      this.deliver(userId, from.pool, row.parent, `${head}:\n${text}`, from.threadId, needsYou ? "waiting" : "update", wakes ? "now" : "end");
      if (from.view.own.getThread(row.parent)?.project) this.o.updated?.(userId, from.pool, row.parent, from.threadId);
      return wakes ? "wakes" : "update";
    }
    const target = this.row(userId, from.pool, to);
    const mine = this.row(userId, from.pool, from.threadId);
    // In a project, its threads may write to each other; anything else only to the thread's own children.
    const sibling = !!mine && !!target && target.parent === mine.parent && target.thread !== mine.thread && !!from.view.own.getThread(mine.parent)?.project;
    if (!target || (target.parent !== from.threadId && !sibling)) throw new Error(`[t:${to}] isn't a child thread of this one${mine ? ", or another thread of this project" : ""}`);
    // The person's words, passed on: checked here, at the entry point, as a start's request is, so no caller can
    // talk words that aren't theirs into a thread as theirs (docs/delegation.md, "Messages with the person's words").
    if (opts.request !== undefined) {
      const words = opts.request.trim();
      cleanRequest(words);
      if (sibling || !from.view.own.getThread(from.threadId)?.project) throw new Error(FORWARD_SOURCE_REFUSED);
      if (!quotesPerson(words, personWords(from.view.own, from.threadId))) throw new Error(REQUEST_REFUSED);
      // Only the person's latest message here, written after the card opened, can answer it: typed words are new words.
      const card = from.view.own.openQuestion(to);
      const last = from.view.own.lastEntry(from.threadId, ["user"]);
      answers = quotesPerson(words, latestPersonWords(from.view.own, from.threadId)) && (!card || (!!last && last.createdAt > card.asked));
      text = forwarded(words, text);
    }
    if (this.o.paused?.(userId, from.pool, target.parent)) throw new Error("this project is paused; its threads take no messages until the person resumes it");
    if (target.queued) throw new Error(`[t:${to}] is queued and hasn't started; it starts when another thread finishes`);
    const host = this.o.host();
    const key = `${userId}/${from.pool}/${to}`;
    // Nothing changed for a child that hasn't answered a message from an earlier turn, with no word from the person since:
    // another would only repeat it. Several messages in one turn still go (a long one sent in parts), and so does any
    // after the person wrote here, or that forwards their words.
    const parent = host.get(userId, from.pool, from.threadId);
    const turn = !sibling && task ? { turn: parent.turn, person: parent.personTurn } : undefined;
    const sent = this.unanswered.get(key);
    if (turn && opts.request === undefined && sent && sent.turn !== turn.turn && sent.person === turn.person) {
      throw new Error(`[t:${to}] hasn't answered your last message, from an earlier turn, and neither it nor the person has said anything since, so nothing changed for it: send it nothing now. Its report wakes you.`);
    }
    this.o.messaged?.(userId, from.pool, from.threadId, to);
    if (turn) this.unanswered.set(key, turn);
    // Only the person answers what a thread waits on a card for: another thread's message is kept for later and starts nothing, so its yes can't stand in for theirs.
    // The person's latest words, forwarded and checked, answer a question card as their words typed in the thread do.
    // A permission card still takes their tap: a quote can't say which call it allows.
    if (answers && host.status(userId, from.pool, to) !== "waiting") this.questionClosed(userId, from.pool, to, "words");
    if (this.waitsOnPerson(userId, from, target)) {
      host.get(userId, from.pool, to).appendParent(text, from.threadId);
      return "held";
    }
    // A parent woken by this child answers it with a turn, for a few rounds; past that it's saved, so two threads can't keep each other going.
    const wake = this.parentWakes.get(`${userId}/${from.pool}/${from.threadId}`);
    if (wake?.running && wake.children.has(to) && host.get(userId, from.pool, from.threadId).childWakeTurn) {
      const n = (this.rounds.get(key) ?? 0) + 1;
      if (n > MAX_WAKE_ROUNDS) {
        host.get(userId, from.pool, to).appendParent(text, from.threadId);
        return "saved";
      }
      this.rounds.set(key, n);
    }
    if (target.resolved_at) this.setResolved(userId, from.pool, to, false);
    // Saying `needsYou` is attention, not a lock: the project chat's reply gets through, and settles it, so the card stops saying Waiting on you. A thread's own card held the message above; a sibling's answer doesn't settle it.
    if (!sibling && target.needs_you) {
      this.db(userId, (db) => db.prepare("UPDATE child_threads SET needs_you = 0 WHERE pool = ? AND thread = ?").run(from.pool, to));
      host.changed(userId, from.pool, target.parent, to);
    }
    if (task && !sibling) this.task(userId, from.pool, to);
    // An idle thread starts a turn, so the limit holds here too: past it, the message is saved and the thread wakes when a slot frees.
    const busy = host.busy(userId, from.pool, to);
    if (!busy && (this.waiting.has(key) || this.workingCount(userId) >= this.limits.concurrency)) {
      host.get(userId, from.pool, to).appendParent(text, from.threadId);
      this.waiting.set(key, { userId, pool: from.pool, thread: to, parent: target.parent });
      this.wakeWaiting(userId);
      return this.waiting.has(key) ? "queued" : "started";
    }
    try {
      await host.get(userId, from.pool, to).send(text, sibling ? { fromThread: from.threadId } : { fromParent: from.threadId });
    } catch (err) {
      // It never reached the child, so the child owes it no answer.
      if (turn) { if (sent) this.unanswered.set(key, sent); else this.unanswered.delete(key); }
      throw err;
    }
    return busy ? "running" : "started";
  }

  /**
   * The thread waits on something only the person can settle: a question
   * card is open (its own `ask`, or a root step), or a permission card
   * waits. Only the person's answer, words or Stop ends that; no other
   * thread can. A bare `needsYou` is the thread's own status line, not a
   * card, so its coordinator can still reach it (`message`).
   */
  private waitsOnPerson(userId: string, from: ThreadContext, target: Row): boolean {
    return !!from.view.own.openQuestion(target.thread) || this.o.host().status(userId, from.pool, target.thread) === "waiting";
  }

  /** The thread works on a task from its parent, and owes it a report. */
  private task(userId: string, pool: Pool, thread: string): void {
    this.tasked.set(`${userId}/${pool}/${thread}`, { reported: false });
    this.owes(userId, pool, thread, true);
  }

  /** The task is over: its parent was told, or nobody needs to be. */
  private endTask(userId: string, pool: Pool, thread: string): void {
    if (this.tasked.delete(`${userId}/${pool}/${thread}`)) this.owes(userId, pool, thread, false);
  }

  private owes(userId: string, pool: Pool, thread: string, owes: boolean): void {
    try {
      this.db(userId, (db) => db.prepare("UPDATE child_threads SET owes_report = ? WHERE pool = ? AND thread = ?").run(owes ? 1 : 0, pool, thread));
    } catch { /* locked */ }
  }

  /** A child's checks still fail after the last round: its parent hears when the turn ends, from lyricad rather than from the agent. */
  checksExhausted(userId: string, pool: Pool, thread: string, report: string): void {
    if (this.row(userId, pool, thread)) this.exhausted.set(`${userId}/${pool}/${thread}`, report);
  }

  /**
   * A child's turn ended and it is idle. On a task from its parent, the
   * parent is told, as an update is delivered, when it ended without a
   * message to the parent since the task began (its last message, as its
   * report), or with an error, which the note quotes as the person saw it
   * (`error`): an error once, until the child reports or the
   * person writes in it (`noticed`). A stopped turn tells nobody: whoever
   * stopped it knows. A turn the tool limits stopped (`limited`) wakes the
   * parent at once, task or none, so it looks and nudges the child on if
   * its work isn't done, instead of waiting on a thread that is idle. A
   * turn that ended because no model can answer now took nothing: its message
   * waits, and the turn it goes in reports.
   */
  ended(userId: string, pool: Pool, thread: string, how: "done" | "error" | "stopped" | "limited", error?: string): void {
    const key = `${userId}/${pool}/${thread}`;
    // An error from a plan's usage limit: the parent was told the child waits for the reset, so nobody is asked to nudge it.
    const planWait = this.planWaits.get(key);
    const waitsForPlan = how === "error" && planWait !== undefined && planWait > Date.now();
    const host = this.o.host().peek(userId, pool, thread);
    const held = how === "done" && !!host?.working;
    if (how !== "error" && !held) this.planWaits.delete(key);
    this.markStopped(userId, pool, thread, how === "stopped");
    const wake = this.parentWakes.get(key);
    if (wake?.running) {
      this.parentWakes.delete(key);
      // Reports that came during its own wake's turn without joining it wake it again, batched.
      for (const child of wake.late) this.queueParentWake(userId, pool, thread, child, "batch");
    }
    const reported = this.reports.delete(key);
    const t = this.tasked.get(key);
    if (how !== "error" && how !== "stopped" && reported) {
      const row = this.row(userId, pool, thread);
      if (row) this.queueParentWake(userId, pool, row.parent, thread, "batch");
    }
    const checks = this.exhausted.get(key);
    this.exhausted.delete(key);
    if (checks && how !== "stopped" && this.checksReport(userId, pool, thread, checks, t && !t.reported, how === "error", error)) {
      this.endTask(userId, pool, thread);
      if (how === "error") this.noticed.add(key);
      return;
    }
    if (how === "limited") {
      this.endTask(userId, pool, thread);
      let row: Row | undefined;
      try { row = this.row(userId, pool, thread); } catch { return; /* locked */ }
      if (!row) return;
      const last = this.lastReply(userId, pool, thread);
      this.deliver(userId, pool, row.parent, `Child thread [t:${thread}] stopped at its turn's tool limit, so its work may not be finished, and is idle. `
        + "Read it with threads read, and message it to go on if it isn't done." + (last ? `\n\nIts last message:\n${last}` : ""), thread, "update", "now");
      return;
    }
    this.drainWakes(userId);
    if (!t) return;
    if (held) {
      const ask = host!.contextQuestion;
      if (!ask) {
        // A plan's reset was told already (`planWaiting`).
        if (!this.planWaits.has(key)) t.waiting = { since: Date.now() };
        return;
      }
      let parent: string | undefined;
      try { parent = this.row(userId, pool, thread)?.parent; } catch { return; /* locked */ }
      if (parent) this.deliver(userId, pool, parent, `Child thread [t:${thread}] is waiting on the person:\nIt can't start until they enter the context window of ${ask.model} in that thread.`, thread, "waiting", "now");
      return;
    }
    // A progress pause: it waits on something that wakes it, so its report is what it says once the wait is over (`watchWaits`).
    if (how === "done" && !t.reported && this.pausing(userId, pool, thread)) {
      t.waiting = { since: Date.now() };
      return;
    }
    this.endTask(userId, pool, thread);
    if (how === "stopped" || waitsForPlan || (how === "done" && t.reported) || (how === "error" && this.noticed.has(key))) return;
    let row: Row | undefined;
    try { row = this.row(userId, pool, thread); } catch { return; /* locked */ }
    if (!row) return;
    // The child's last words count as the report it didn't send, marked so the parent knows.
    if (how === "done" && this.implicitReport(userId, pool, thread, row.parent)) return;
    if (how === "error") this.noticed.add(key);
    this.deliver(userId, pool, row.parent, how === "error"
      ? `Child thread [t:${thread}] stopped with an error, and is idle. Read it with threads read, or message it to go on.${errorLine(error)}`
      : `Child thread [t:${thread}] finished without a report, and is idle. Read it with threads read, or message it.`, thread, "update", how === "error" ? "now" : "batch");
  }

  /**
   * Whether a child's turn ended only to wait: it has something pending that will wake it (`waits`), and no
   * question card open, which its parent hears of as it is asked.
   */
  private pausing(userId: string, pool: Pool, thread: string): boolean {
    if (!this.o.waits) return false;
    try {
      const view = this.o.memory.openThreadView(userId, pool);
      try { if (view.own.openQuestion(thread)) return false; } finally { view.close(); }
      return this.o.waits(userId, pool, thread, Date.now()).length > 0;
    } catch { return false; /* locked */ }
  }

  /**
   * lyricad's tick: a child keeping its report while it waits (`ended`) that is idle with nothing left to wait
   * on, on two looks `WAIT_GRACE_MS` apart (a job's end wakes its thread a few seconds later), or that has waited
   * `WAIT_REPORT_MS`: its parent gets its last message as its report now, so a command that died without waking
   * it, or checks that never finish, can't leave the parent waiting on it for good. One whose message waits
   * for a model that long still owes its report: it answers by itself once a model can.
   */
  watchWaits(now = Date.now()): void {
    for (const [key, t] of this.tasked) {
      if (!t.waiting) continue;
      const [userId = "", pool, ...rest] = key.split("/") as [string, Pool, ...string[]];
      const thread = rest.join("/");
      if (this.locking.has(userId) || !this.recovered.has(userId)) continue;
      try {
        if (this.o.host().busy(userId, pool, thread) || this.waiting.has(key)) continue;
        const over = now - t.waiting.since >= WAIT_REPORT_MS;
        if (this.o.host().peek(userId, pool, thread)?.working) {
          const parent = over && this.row(userId, pool, thread)?.parent;
          if (!parent) continue;
          delete t.waiting;
          this.deliver(userId, pool, parent, `Child thread [t:${thread}] has waited ${Math.round(WAIT_REPORT_MS / 60_000)} minutes for a model that can answer. It carries on by itself once one can.`, thread, "update", "batch");
          continue;
        }
        const left = this.o.waits?.(userId, pool, thread, t.waiting.since) ?? [];
        if (left.length && !over) { delete t.waiting.clear; continue; }
        if (!left.length && (t.waiting.clear ??= now) > now - WAIT_GRACE_MS) continue;
        this.endTask(userId, pool, thread);
        const row = this.row(userId, pool, thread);
        if (!row) continue;
        if (!left.length) {
          if (!this.implicitReport(userId, pool, thread, row.parent)) {
            this.deliver(userId, pool, row.parent, `Child thread [t:${thread}] finished without a report, and is idle. Read it with threads read, or message it.`, thread, "update", "batch");
          }
          continue;
        }
        const last = this.lastReply(userId, pool, thread);
        const minutes = Math.round((now - t.waiting.since) / 60_000);
        this.db(userId, (db) => db.prepare("UPDATE child_threads SET unseen = unseen + 1 WHERE pool = ? AND thread = ?").run(pool, thread));
        this.deliver(userId, pool, row.parent, `Child thread [t:${thread}] has waited ${minutes} minutes on ${left.join(", ")} without a report, and is idle. `
          + "Read it with threads read, or message it." + (last ? `\n\nIts last message:\n${last}` : ""), thread, "update", "batch");
      } catch { /* locked meanwhile */ }
    }
  }

  /**
   * A thread waits for a plan's usage limit to reset (hosted.ts): a child's
   * parent is told once per reset, without a wake, since there is nothing to
   * do until then and a nudge would only be refused again.
   */
  planWaiting(userId: string, pool: Pool, thread: string, plan: string, until: number): void {
    const key = `${userId}/${pool}/${thread}`;
    if (this.planWaits.get(key) === until) return;
    this.planWaits.set(key, until);
    let row: Row | undefined;
    try { row = this.row(userId, pool, thread); } catch { return; /* locked */ }
    if (!row) return;
    const at = new Date(until).toISOString().slice(0, 16).replace("T", " ");
    this.deliver(userId, pool, row.parent, `Child thread [t:${thread}] is waiting for ${plan}'s usage limit, which resets at ${at} UTC; it carries on then by itself.`, thread);
  }

  /**
   * A child ended a turn whose checks ran out of rounds: the parent is told at
   * once which checks fail and how to tell the thread's work from its
   * environment, with the child's last reply when it owed a report. Returns
   * whether it was delivered.
   */
  private checksReport(userId: string, pool: Pool, thread: string, checks: string, owed: boolean | undefined, failed: boolean, error?: string): boolean {
    let row: Row | undefined;
    try { row = this.row(userId, pool, thread); } catch { return false; /* locked */ }
    if (!row) return false;
    const last = owed ? this.lastReply(userId, pool, thread) : undefined;
    const text = `Child thread [t:${thread}]'s checks still fail after ${CHECK_ROUNDS} rounds, so they stopped for this turn${failed ? ", and it then stopped with an error" : ""}:\n\n${checks}\n\n`
      + "Find out whether the failure is the thread's work or its environment: run the failing command here on the base branch. "
      + "If it fails there too, tell the thread to carry on with CI as the judge, save the known failure with remember, and tell the person; otherwise send the thread back to fix it."
      + (failed ? errorLine(error) : "") + (last ? `\n\nIts last message:\n${last}` : "");
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET unseen = unseen + 1 WHERE pool = ? AND thread = ?").run(pool, thread));
    this.deliver(userId, pool, row.parent, text, thread, "update", "now");
    return true;
  }

  /** A thread's last reply, capped as a report; none in an unlogged thread. */
  private lastReply(userId: string, pool: Pool, thread: string): string | undefined {
    const view = this.o.memory.openThreadView(userId, pool);
    let last: string | undefined;
    try {
      const e = view.own.getThread(thread)?.unlogged ? undefined : view.own.latestEntries(thread, 1)[0];
      if (e?.role === "assistant") last = e.text.trim();
    } finally { view.close(); }
    if (!last) return undefined;
    return last.length > IMPLICIT_REPORT_CHARS ? `${last.slice(0, IMPLICIT_REPORT_CHARS)}…` : last;
  }

  /**
   * A tasked child ended without a report: its last reply, if it has one,
   * goes to the parent as its report would, marked as not sent with report.
   * It brings no look (watch.ts): the person didn't write, and the child posted nothing.
   * Returns whether there was one.
   */
  private implicitReport(userId: string, pool: Pool, thread: string, parent: string): boolean {
    const text = this.lastReply(userId, pool, thread);
    if (!text) return false;
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET unseen = unseen + 1 WHERE pool = ? AND thread = ?").run(pool, thread));
    this.deliver(userId, pool, parent, `Child thread [t:${thread}] ended without a report; its last message, as its report:\n${text}`, thread, "update", "batch");
    return true;
  }

  /** A turn the person started (lyricad's onTurn): the idle watch may wake their project again. */
  personWrote(userId: string, pool: Pool, thread: string): void {
    try {
      const view = this.o.memory.openThreadView(userId, pool);
      try { const project = view.own.projectOf(thread); if (project) this.idleWakes.delete(`${userId}/${pool}/${project}`); } finally { view.close(); }
    } catch { /* locked */ }
  }

  /** A turn in a project ended: stopped, the idle watch leaves the project alone; any other end lets it watch again. */
  private markStopped(userId: string, pool: Pool, thread: string, stopped: boolean): void {
    let project: string | undefined;
    try {
      const view = this.o.memory.openThreadView(userId, pool);
      try { project = view.own.projectOf(thread); } finally { view.close(); }
    } catch { return; /* locked */ }
    if (!project) return;
    const key = `${userId}/${pool}/${project}`;
    if (stopped) this.stoppedProjects.add(key);
    else this.stoppedProjects.delete(key);
  }

  /**
   * lyricad's tick: a project with an unfinished checklist (its chat's or a
   * thread's) where nothing runs, waits or is queued, no question waits for
   * the person, and nothing was written for `IDLE_WATCH.ms` wakes its chat
   * with a note to carry on or say what it waits for. Never a paused or
   * hidden project, nor one whose last turn was stopped; at most
   * `IDLE_WATCH.wakes` times until the person writes in it (`personWrote`):
   * what its threads do meanwhile never resets that, so it can't run unattended.
   */
  watchIdle(now = new Date()): void {
    const host = this.o.host();
    if (host.draining) return;
    for (const userId of this.recovered) {
      if (this.locking.has(userId)) continue;
      try { this.watchUser(userId, now); } catch { /* locked meanwhile */ }
    }
  }

  private watchUser(userId: string, now: Date): void {
    const host = this.o.host();
    const rows = this.rows(userId);
    for (const pool of ["general", "private"] as const) {
      const due: string[] = [];
      const view = this.o.memory.openThreadView(userId, pool);
      try {
        for (const p of view.own.listThreads().filter((t) => t.project)) {
          const key = `${userId}/${pool}/${p.id}`;
          if (this.stoppedProjects.has(key) || this.o.paused?.(userId, pool, p.id) || host.busy(userId, pool, p.id) || this.parentWakes.has(key)) continue;
          const mine = rows.filter((r) => r.pool === pool && r.parent === p.id && !r.resolved_at);
          if (mine.some((r) => r.queued || r.needs_you || host.busy(userId, pool, r.thread) || this.waiting.has(`${userId}/${pool}/${r.thread}`))) continue;
          const threads = [p.id, ...mine.map((r) => r.thread)];
          if (threads.some((t) => view.own.openQuestion(t))) continue;
          if (!threads.some((t) => view.own.steps(t).some((s) => s.state !== "done"))) continue;
          // A command, CI or a wake-up will wake one of them: that's waiting, not stalled.
          if (threads.some((t) => this.waitsOn(userId, pool, t, view.own).waitsOn)) continue;
          const latest = (ts: string[]) => ts.map((t) => view.own.lastEntry(t)?.createdAt ?? "").reduce((a, b) => (a > b ? a : b), "");
          const last = latest(threads);
          if (!last || now.getTime() - Date.parse(last) < IDLE_WATCH.ms) continue;
          const n = this.idleWakes.get(key) ?? 0;
          if (n >= IDLE_WATCH.wakes) continue;
          this.idleWakes.set(key, n + 1);
          due.push(p.id);
        }
      } finally { view.close(); }
      for (const project of due) void host.get(userId, pool, project).wakeChild(IDLE_NOTE).catch(() => {});
    }
  }

  /** Stops a child's running turn, as Pause does: from its parent, or from the project chat. */
  async stop(from: ThreadContext, id: string): Promise<boolean> {
    const userId = from.user.id;
    const row = this.row(userId, from.pool, id);
    if (!row || row.parent !== from.threadId) throw new Error(`[t:${id}] isn't a child thread of this one`);
    this.endTask(userId, from.pool, id);
    const host = this.o.host();
    // One whose message waits for a model would start by itself later.
    if (!host.busy(userId, from.pool, id) && !host.peek(userId, from.pool, id)?.working) return false;
    // Its question stays open: only the person withdraws or answers it.
    await host.get(userId, from.pool, id).stop();
    this.turn(userId, from.pool, id, false);
    return true;
  }

  /** The agent's `threads later`: a wake-up for the thread it's in. */
  later(from: ThreadContext, minutes: number, note: string): { dueAt: string } {
    if (!this.o.wakeups) throw new Error("wake-ups aren't available here");
    return this.o.wakeups().set(from, minutes, note);
  }

  watch(from: ThreadContext, repo: string, number: number): Promise<string> {
    if (!this.o.watch) throw new Error("watching pull requests isn't available here");
    return this.o.watch(from.user.id, from.pool, from.threadId, repo, number);
  }

  watchable(from: ThreadContext): boolean {
    return !!this.o.watchable?.(from.user.id, from.threadId);
  }

  /** The agent's `threads later` with `cancel`. */
  cancelLater(from: ThreadContext): number {
    if (!this.o.wakeups) throw new Error("wake-ups aren't available here");
    return this.o.wakeups().cancel(from);
  }

  /** A script on one of the thread's machines, for a root step's card (docs/workspace.md, "Root steps"). */
  rootScript(from: ThreadContext, machine: string, path: string): Promise<{ bytes: Buffer; account: string; nixos?: boolean }> {
    const project = from.view.own.projectOf(from.threadId);
    return this.o.workspace.rootScript({ userId: from.user.id, pool: from.pool, threadId: from.threadId, ...(project ? { project } : {}) }, machine, path);
  }

  async asked(from: ThreadContext): Promise<void> {
    this.questionsChanged(from.user.id, from.pool, from.threadId);
    const t = from.view.own.getThread(from.threadId);
    if (t?.parent && from.view.own.getThread(t.parent)?.project) {
      const q = from.view.own.openQuestion(from.threadId)!;
      const ask = from.view.own.readAsk(from.threadId, q.n)!;
      await this.message(from, "parent", ask.question, { needsYou: true });
    }
  }

  questionsChanged(userId: string, pool: Pool, thread: string): void {
    const parent = this.parentOf(userId, pool, thread);
    if (parent) this.o.host().changed(userId, pool, parent, thread);
    this.o.host().peek(userId, pool, thread)?.publish({ type: "settings" });
  }

  questionClosed(userId: string, pool: Pool, thread: string, answer: "words" | "withdrawn"): void {
    const view = this.o.memory.openThreadView(userId, pool);
    let changed = false;
    try { changed = view.own.closeQuestion(thread, answer); } finally { view.close(); }
    if (changed) this.questionsChanged(userId, pool, thread);
  }

  /** The agent's `threads steps` changed this thread's checklist: its open views and its parent's card hear of it. */
  stepsChanged(from: ThreadContext): void {
    const host = this.o.host();
    host.peek(from.user.id, from.pool, from.threadId)?.publish({ type: "steps", steps: from.view.own.steps(from.threadId) });
    const parent = this.parentOf(from.user.id, from.pool, from.threadId);
    if (parent) host.changed(from.user.id, from.pool, parent, from.threadId);
  }

  /** Whether the user keeps the Checklists display switch on (the default); off, threads aren't offered `threads steps`. */
  checklistsOn(from: ThreadContext): boolean {
    return this.checklists(from.user.id);
  }

  zone(from: ThreadContext): string {
    const user = this.o.users.get(from.user.id);
    return zoneOf(user?.profile ?? from.user.profile);
  }

  /** The user's Checklists switch; off, no list or summary carries steps. */
  private checklists(userId: string): boolean {
    const row = this.o.users.userDb(userId).prepare("SELECT value FROM settings WHERE key = 'display'").get() as { value: string } | undefined;
    return !row || (JSON.parse(row.value) as { checklists?: boolean }).checklists !== false;
  }

  /**
   * Whether a wake-up may start a turn in the thread now. A child waits for
   * a slot under the at-once limit, unless its turn is running; a queued
   * thread waits for its start, and a paused or hidden project's thread, or
   * its project chat, for the project to resume.
   */
  mayWake(userId: string, pool: Pool, thread: string): boolean {
    const row = this.row(userId, pool, thread);
    if (!row) return !this.pausedProject(userId, pool, thread);
    if (row.queued || this.o.paused?.(userId, pool, row.parent)) return false;
    return this.o.host().busy(userId, pool, thread) || this.workingCount(userId) < this.limits.concurrency;
  }

  /** A project chat whose project is paused or hidden; false for any other thread. Locked counts as paused: nothing starts. */
  private pausedProject(userId: string, pool: Pool, thread: string): boolean {
    if (!this.o.paused) return false;
    try {
      const view = this.o.memory.openThreadView(userId, pool);
      try { if (!view.own.getThread(thread)?.project) return false; } finally { view.close(); }
    } catch { return true; }
    return this.o.paused(userId, pool, thread);
  }

  /** Routine turns share the child at-once budget, including standalone chats. */
  private readonly routineThreads = new Map<string, { userId: string; pool: Pool; thread: string }>();

  routineWaiting(userId: string, pool: Pool, thread: string): boolean {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const project = view.own.projectOf(thread);
      return !!this.row(userId, pool, thread)?.queued || !!(project && this.o.paused?.(userId, pool, project));
    } finally { view.close(); }
  }

  reserveRoutine(userId: string, pool: Pool, thread: string): { track(thread: string): void; release(): void } | undefined {
    if (this.routineWaiting(userId, pool, thread)) return;
    if (!this.mayWake(userId, pool, thread) || this.workingCount(userId) >= this.limits.concurrency) return;
    const slot: { pool?: Pool; thread?: string } = {};
    const mine = this.starting.get(userId) ?? new Set();
    this.starting.set(userId, mine);
    mine.add(slot);
    return {
      track: target => {
        Object.assign(slot, { pool, thread: target });
        this.routineThreads.set(`${userId}/${pool}/${target}`, { userId, pool, thread: target });
      },
      release: () => { mine.delete(slot); },
    };
  }

  /** A fresh thread in the source's project or thread list, with its privacy and workspace. */
  async routineThread(userId: string, pool: Pool, source: string, title?: string): Promise<string> {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const own = view.own;
      const from = own.getThread(source)!;
      const project = own.projectOf(source);
      const made = own.createThread({ interface: from.interface, ...(project ? { parent: project, child: true } : {}), ...(title ? { title } : {}), unlogged: from.unlogged });
      try {
        this.o.workspace.settings(userId).inheritSettings(source, made.id, pool);
        this.o.models.inheritContext(this.o.models.callContext(userId, pool, source), made.id);
        this.o.models.setThreadModel(userId, pool, made.id, "speech.transcribe");
        const chosen = project ? this.o.project?.(userId, pool, project) : undefined;
        this.applyNewThreadSettings(userId, pool, made.id, (project && own.getThread(project)?.title) || "a project", chosen);
        if (project) this.db(userId, db => db.prepare("INSERT INTO child_threads (pool, thread, parent, started_at) VALUES (?, ?, ?, ?)").run(pool, made.id, project, new Date().toISOString()));
        return made.id;
      } catch (err) {
        own.forgetThread(made.id, "lyrica");
        this.o.models.forgetThread(userId, pool, made.id);
        throw err;
      }
    } finally { view.close(); }
  }

  /** Whether a project's thread is resolved. */
  resolved(userId: string, pool: Pool, thread: string): boolean {
    return !!this.row(userId, pool, thread)?.resolved_at;
  }

  /** A wake-up fired in the thread: a resolved project thread reopens, as a message reopens it. */
  woke(userId: string, pool: Pool, thread: string): void {
    if (this.row(userId, pool, thread)?.resolved_at) this.setResolved(userId, pool, thread, false);
  }

  /** The thread's parent, if it is a child thread. */
  parentOf(userId: string, pool: Pool, thread: string): string | undefined {
    try { return this.row(userId, pool, thread)?.parent; } catch { return undefined; /* locked */ }
  }

  list(parent: ThreadContext): ChildInfo[] {
    const mine = this.row(parent.user.id, parent.pool, parent.threadId);
    // A project's thread sees the project's other threads.
    if (mine && parent.view.own.getThread(mine.parent)?.project) {
      return this.projectThreads(parent.user.id, parent.pool, mine.parent, parent.threadId).filter((c) => c.id !== parent.threadId).map(({ unseen: _u, anchor: _a, resolvedAt: _r, ...c }) => c);
    }
    if (parent.view.own.getThread(parent.threadId)?.project) {
      return this.projectThreads(parent.user.id, parent.pool, parent.threadId, parent.threadId).map(({ unseen: _u, anchor: _a, resolvedAt: _r, ...c }) => c);
    }
    return this.children(parent.user.id, parent.pool, parent.threadId).map(({ unseen: _u, ...c }) => c);
  }

  /** A project's threads, oldest first, with their state, anchor and unseen updates. */
  projectThreads(userId: string, pool: Pool, project: string, forModel?: string): ProjectThreadInfo[] {
    const view = this.o.memory.openThreadView(userId, pool);
    const on = this.checklists(userId);
    try {
      return this.rows(userId).filter((r) => r.pool === pool && r.parent === project && view.own.getThread(r.thread)).map((r) => {
        const t = view.own.getThread(r.thread)!;
        const status = this.o.host().status(userId, pool, r.thread);
        const work = this.o.workspace.settings(userId).threadWork(r.thread);
        const reason = work?.reason;
        const worktrees = work && !work.cleaned ? work.worktrees.map((w) => ({ branch: w.branch, path: w.path })) : [];
        const state = stateOf(r, status);
        const hold = state === "idle" ? this.o.held?.(userId, pool, r.thread) : undefined;
        // The UI is the owner's; a model's view must respect the waiting thread's privacy.
        const approval = state === "waiting" && status === "waiting" && (!forModel || (!t.unlogged && (
          !isRestricted(this.o.models.callContext(userId, pool, r.thread)) || isRestricted(this.o.models.callContext(userId, pool, forModel))
        ))) ? waitingApproval(this.o.host().approvals(userId, pool, r.thread)) : undefined;
        return {
          id: r.thread, ...(t.title ? { title: t.title } : {}), status, state: hold ? "held" : state, ...(hold ? { held: { thread: hold.other, ...(view.own.getThread(hold.other)?.title ? { title: view.own.getThread(hold.other)!.title! } : {}), path: hold.path } } : {}), ...(r.needs_you ? { needsYou: true } : {}),
          ...(approval ? { approval } : {}), ...(reason ? { worktreeReason: reason } : {}), ...(worktrees.length ? { worktrees } : {}), ...(state === "idle" && !hold ? this.waitsOn(userId, pool, r.thread, view.own) : {}),
          updatedAt: view.own.lastEntry(r.thread)?.createdAt ?? t.createdAt, unseen: r.unseen, ...(on ? stepsOf(view.own.steps(r.thread)) : {}),
          ...(r.anchor !== null ? { anchor: r.anchor } : {}), ...(r.resolved_at ? { resolvedAt: r.resolved_at } : {}),
        };
      });
    } finally {
      view.close();
    }
  }

  /** What an idle thread waits on that will wake it, for its card and its line. */
  private waitsOn(userId: string, pool: Pool, thread: string, own?: PoolStore): { waitsOn?: string[] } {
    let waits: string[] = [];
    try { waits = this.o.waits?.(userId, pool, thread, undefined, own) ?? []; } catch { /* locked meanwhile */ }
    return waits.length ? { waitsOn: waits } : {};
  }

  /** A project's threads for the agent's project section: open ones a line each with what they wait on; resolved ones only counted. */
  projectLines(userId: string, pool: Pool, project: string): string | undefined {
    const all = this.projectThreads(userId, pool, project, project);
    const open = all.filter((t) => t.state !== "resolved");
    const resolved = all.length - open.length;
    const lines = open.map((t) => `- [t:${t.id}] ${t.title ? JSON.stringify(t.title) : "(untitled)"}: ${t.needsYou ? "waiting on the person" : t.status === "waiting" ? `waiting for an approval${t.approval ? `: ${t.approval}` : ""}` : t.waitsOn ? `idle, waiting on ${t.waitsOn.join(", ")}` : t.state}, last active ${t.updatedAt}`);
    if (resolved) lines.push(`- ${resolved} resolved`);
    return lines.join("\n") || undefined;
  }

  /**
   * Resolves or reopens a project's thread, from the agent's tool. A thread resolves
   * only itself; the project chat any of its threads. Work no remote has
   * stops a resolve unless forced, since no thread would go on with it.
   */
  async resolve(from: ThreadContext, id: string | undefined, resolved: boolean, force = false): Promise<void> {
    const userId = from.user.id;
    const target = id ?? from.threadId;
    const row = this.row(userId, from.pool, target);
    if (!row || !from.view.own.getThread(row.parent)?.project) throw new Error(`[t:${target}] isn't a thread of a project`);
    if (id !== undefined && row.parent !== from.threadId) throw new Error(`[t:${target}] isn't a thread of this project`);
    if (resolved && target !== from.threadId && !row.resolved_at && this.waitsOnPerson(userId, from, row)) {
      throw new Error(`[t:${target}] waits on the person's answer, and only the person can answer it or set it aside. Tell them what it needs.`);
    }
    if (resolved && !force && !row.resolved_at) {
      const unsaved = await this.o.workspace.unsavedWork({ userId, pool: from.pool, threadId: target });
      if (unsaved.length) {
        throw new Error(`${id ? `[t:${target}]` : "This thread"} has work no remote has:\n${unsaved.join("\n")}\n`
          + `${id ? "To go on with it, send that thread what to do next with threads message" : "Commit and push it, or say in your report where it is"}; resolving sets it aside, so only resolve with force: true if it isn't wanted.`);
      }
    }
    return this.setResolved(userId, from.pool, target, resolved);
  }

  /** Resolved (or reopened). Resolving clears waiting on the user; the parent's open views see the change. */
  setResolved(userId: string, pool: Pool, thread: string, resolved: boolean): Promise<void> {
    const row = this.row(userId, pool, thread);
    if (!row) throw new Error(`[t:${thread}] isn't a thread of a project`);
    if (resolved) {
      this.questionClosed(userId, pool, thread, "withdrawn");
      // A held approval goes with it: Resolve ends what waits on the person (DESIGN.md, Machines).
      this.o.host().withdrawHeld(userId, pool, thread);
      // So does a wait: for a slot, or for a model, whose message stays in the thread unanswered.
      this.waiting.delete(`${userId}/${pool}/${thread}`);
      const hosted = this.o.host().peek(userId, pool, thread);
      if (hosted?.working && !hosted.busy) {
        this.endTask(userId, pool, thread);
        void hosted.stop().catch((err: Error) => this.o.log?.(`ending a resolved thread's wait failed: ${err.name}`));
      }
    }
    this.db(userId, (db) => db.prepare(`UPDATE child_threads SET resolved_at = ?${resolved ? ", needs_you = 0" : ""} WHERE pool = ? AND thread = ?`)
      .run(resolved ? new Date().toISOString() : null, pool, thread));
    this.o.host().changed(userId, pool, row.parent, thread);
    const key = `${userId}/${pool}/${thread}`;
    if (!resolved) { this.cleanupAfterTurn.delete(key); return Promise.resolve(); }
    // A thread resolving itself mid-turn keeps its worktree and packages until the turn ends.
    if (this.o.host().status(userId, pool, thread) !== "idle") { this.cleanupAfterTurn.add(key); return Promise.resolve(); }
    return this.cleanupResolved(userId, pool, thread);
  }

  /** What a resolved thread gives back: its worktrees (branches kept), the packages its clones' installs made and its lasting /tmp. */
  private cleanupResolved(userId: string, pool: Pool, thread: string): Promise<void> {
    const work = this.o.workspace.settings(userId).threadWork(thread);
    const worktrees = work?.worktrees.length && !work.cleaned ? this.cleanupWorktrees(userId, pool, thread) : Promise.resolve();
    // A removal that fails is said in the log; the nightly sweep tries again.
    const packages = this.o.workspace.removePackages({ userId, pool, threadId: thread })
      .then(() => undefined, (err: Error) => this.o.log?.(`removing a resolved thread's packages failed: ${err.message}`));
    // Git's sandbox needs the thread's /tmp, so that goes last, unless the thread was reopened meanwhile.
    const tmp = worktrees.then(async () => {
      if (this.row(userId, pool, thread)?.resolved_at && this.o.host().status(userId, pool, thread) === "idle") await this.o.workspace.emptyTmp({ userId, pool, threadId: thread });
    }).then(() => undefined, (err: Error) => this.o.log?.(`emptying a resolved thread's /tmp failed: ${err.message}`));
    return Promise.all([worktrees, packages, tmp]).then(() => undefined);
  }

  /**
   * Threads whose packages the nightly sweep may remove: a project's thread
   * that is resolved, and a thread outside any project (or a thread of a
   * plain thread) whose last entry is older than AUTO_RESOLVE_DAYS, since
   * those never resolve. Never a project chat, a subagent or a thread that
   * is working. With `only`, whether that one thread is such a thread now:
   * the sweep asks again just before each removal, in the same tick.
   */
  idleWork(userId: string, now = new Date(), only?: { pool: Pool; thread: string }): { pool: Pool; thread: string }[] {
    const cutoff = new Date(now.getTime() - AUTO_RESOLVE_DAYS * 86_400_000).toISOString();
    const rows = this.rows(userId);
    const out: { pool: Pool; thread: string }[] = [];
    for (const pool of only ? [only.pool] : ["general", "private"] as const) {
      const view = this.o.memory.openThreadView(userId, pool);
      try {
        const byThread = new Map(rows.filter((r) => r.pool === pool).map((r) => [r.thread, r]));
        const threads = only ? [view.own.getThread(only.thread)].filter((t) => !!t) : view.own.listThreads({ includeHidden: true });
        for (const t of threads) {
          if (t.project || t.subagent || this.o.host().status(userId, pool, t.id) !== "idle") continue;
          const r = byThread.get(t.id);
          if (r?.queued) continue;
          if (r && view.own.getThread(r.parent)?.project) { if (r.resolved_at) out.push({ pool, thread: t.id }); continue; }
          if ((view.own.lastEntry(t.id)?.createdAt ?? t.createdAt) < cutoff) out.push({ pool, thread: t.id });
        }
      } finally {
        view.close();
      }
    }
    return out;
  }

  /** The user wrote in the thread: it no longer waits on them, and a resolved thread reopens. */
  userWrote(userId: string, pool: Pool, thread: string): void {
    this.questionClosed(userId, pool, thread, "words");
    this.noticed.delete(`${userId}/${pool}/${thread}`);
    this.rounds.delete(`${userId}/${pool}/${thread}`);
    for (const r of this.rows(userId)) if (r.pool === pool && r.parent === thread) this.rounds.delete(`${userId}/${pool}/${r.thread}`);
    const row = this.row(userId, pool, thread);
    if (!row || (!row.needs_you && !row.resolved_at)) return;
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET needs_you = 0, resolved_at = NULL WHERE pool = ? AND thread = ?").run(pool, thread));
    this.o.host().changed(userId, pool, row.parent, thread);
  }

  draft(from: ThreadContext, change: { instructions: string }): void {
    if (!from.view.own.getThread(from.threadId)?.project || !this.o.draft) throw new Error("draft is for a project chat");
    this.o.draft(from.user.id, from.pool, from.threadId, change);
    this.o.host().peek(from.user.id, from.pool, from.threadId)?.publish({ type: "settings" });
  }

  instructions(from: ThreadContext, change: { text?: string; askFirst?: true }): InstructionsResult {
    if (!from.view.own.getThread(from.threadId)?.project || !this.o.instructions) throw new Error("instructions is for a project chat");
    const result = this.o.instructions(from.user.id, from.pool, from.threadId, change);
    this.o.host().peek(from.user.id, from.pool, from.threadId)?.publish({ type: "settings" });
    return result;
  }

  /** A branch made in a project: a thread of the project, hanging at `anchor`. */
  adopt(userId: string, pool: Pool, thread: string, project: string, anchor: number | undefined): void {
    this.db(userId, (db) => db.prepare("INSERT OR IGNORE INTO child_threads (pool, thread, parent, started_at, anchor) VALUES (?, ?, ?, ?, ?)")
      .run(pool, thread, project, new Date().toISOString(), anchor ?? null));
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET parent = ?, anchor = ? WHERE pool = ? AND thread = ?").run(project, anchor ?? null, pool, thread));
    const queued = this.queue.get(`${userId}/${pool}/${thread}`);
    if (queued) queued.parent = project;
    this.o.host().changed(userId, pool, project, thread);
  }

  /** Where a project's thread hangs in the project chat, if it does. */
  anchorOf(userId: string, pool: Pool, thread: string): number | undefined {
    return this.row(userId, pool, thread)?.anchor ?? undefined;
  }

  /** A rewind of the parent from entry `fromN`: threads anchored there or later lose their anchor, and stay. */
  unanchor(userId: string, pool: Pool, parent: string, fromN: number): void {
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET anchor = NULL WHERE pool = ? AND parent = ? AND anchor >= ?").run(pool, parent, fromN));
  }

  /** The nightly tick: a project's threads idle for AUTO_RESOLVE_DAYS are resolved. Returns how many. */
  autoResolve(userId: string, now = new Date()): number {
    const cutoff = new Date(now.getTime() - AUTO_RESOLVE_DAYS * 86_400_000).toISOString();
    let n = 0;
    for (const pool of ["general", "private"] as const) {
      const view = this.o.memory.openThreadView(userId, pool);
      try {
        for (const r of this.rows(userId)) {
          if (r.pool !== pool || r.resolved_at || r.queued || !view.own.getThread(r.parent)?.project) continue;
          if (this.o.host().status(userId, pool, r.thread) !== "idle") continue;
          const t = view.own.getThread(r.thread);
          if (!t || (view.own.lastEntry(r.thread)?.createdAt ?? t.createdAt) >= cutoff) continue;
          this.setResolved(userId, pool, r.thread, true);
          n++;
        }
      } finally {
        view.close();
      }
    }
    return n;
  }

  /** Paused or hidden: the project's working threads stop, and each is idle. */
  async stopProject(userId: string, pool: Pool, project: string): Promise<void> {
    const host = this.o.host();
    const working = this.rows(userId).filter((r) => r.pool === pool && r.parent === project && host.busy(userId, pool, r.thread));
    await Promise.all(working.map((r) => host.get(userId, r.pool, r.thread).stop()));
    for (const r of working) this.turn(userId, r.pool, r.thread, false);
  }

  /** A thread's children, with what the sidebar shows: status and unseen updates. */
  children(userId: string, pool: Pool, parent: string): (ChildInfo & { unseen: number })[] {
    const view = this.o.memory.openThreadView(userId, pool);
    const on = this.checklists(userId);
    try {
      return this.rows(userId).filter((r) => r.pool === pool && r.parent === parent && view.own.getThread(r.thread)).map((r) => {
        const t = view.own.getThread(r.thread)!;
        const status = this.o.host().status(userId, pool, r.thread);
        return {
          id: r.thread, ...(t.title ? { title: t.title } : {}), status,
          ...(status === "idle" && !r.resolved_at ? this.waitsOn(userId, pool, r.thread, view.own) : {}),
          updatedAt: view.own.lastEntry(r.thread)?.createdAt ?? t.createdAt, unseen: r.unseen, ...(on ? stepsOf(view.own.steps(r.thread)) : {}),
        };
      });
    } finally {
      view.close();
    }
  }

  /** Status and unseen updates for each of the user's child threads, by thread. */
  info(userId: string): Map<string, { status: ChildInfo["status"]; unseen: number }> {
    return new Map(this.rows(userId).map((r) => [`${r.pool}/${r.thread}`, { status: this.o.host().status(userId, r.pool, r.thread), unseen: r.unseen }]));
  }

  /** The user opened the child thread: its updates are seen. */
  seen(userId: string, pool: Pool, thread: string): void {
    this.db(userId, (db) => db.prepare("UPDATE child_threads SET unseen = 0 WHERE pool = ? AND thread = ? AND unseen > 0").run(pool, thread));
  }

  /** A hosted thread's turn started or ended. Only children are recorded. */
  turn(userId: string, pool: Pool, thread: string, working: boolean): void {
    for (const slot of this.starting.get(userId) ?? []) if (slot.pool === pool && slot.thread === thread) this.starting.get(userId)!.delete(slot);
    try {
      this.db(userId, (db) => db.prepare("UPDATE child_threads SET working = ? WHERE pool = ? AND thread = ?").run(working ? 1 : 0, pool, thread));
      const row = this.row(userId, pool, thread);
      if (row) this.o.host().changed(userId, pool, row.parent, thread);
    } catch { /* locked meanwhile; recover() catches it up */ }
    if (!working) {
      this.routineThreads.delete(`${userId}/${pool}/${thread}`);
      if (this.cleanupAfterTurn.delete(`${userId}/${pool}/${thread}`)) {
        let resolved = false;
        try { resolved = !!this.row(userId, pool, thread)?.resolved_at; } catch { /* locked */ }
        if (resolved) void this.cleanupResolved(userId, pool, thread);
      }
      this.slotFreed(userId);
    }
  }

  /** What waits for a slot goes on, while slots last: threads holding saved messages, then queued ones. */
  private slotFreed(userId: string): void {
    this.wakeWaiting(userId);
    this.startQueued(userId);
  }

  /** Whether a project is paused or hidden. */
  stopped(userId: string, pool: Pool, project: string): boolean {
    return !!this.o.paused?.(userId, pool, project);
  }

  /** A project was resumed or shown again: its queued threads may start. */
  resume(userId: string): void {
    this.slotFreed(userId);
    this.drainWakes(userId);
  }

  /** Threads holding saved messages wake, oldest first, while slots last. */
  private wakeWaiting(userId: string): void {
    if (this.locking.has(userId)) return;
    for (const [key, w] of this.waiting) {
      if (w.userId !== userId) continue;
      try {
        if (this.o.paused?.(userId, w.pool, w.parent) || this.o.host().busy(userId, w.pool, w.thread)) continue;
        if (this.workingCount(userId) >= this.limits.concurrency) return;
        this.waiting.delete(key);
        const slot = { pool: w.pool, thread: w.thread };
        const mine = this.starting.get(userId) ?? new Set();
        this.starting.set(userId, mine);
        mine.add(slot);
        // The slot goes when its turn starts (`turn`), or here if none did.
        void this.o.host().get(userId, w.pool, w.thread).wakeChild("Read the messages above, sent while you were waiting for a free slot, and go on.")
          .catch(() => {}).finally(() => { if (!this.o.host().busy(userId, w.pool, w.thread)) mine.delete(slot); });
      } catch { return; /* locked; the saved messages remain */ }
    }
  }

  /** The queued threads of projects that aren't paused or hidden start, oldest first, while slots last. */
  private startQueued(userId: string): void {
    // Lock frees slots by stopping what runs: nothing starts into it (`lock`).
    while (!this.locking.has(userId)) {
      let next: Row | undefined, q: { task: string; parent: string };
      try {
        if (this.workingCount(userId) >= this.limits.concurrency) return;
        next = this.rows(userId).find((r) => r.queued && !r.resolved_at && this.queue.has(`${userId}/${r.pool}/${r.thread}`) && !this.o.paused?.(userId, r.pool, r.parent));
        if (!next) return;
        const { pool, thread } = next;
        this.db(userId, (db) => db.prepare("UPDATE child_threads SET queued = 0 WHERE pool = ? AND thread = ?").run(pool, thread));
        const key = `${userId}/${pool}/${thread}`;
        q = this.queue.get(key)!;
        this.queue.delete(key);
      } catch { return; /* locked */ }
      // Counted at once, until its turn begins (`turn`), so this can't pass the limit.
      const slot = { pool: next.pool, thread: next.thread };
      const mine = this.starting.get(userId) ?? new Set();
      this.starting.set(userId, mine);
      mine.add(slot);
      void this.startNow(userId, next, q).then((started) => {
        // One held for a model holds no slot.
        if (!this.o.host().busy(userId, slot.pool, slot.thread)) mine.delete(slot);
        if (!started) this.slotFreed(userId);
      });
    }
  }

  /** Starts one queued thread. False, and its parent is told, when it couldn't. */
  private async startNow(userId: string, next: Row, q: { task: string; parent: string }): Promise<boolean> {
    try {
      this.task(userId, next.pool, next.thread);
      await this.o.host().get(userId, next.pool, next.thread).send(q.task, { fromParent: q.parent });
      return true;
    } catch {
      this.endTask(userId, next.pool, next.thread);
      this.deliver(userId, next.pool, next.parent, `Queued thread [t:${next.thread}] couldn't start, and is idle. Message it to go on.`, next.thread, "update", "now");
      return false;
    }
  }

  /**
   * Lock: stops the user's working children, and tells each parent, also of
   * those queued or waiting for a slot, whose tasks and places are held only
   * in memory. Before the key goes. A parent mid-turn is stopped first, as
   * Lock would stop it anyway, so the note is stored rather than left waiting for a next turn. Waits for turns no longer than `late`.
   */
  async lock(userId: string, late?: Promise<void>): Promise<void> {
    this.locking.add(userId);
    try {
      await this.stopAll(userId, late);
    } finally {
      // Also when a write failed (a full disk): left set, nothing would start after the next login.
      this.locking.delete(userId);
    }
  }

  /** The work of `lock`. */
  private async stopAll(userId: string, late?: Promise<void>): Promise<void> {
    for (const [key, w] of this.parentWakes) if (w.userId === userId) this.parentWakes.delete(key);
    const host = this.o.host();
    const rows = this.rows(userId);
    const working = rows.filter((r) => host.busy(userId, r.pool, r.thread));
    const waited = rows.filter((r) => !working.includes(r) && this.waiting.has(`${userId}/${r.pool}/${r.thread}`));
    for (const [key, w] of this.waiting) if (w.userId === userId) this.waiting.delete(key);
    await inTime(Promise.all(working.map((r) => host.get(userId, r.pool, r.thread).stop())), late);
    const parents = [...new Map([...working, ...waited, ...rows.filter((r) => r.queued)].map((r) => [`${r.pool}/${r.parent}`, r])).values()].filter((r) => host.busy(userId, r.pool, r.parent));
    await inTime(Promise.all(parents.map(async (r) => { const p = host.get(userId, r.pool, r.parent); await p.stop(); await p.settled(); })), late);
    this.idle(userId, [...working, ...waited], "was stopped when the user locked Lyrica");
    for (const key of this.queue.keys()) if (key.startsWith(`${userId}/`)) this.queue.delete(key);
    this.unqueue(userId, "before the user locked Lyrica");
    for (const [key, w] of this.parentWakes) if (w.userId === userId) this.parentWakes.delete(key);
  }

  /** A project thread for the same task (its title) that is still open goes on there, keeping its work, rather than starting over beside it. */
  private checkSameTask(userId: string, parent: ThreadContext, title: string): void {
    // The same title, or one naming the same pull request or issue (#542), however the rest is worded.
    const refs = (t: string) => new Set(t.match(/#\d+\b/g) ?? []);
    const mine = refs(title);
    const same = (t: string | undefined) => !!t && (t.trim().toLowerCase() === title.trim().toLowerCase() || [...refs(t)].some((r) => mine.has(r)));
    const open = this.rows(userId).find((r) => r.pool === parent.pool && r.parent === parent.threadId && !r.resolved_at && same(parent.view.own.getThread(r.thread)?.title));
    if (open) throw new Error(`[t:${open.thread}] is already open for this task, with its work so far: send it what to do next with threads message`);
  }

  /**
   * Removes a thread's worktrees, keeping their branches: on resolve, keeping one with changes that weren't committed;
   * when the thread is forgotten (`forget`), all of them, saying nothing, since its parent may be going too.
   */
  cleanupWorktrees(userId: string, pool: Pool, thread: string, forget = false): Promise<void> {
    const key = `${userId}/${pool}/${thread}`;
    this.cleanupAfterTurn.delete(key);
    const active = this.cleaning.get(key);
    if (active && !forget) return active;
    const ws = this.o.workspace.settings(userId);
    const work = ws.threadWork(thread);
    if (!work?.worktrees.length || (work.cleaned && !forget)) return active ?? Promise.resolve();
    const row = forget ? undefined : this.row(userId, pool, thread);
    const job = (async () => {
      await active;
      try {
        const note = await this.o.workspace.removeThreadWorktrees({ userId, pool, threadId: thread }, forget);
        if (row) this.deliver(userId, pool, row.parent, `Worktrees for [t:${thread}]:\n${note}`, thread);
      } catch (err) {
        this.o.log?.(`removing a thread's worktrees failed: ${(err as Error).message}`);
        if (row) this.deliver(userId, pool, row.parent, `Worktrees for [t:${thread}] were kept: cleanup could not run.\n${work.worktrees.map((w) => w.path).join("\n")}`, thread);
      }
    })().finally(() => this.cleaning.delete(key));
    this.cleaning.set(key, job);
    return job;
  }

  /** Drops the records of forgotten threads, and of the children they kept, which are threads of their own now. */
  forget(userId: string, pool: Pool, threads: string[]): void {
    for (const t of threads) { this.parentWakes.delete(`${userId}/${pool}/${t}`); this.waiting.delete(`${userId}/${pool}/${t}`); this.queue.delete(`${userId}/${pool}/${t}`); this.rounds.delete(`${userId}/${pool}/${t}`); this.unanswered.delete(`${userId}/${pool}/${t}`); this.reports.delete(`${userId}/${pool}/${t}`); this.tasked.delete(`${userId}/${pool}/${t}`); this.noticed.delete(`${userId}/${pool}/${t}`); this.idleWakes.delete(`${userId}/${pool}/${t}`); this.stoppedProjects.delete(`${userId}/${pool}/${t}`); }
    this.db(userId, (db) => db.prepare("DELETE FROM child_threads WHERE pool = @pool AND (thread IN (SELECT value FROM json_each(@t)) OR parent IN (SELECT value FROM json_each(@t)))")
      .run({ pool, t: JSON.stringify(threads) }));
    this.slotFreed(userId);
  }

  /** A child the user cut loose from its parent (POST …/detach): its record goes, so it neither reports to nor is counted under the parent. */
  detach(userId: string, pool: Pool, thread: string): void {
    const k = `${userId}/${pool}/${thread}`;
    this.rounds.delete(k); this.tasked.delete(k); this.noticed.delete(k); this.exhausted.delete(k); this.planWaits.delete(k);
    this.db(userId, (db) => db.prepare("DELETE FROM child_threads WHERE pool = ? AND thread = ?").run(pool, thread));
    this.slotFreed(userId);
  }

  /**
   * At unlock: children a restart left working are idle now, never resumed
   * here, since a turn cut off partway may have done half of something. Each
   * says so under its cut-off reply, and its parent is told and woken, to
   * message the ones that should go on. Once per user per process. Idle ones
   * that still owe a report keep owing it, whatever they waited on
   * (`watchWaits`). Then, at each unlock, a parent whose wake went with the
   * restart or Lock is woken for the notices it hasn't answered.
   */
  recover(userId: string): void {
    if (!this.recovered.has(userId)) this.recoverChildren(userId);
    const parents = new Map<string, { pool: Pool; parent: string; children: Set<string> }>();
    for (const r of this.rows(userId)) {
      const key = `${r.pool}/${r.parent}`;
      if (!parents.has(key)) parents.set(key, { pool: r.pool, parent: r.parent, children: new Set() });
      parents.get(key)!.children.add(r.thread);
    }
    for (const { pool, parent, children } of parents.values()) {
      const child = this.missedWake(userId, pool, parent, children);
      if (child) this.queueParentWake(userId, pool, parent, child, "now");
    }
  }

  private recoverChildren(userId: string): void {
    const rows = this.rows(userId);
    const cut = rows.filter((r) => r.working && !this.o.host().busy(userId, r.pool, r.thread));
    for (const r of rows) {
      if (!r.owes_report) continue;
      if (cut.includes(r)) this.owes(userId, r.pool, r.thread, false); // its parent is told below
      else this.tasked.set(`${userId}/${r.pool}/${r.thread}`, { reported: false, waiting: { since: Date.now() } });
    }
    for (const r of cut) {
      try {
        const view = this.o.memory.openThreadView(userId, r.pool);
        try {
          if (view.own.getThread(r.thread)) appendNotice(view.own, r.thread, INTERRUPTED_NOTICE, INTERRUPTED);
        } finally {
          view.close();
        }
      } catch { /* locked meanwhile */ }
    }
    this.idle(userId, cut, "was interrupted when Lyrica restarted", true);
    this.unqueue(userId, "before Lyrica restarted", "now");
    this.recovered.add(userId);
  }

  /** Queued threads whose task, held in memory only, is gone: they are there, but haven't started, and each parent is told. */
  private unqueue(userId: string, before: string, wake?: "now"): void {
    const lost = this.rows(userId).filter((r) => r.queued && !this.queue.has(`${userId}/${r.pool}/${r.thread}`));
    this.db(userId, (db) => { for (const r of lost) db.prepare("UPDATE child_threads SET queued = 0 WHERE pool = ? AND thread = ?").run(r.pool, r.thread); });
    for (const r of lost) this.deliver(userId, r.pool, r.parent, `Queued thread [t:${r.thread}] didn't start ${before}, and is idle. Message it to start it.`, r.thread, "update", wake);
  }

  /** Child threads one request may start: the project's Thread starts in a project chat, else the default. */
  perRequest(from: ThreadContext): number {
    const own = from.view.own.getThread(from.threadId)?.project ? this.o.project?.(from.user.id, from.pool, from.threadId).starts : undefined;
    return own ?? this.defaultPerRequest(from.user.id, from.pool, from.threadId);
  }

  /** Without a project's own number: more on a cloud model, which uses no local GPU. */
  defaultPerRequest(userId: string, pool: Pool, thread: string): number {
    return this.cloud(userId, pool, thread) ? this.limits.cloudPerRequest : this.limits.perRequest;
  }

  /** Whether the thread's model runs in the cloud now; a thread with no usable model counts as local. */
  private cloud(userId: string, pool: Pool, thread: string): boolean {
    try {
      return this.o.models.resolve("chat", this.o.models.callContext(userId, pool, thread)).endpoint.kind === "cloud";
    } catch { return false; }
  }

  /** Refuses a new child turn while as many children as the limit allows are working, across all the user's threads. */
  private mayStartTurn(userId: string): void {
    const working = this.workingCount(userId);
    if (working >= this.limits.concurrency) throw new Error(`${working} child threads are working already; wait for one to finish, or message one`);
  }

  private workingCount(userId: string): number {
    const host = this.o.host();
    const starting = [...this.starting.get(userId) ?? []].filter((s) => !s.thread || !host.busy(userId, s.pool!, s.thread)).length;
    const working = new Set(this.rows(userId).filter(r => host.busy(userId, r.pool, r.thread)).map(r => `${r.pool}/${r.thread}`));
    for (const [key, r] of this.routineThreads) {
      if (r.userId !== userId) continue;
      if (host.busy(userId, r.pool, r.thread)) working.add(`${r.pool}/${r.thread}`);
      else this.routineThreads.delete(key);
    }
    return working.size + starting;
  }

  private idle(userId: string, rows: Row[], what: string, wake = false): void {
    for (const r of rows) {
      this.turn(userId, r.pool, r.thread, false);
      this.deliver(userId, r.pool, r.parent, `Child thread [t:${r.thread}] ${what}, and is idle. Message it to go on.`, r.thread, "update", wake ? "now" : undefined);
    }
  }

  /** Into the parent: its live session, or its stored thread; the open views see it either way. */
  /** `wake`: "now" for what needs an answer or went wrong, "batch" for a report (`CHILD_WAKE_MS`), "end" for a message whose wake comes as the child's turn ends (`ended`). */
  private deliver(userId: string, pool: Pool, parent: string, content: string, child: string, status: "update" | "waiting" = "update", wake?: "now" | "batch" | "end"): void {
    const ref = { user: { id: userId }, pool, threadId: parent } as Parameters<Delegation["deliver"]>[0];
    // Only what wakes at once joins a running wake's turn; anything else would cost it a model call of its own.
    const running = this.parentWakes.get(`${userId}/${pool}/${parent}`);
    const joinRunning = wake === "now" && !!running?.running;
    if (running?.running && !joinRunning) running.unseen.add(child);
    this.unanswered.delete(`${userId}/${pool}/${child}`);
    const details = { childDelivery: true, joinRunning, ...(wake ? { wakes: true } : {}), status, threads: [child], id: randomBytes(8).toString("hex") };
    try {
      this.o.delegation.deliver(ref, content, details);
      this.o.host().delivered(userId, pool, parent, content, details);
      if (wake && wake !== "end") this.queueParentWake(userId, pool, parent, child, wake);
    } catch { /* locked */ }
  }

  /** A rewind of `parent` undid what it told `children`: a wake waiting for their notices, which went with it, is dropped, and they owe it no answer. */
  dropWakes(userId: string, pool: Pool, parent: string, children: Iterable<string>): void {
    children = [...children];
    // What the removed turns told them went with them too.
    for (const c of children) this.unanswered.delete(`${userId}/${pool}/${c}`);
    const key = `${userId}/${pool}/${parent}`;
    const wake = this.parentWakes.get(key);
    if (!wake || wake.running) return;
    for (const c of children) wake.children.delete(c);
    if (wake.children.size) return;
    if (wake.timer) clearTimeout(wake.timer);
    this.parentWakes.delete(key);
  }

  private queueParentWake(userId: string, pool: Pool, parent: string, child: string, wake: "now" | "batch"): void {
    const key = `${userId}/${pool}/${parent}`;
    const existing = this.parentWakes.get(key);
    if (existing?.running) {
      if (existing.unseen.has(child)) existing.late.add(child);
      return;
    }
    if (existing) {
      existing.children.add(child);
      if (wake === "now") existing.at = 0;
    } else {
      const ms = wake === "now" ? 0 : this.o.wakeMs ?? CHILD_WAKE_MS;
      this.parentWakes.set(key, { userId, pool, parent, children: new Set([child]), running: false, at: Date.now() + ms, unseen: new Set(), late: new Set() });
    }
    this.drainWakes(userId);
  }

  /** Pending notices wait for a slot or project resume; only metadata lives here. */
  drainWakes(userId?: string): void {
    for (const [key, wake] of this.parentWakes) {
      if (wake.running || this.locking.has(wake.userId) || (userId && wake.userId !== userId)) continue;
      const wait = wake.at - Date.now();
      if (wait > 0) {
        // A timer can fire a little early by the clock: it checks again, and sets another for what is left.
        wake.timer ??= setTimeout(() => { wake.timer = undefined; this.drainWakes(wake.userId); }, wait).unref();
        continue;
      }
      try {
        if (this.o.host().draining || this.o.paused?.(wake.userId, wake.pool, wake.parent)) continue;
        if (this.o.host().busy(wake.userId, wake.pool, wake.parent)) continue;
        // The parent isn't one of the working children: waiting for a child's slot could leave both waiting on each other.
        if (!this.mayWake(wake.userId, wake.pool, wake.parent)) continue;
        // A turn that ran meanwhile (the person's, or the wake's own next step) already answered what came: no wake with nothing new.
        if (!this.unread(wake.userId, wake.pool, wake.parent, wake.children)) { this.parentWakes.delete(key); continue; }
        wake.running = true;
        void this.o.host().get(wake.userId, wake.pool, wake.parent).wakeChild()
          .catch(() => { this.parentWakes.delete(key); });
      } catch { /* locked; the stored notices remain */ }
    }
  }

  /**
   * Whether one of `children` delivered a notice to the parent after its model last answered: a notice before an
   * answer was in that call's context, since a delivery during a turn lands before its next step. A reply that failed
   * answered nothing. Past `UNREAD_SCAN` entries without an answer, yes, so a wake is never lost to a long batch.
   */
  private unread(userId: string, pool: Pool, parent: string, children: Set<string>): boolean {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const { entries, hasMore } = view.own.entryPage(parent, { roles: ["assistant", "custom_message"], limit: UNREAD_SCAN });
      for (const { data } of entries.reverse()) {
        const e = data as { type?: string; message?: { role?: string; stopReason?: string }; details?: { childDelivery?: unknown; threads?: unknown } };
        if (e.type === "message") {
          if (e.message?.role === "assistant" && e.message.stopReason !== "error") return false;
          continue;
        }
        if (!e.details?.childDelivery || !Array.isArray(e.details.threads)) continue;
        if (e.details.threads.some((t) => typeof t === "string" && children.has(t))) return true;
      }
      return hasMore;
    } finally { view.close(); }
  }

  /** A child whose notice should have woken the parent, and came after its model last answered: `unread`, from the stored thread alone. */
  private missedWake(userId: string, pool: Pool, parent: string, children: Set<string>): string | undefined {
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      for (const { data } of view.own.entryPage(parent, { roles: ["assistant", "custom_message"], limit: UNREAD_SCAN }).entries.reverse()) {
        const e = data as { type?: string; message?: { role?: string; stopReason?: string }; details?: { wakes?: unknown; threads?: unknown } };
        if (e.type === "message" && e.message?.role === "assistant" && e.message.stopReason !== "error") return undefined;
        if (!e.details?.wakes || !Array.isArray(e.details.threads)) continue;
        const child = e.details.threads.find((t) => typeof t === "string" && children.has(t)) as string | undefined;
        if (child) return child;
      }
      return undefined;
    } finally { view.close(); }
  }

  private row(userId: string, pool: Pool, thread: string): Row | undefined {
    return this.db(userId, (db) => db.prepare("SELECT * FROM child_threads WHERE pool = ? AND thread = ?").get(pool, thread)) as Row | undefined;
  }

  /** Child threads with updates the user hasn't seen, or waiting on them. */
  updates(userId: string): { pool: Pool; thread: string; parent: string; unseen: number; needsYou: boolean }[] {
    return this.rows(userId).filter((r) => r.unseen > 0 || r.needs_you).map((r) => ({ pool: r.pool, thread: r.thread, parent: r.parent, unseen: r.unseen, needsYou: r.needs_you === 1 }));
  }

  private rows(userId: string): Row[] {
    return this.db(userId, (db) => db.prepare("SELECT * FROM child_threads ORDER BY started_at").all()) as Row[];
  }

  private db<T>(userId: string, fn: (db: UserDb) => T): T {
    return fn(this.o.users.userDb(userId));
  }
}

/** A child's turn error for its parent's note, as the person saw it in the child (the provider's own words), clipped; none when it has none. */
function errorLine(error: string | undefined): string {
  const text = error?.trim();
  if (!text) return "";
  return `\n\nThe error: ${text.length > ERROR_CHARS ? `${text.slice(0, ERROR_CHARS)}…` : text}`;
}

function stateOf(r: Row, status: ChildInfo["status"]): ThreadState {
  if (r.resolved_at) return "resolved";
  if (r.queued) return "queued";
  if (status === "waiting" || r.needs_you) return "waiting";
  return status;
}

const stepsOf = (steps: ThreadStep[]) => (steps.length ? { steps } : {});
