import { EventEmitter } from "node:events";
import type { AgentSessionEvent, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  pronounLabel, aboutToTidy, citationsIn, CORE_LIMIT, danglingPages, emptySleepMaterial, dreamsOnDeleted, restingOnDeleted, staleWake, standing, kindOf, NoModel, CloudModelForbidden, projectSlug, sleepInstruction,
  type CallContext, type Memory, type ModelRef, type Models, type PersonaProposals, type PersonaStore, type Pool, type PoolView,
  type SkipReason, type SleepItem, type SleepMaterial, type SleepLimit, type SleepPhase, type SleepRunRecord, type Users,
} from "@lyrica/core";
import { Type } from "typebox";
import { createLyricaExtension, type ThreadContext } from "./index.ts";
import { hiddenBy, localOnlyWords, nearCopy, sameText } from "./memory.ts";
import { openThreadSession } from "./session.ts";

// Sleep (docs/sleep.md): consolidate → dream → wake, each an agentic Pi
// session in a `sleep` thread of the pool, with the persona and memory tools
// only. Runs go one at a time, across pools and users.

export const PHASES: readonly SleepPhase[] = ["consolidate", "dream", "wake"];

export interface SleepLimits {
  /** Agent turns per phase. */
  turns: number;
  /** Input plus output tokens per phase, at least: see `windows`. */
  tokens: number;
  /** A phase may use this many of its model's context windows instead, when that's more, paid models included (DESIGN.md, Sleep). */
  windows: number;
  timeoutMs: number;
  /** Pi's retries of a failed model call, on the same model. */
  retries: number;
  retryDelayMs: number;
}

export const DEFAULT_SLEEP_LIMITS: SleepLimits = { turns: 40, tokens: 600_000, windows: 4, timeoutMs: 20 * 60_000, retries: 2, retryDelayMs: 2000 };

/** How long a superseded note nothing cites is kept after the note that replaced it, before a complete sleep removes it. */
export const SUPERSEDED_KEEP_MS = 14 * 24 * 3600_000;

/** How long a phase's thread is kept. What sleep wrote stays; the transcript would keep copies of memories deleted since. */
export const SLEEP_THREAD_AGE_MS = 36 * 3600_000;

export interface SleepOptions {
  users: Users;
  memory: Memory;
  models: Models;
  persona: PersonaStore;
  proposals: PersonaProposals;
  /** Whether the user's key is in memory. */
  hasKey: (userId: string) => boolean;
  /** Pi's working directory. Nothing is discovered from it. */
  cwd: string;
  limits?: Partial<SleepLimits>;
  /** Status lines only: never text. */
  log?: (line: string) => void;
}

export type SleepMode = "scheduled" | "manual";
export type SleepRun = SleepRunRecord;

interface Who { userId: string; pool: Pool; runId: string }
export type SleepEvent =
  | ({ type: "queued"; reason: SleepRun["reason"] } & Who)
  | ({ type: "started"; reason: SleepRun["reason"] } & Who)
  | ({ type: "phase"; phase: SleepPhase; state: "started" | "done" | "stopped" } & Who)
  | ({ type: "finished"; status: SleepRun["status"]; skipReason?: SkipReason } & Who);

/** Not dreams: the wake phase never sees journal entries or sleep's own threads. */
export const hideDreams = (id: string): boolean => {
  const bare = id.replace(/^(general|private)\//, "");
  return kindOf(bare) === "journal" || /^[et]:sleep\//.test(bare);
};

/** The wake phase's hidden memories: dreams, and the old WAKE, which its instruction shows beside the notes written since. */
const hideFromWake = (id: string): boolean => hideDreams(id) || id === "wake";

/** The marker at the head of every dream, so nothing in one reads as a fact. */
export const DREAM_HEADER = "Dream journal (reflection, not a record of fact).";
/** The header, or a copy of it the model wrote itself after reading earlier entries. */
const LEADING_HEADERS = /^(\s*[#*_>]*\s*dream journal\s*\(reflection, not a record of fact\)\.?[*_]*)+\s*/i;

const SETTING = "sleep.mode";
const FALLBACK = "sleep.fallback";
const TIME = "sleep.time";
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export class Sleep {
  readonly events = new EventEmitter();
  readonly limits: SleepLimits;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly running = new Map<string, { pool: Pool; stopped: boolean; abort?: () => Promise<void>; done: Promise<unknown> }>();
  /** Runs asked for and not yet begun, by `userId/pool`: they wait for the run going now. */
  private readonly pending = new Map<string, number>();
  /** Runs in progress, so a check doesn't take one for a run cut short by a restart. */
  private readonly active = new Set<string>();
  /** Sleep that waits for a plan's usage limit to reset, by user and pool: it runs again then, or when the user falls back. */
  private readonly waiting = new Map<string, { userId: string; pool: Pool; endpointId: string }>();
  /** No-key skips, written into the pool the next time its key is here. */
  private readonly unrecorded: { userId: string; pool: Pool; reason: SleepRun["reason"]; at: string }[] = [];
  /** Each user's pools' own sleep times, as read from user.db (undefined: the server's). */
  private readonly times = new Map<string, Partial<Record<Pool, string>>>();

  constructor(private readonly o: SleepOptions) {
    this.limits = { ...DEFAULT_SLEEP_LIMITS, ...o.limits };
  }

  /** Each pool has its own schedule; a pool not set yet follows the user's one setting from before pools had their own. */
  mode(userId: string, pool: Pool): SleepMode {
    return (this.setting(userId, `${SETTING}.${pool}`) ?? this.setting(userId, SETTING)) === "manual" ? "manual" : "scheduled";
  }

  setMode(userId: string, pool: Pool, mode: SleepMode): void {
    if (mode !== "scheduled" && mode !== "manual") throw new Error("sleep mode is scheduled or manual");
    this.setting(userId, `${SETTING}.${pool}`, mode);
  }

  /** Fallback for a pool's sleep phases, on unless turned off. Off, each phase uses its list's first model only. */
  fallback(userId: string, pool: Pool): boolean { return (this.setting(userId, `${FALLBACK}.${pool}`) ?? this.setting(userId, FALLBACK)) !== "off"; }
  setFallback(userId: string, pool: Pool, on: boolean): void {
    if (typeof on !== "boolean") throw new Error("sleep fallback is true or false");
    this.setting(userId, `${FALLBACK}.${pool}`, on ? "on" : "off");
  }

  /**
   * A pool's own nightly time, `HH:MM` in the user's zone, or undefined to follow the server's sleep time. Read once
   * while the key is here and then kept, since lyricad's tick asks every minute.
   */
  time(userId: string, pool: Pool): string | undefined {
    if (!this.o.hasKey(userId)) return undefined;
    let t = this.times.get(userId);
    if (!t) {
      t = { general: this.setting(userId, `${TIME}.general`), private: this.setting(userId, `${TIME}.private`) };
      this.times.set(userId, t);
    }
    return t[pool];
  }

  /** Null follows the server's sleep time again. */
  setTime(userId: string, pool: Pool, time: string | null): void {
    if (time !== null && (typeof time !== "string" || !CLOCK.test(time))) throw new Error("sleep time is HH:MM");
    const db = this.o.users.openUserDb(userId);
    try {
      if (time === null) db.prepare("DELETE FROM settings WHERE key = ?").run(`${TIME}.${pool}`);
      else db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`${TIME}.${pool}`, time);
    } finally {
      db.close();
    }
    this.times.delete(userId);
  }

  /** Reads the user's sleep times from user.db again, after a settings import wrote them. */
  forgetTimes(userId: string): void {
    this.times.delete(userId);
  }

  private setting(userId: string, key: string, value?: string): string | undefined {
    const db = this.o.users.openUserDb(userId);
    try {
      if (value !== undefined) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
      return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
    } finally {
      db.close();
    }
  }

  /** Sleeps one pool, after whatever run is going now. Never throws for a skip: it is the run's status. */
  run(userId: string, pool: Pool, reason: SleepRun["reason"]): Promise<SleepRun> {
    const key = `${userId}/${pool}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    // Until it begins (behind another run, for as long as that takes), the pool says it waits, so a page shows it.
    this.emit({ type: "queued", userId, pool, runId: "", reason });
    const next = this.queue.then(() => {
      const n = (this.pending.get(key) ?? 1) - 1;
      if (n > 0) this.pending.set(key, n); else this.pending.delete(key);
      return this.runNow(userId, pool, reason);
    });
    this.queue = next.catch(() => {});
    return next;
  }

  /**
   * What would stop a run right now, without running or recording anything:
   * for manual /sleep's immediate, plain error.
   */
  async check(userId: string, pool: Pool): Promise<{ skip?: SkipReason; reason?: string }> {
    if (!this.o.hasKey(userId)) return { skip: "no-key", reason: "your key isn't available" };
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      const plan = this.plan(view, this.keepOut(userId, view));
      if (!plan) return { skip: "no-activity", reason: "nothing is new since the last sleep" };
      const down = await this.probe(userId, pool, plan.phases);
      return down ? { skip: "endpoint-down", reason: down } : {};
    } finally {
      view.close();
    }
  }

  /**
   * Forgets phase threads older than SLEEP_THREAD_AGE_MS, in every pool whose
   * key is here. Their memories are kept, and each leaves a thread tombstone,
   * so an item whose source was one still leads somewhere. Returns how many went.
   */
  prune(now = new Date()): number {
    const before = new Date(now.getTime() - SLEEP_THREAD_AGE_MS).toISOString();
    let n = 0;
    for (const u of this.o.users.all()) {
      if (!this.o.hasKey(u.id)) continue;
      for (const pool of ["general", "private"] as const) {
        const view = this.o.memory.openThreadView(u.id, pool);
        try {
          const old = view.own.listThreads({ includeHidden: true }).filter((t) => t.interface === "sleep" && t.createdAt < before);
          view.own.forgetThreads(old.map((t) => t.id), "sleep", { keepMemories: true });
          n += old.length;
        } finally {
          view.close();
        }
      }
    }
    return n;
  }

  /** Whether a pool has a run asked for that waits behind another run, or is going now: a second ask adds nothing. */
  busy(userId: string, pool: Pool): boolean {
    return this.pending.has(`${userId}/${pool}`) || this.running.get(userId)?.pool === pool;
  }

  /** The user's pools whose run waits behind another run. */
  queued(userId: string): Pool[] {
    return (["general", "private"] as const).filter((p) => this.pending.has(`${userId}/${p}`));
  }

  /** Users with a sleep run going now: what an update's drain waits for. */
  working(): string[] { return [...this.running.keys()]; }

  /** Lock: the running phase stops, and the run is marked partial. Resolves once it is recorded. */
  async stop(userId: string): Promise<void> {
    const r = this.running.get(userId);
    if (!r) return;
    r.stopped = true;
    await r.abort?.().catch(() => {});
    await r.done.catch(() => {});
  }

  /** A deleted user: what waits for them (a plan's reset, skips to record at their next unlock) goes. */
  forget(userId: string): void {
    this.times.delete(userId);
    for (const [key, w] of this.waiting) if (w.userId === userId) this.waiting.delete(key);
    for (let i = this.unrecorded.length - 1; i >= 0; i--) if (this.unrecorded[i]!.userId === userId) this.unrecorded.splice(i, 1);
  }

  private emit(e: SleepEvent): void { this.events.emit("event", e); }

  private async runNow(userId: string, pool: Pool, reason: SleepRun["reason"]): Promise<SleepRun> {
    const started = Date.now();
    const at = new Date().toISOString();
    // A deleted user has nothing to sleep on and no unlock to record a skip at.
    if (!this.o.users.get(userId)) {
      this.forget(userId);
      return { id: "", reason, status: "skipped", skipReason: "no-key", until: at, phases: {}, startedAt: at, finishedAt: at };
    }
    if (!this.o.hasKey(userId)) {
      this.unrecorded.push({ userId, pool, reason, at });
      this.log(`sleep ${pool}: skipped, no-key`);
      const run: SleepRun = { id: "", reason, status: "skipped", skipReason: "no-key", until: at, phases: {}, startedAt: at, finishedAt: at };
      this.emit({ type: "finished", userId, pool, runId: "", status: "skipped", skipReason: "no-key" });
      return run;
    }
    const state = { pool, stopped: false, abort: undefined as (() => Promise<void>) | undefined, done: Promise.resolve() as Promise<unknown> };
    let finish!: () => void;
    state.done = new Promise<void>((r) => (finish = r));
    this.running.set(userId, state);
    const view = this.o.memory.openThreadView(userId, pool);
    try {
      this.flushSkips(view, userId, pool);
      // History keeps 90 days of runs, and what resuming, the watermark and Undo still need (docs/sleep.md, "History").
      const prunedRuns = view.own.pruneSleepRuns();
      if (prunedRuns) this.log(`sleep ${pool}: removed ${prunedRuns} runs from history`);
      // The run begins here, so the night's changes include the renamed-files edits, a skipped night's too.
      const begun = new Date().toISOString();
      // Files renamed since the last run: the memories citing their threads get the new paths first, by plain code (docs/sleep.md, "Renamed files").
      const respelled = view.own.applyRenames();
      if (respelled.length) this.log(`sleep ${pool}: respelled renamed files in ${respelled.length} memories`);
      // Dreams here that read memory since deleted from a pool this one reads go, by plain code (docs/memory.md, "Dreams").
      const dreams = view.own.forgetDreams(dreamsOnDeleted(view), "sleep");
      if (dreams) this.log(`sleep ${pool}: removed ${dreams} dreams that read deleted memory`);
      const keepOut = this.keepOut(userId, view);
      const plan = this.plan(view, keepOut);
      const skip = (s: SkipReason) => {
        const id = view.own.recordSleepRun(reason, s, undefined, respelled.length ? begun : undefined);
        this.log(`sleep ${pool}: skipped, ${s}`);
        this.emit({ type: "finished", userId, pool, runId: id, status: "skipped", skipReason: s });
        return view.own.getSleepRun(id)!;
      };
      if (!plan) return skip("no-activity");
      this.waiting.delete(`${userId}/${pool}`);
      const held = this.limitedPlan(userId, pool, plan.phases);
      if (held) {
        this.waiting.set(`${userId}/${pool}`, { userId, pool, endpointId: held });
        return skip("plan-limit");
      }
      if (await this.probe(userId, pool, plan.phases)) return skip("endpoint-down");

      // A page resting on deleted memory with nothing else behind it, and no words of the person's, has nothing to be written from: it goes, by plain code.
      const emptied = plan.material.deleted.filter((id) => !standing(view, id).length && view.own.userWords(id) === undefined);
      // A project's page holds the person's instructions for it: that one is emptied instead, and keeps them.
      for (const id of emptied) {
        if (view.own.get(id, { raw: true })?.instructions) view.own.edit(id, { text: "", summary: "" }, "sleep");
        else view.own.delete(id, "sleep");
      }
      if (emptied.length) this.log(`sleep ${pool}: cleared ${emptied.length} pages with nothing left behind them`);
      plan.material.deleted = plan.material.deleted.filter((id) => !emptied.includes(id));

      const runId = plan.resume?.id ?? view.own.startSleepRun(reason, plan.until, begun);
      if (!plan.resume) {
        const merged = foldCopies(view, runId, plan.material, keepOut);
        if (merged) this.log(`sleep ${pool}: folded ${merged} word-for-word copies of notes`);
      }
      this.active.add(runId);
      const phases = { ...(plan.resume?.phases ?? {}) };
      view.own.updateSleepRun(runId, { status: "running" });
      this.emit({ type: "started", userId, pool, runId, reason });
      let ok = true;
      for (const phase of plan.phases) {
        if (state.stopped) { ok = false; break; }
        this.emit({ type: "phase", userId, pool, runId, phase, state: "started" });
        const began = new Date().toISOString();
        const result = await this.phase(view, userId, pool, runId, phase, plan.material, state, keepOut);
        // The person's line for tonight is spent once a dream that saw it has written its entry.
        if (phase === "dream" && result.ok) view.own.clearSleepFocus(began);
        phases[phase] = { thread: result.thread, done: result.ok, ...(result.limit ? { limit: result.limit } : {}) };
        view.own.updateSleepRun(runId, { phases });
        this.emit({ type: "phase", userId, pool, runId, phase, state: result.ok ? "done" : "stopped" });
        if (!result.ok) { ok = false; break; }
      }
      const status = ok ? "complete" : "partial";
      if (ok) {
        const pruned = view.own.pruneSuperseded(new Date(Date.now() - SUPERSEDED_KEEP_MS).toISOString());
        if (pruned) this.log(`sleep ${pool}: removed ${pruned} superseded notes`);
      }
      // A phase the plan's usage limit cut off: the rest waits for the reset, as a skipped run would.
      const cut = !ok && !state.stopped ? this.limitedPlan(userId, pool, plan.phases) : undefined;
      if (cut) this.waiting.set(`${userId}/${pool}`, { userId, pool, endpointId: cut });
      view.own.updateSleepRun(runId, { status, finished: true });
      this.log(`sleep ${pool}: ${status} in ${Math.round((Date.now() - started) / 1000)} s`);
      this.emit({ type: "finished", userId, pool, runId, status });
      this.active.delete(runId);
      return view.own.getSleepRun(runId)!;
    } finally {
      view.close();
      this.running.delete(userId);
      finish();
    }
  }

  /** The plan a phase's model is on, while its usage limit holds and the user hasn't chosen to fall back. */
  private limitedPlan(userId: string, pool: Pool, phases: SleepPhase[]): string | undefined {
    for (const p of phases) {
      let ep: string;
      try {
        ep = this.o.models.resolve(`sleep.${p}`, { userId, pool, localOnly: pool === "private", fallback: this.fallback(userId, pool) }).endpoint.id;
      } catch {
        continue;
      }
      if (this.o.models.planLimitedUntil(ep) !== undefined && !this.o.models.planFallingBack(ep)) return ep;
    }
    return undefined;
  }

  /** Sleep waiting for a plan, for the user's notifications. */
  planWaits(userId: string): { pool: Pool; endpointId: string }[] {
    return [...this.waiting.values()].filter((w) => w.userId === userId).map(({ pool, endpointId }) => ({ pool, endpointId }));
  }

  /**
   * When a user's key comes back: a pool whose last run began before `since`
   * (its last sleep time) missed that night, unrecorded if lyricad restarted
   * meanwhile. The miss is recorded as a no-key skip and the pool sleeps now.
   * Resolves once those runs end.
   */
  async catchUp(userId: string, sinceFor: (pool: Pool) => string): Promise<void> {
    const runs: Promise<unknown>[] = [];
    for (const pool of ["general", "private"] as const) {
      if (this.mode(userId, pool) === "manual") continue;
      const since = sinceFor(pool);
      const view = this.o.memory.openThreadView(userId, pool);
      let missed: boolean;
      try {
        const last = view.own.listSleepRuns(1)[0];
        missed = !!last && last.startedAt < since;
      } finally {
        view.close();
      }
      if (!missed) continue;
      if (!this.unrecorded.some((s) => s.userId === userId && s.pool === pool && s.at >= since)) this.unrecorded.push({ userId, pool, reason: "scheduled", at: since });
      runs.push(this.run(userId, pool, "scheduled").catch((err: Error) => this.log(`sleep failed: ${err.name}`)));
    }
    await Promise.all(runs);
  }

  /** lyricad's tick: sleep that waited for a plan runs once it resets, or once the user falls back. */
  resumeWaiting(): void {
    for (const [key, w] of this.waiting) {
      if (this.o.models.planLimitedUntil(w.endpointId) !== undefined && !this.o.models.planFallingBack(w.endpointId)) continue;
      this.waiting.delete(key);
      void this.run(w.userId, w.pool, "scheduled").catch((err: Error) => this.log(`sleep failed: ${err.name}`));
    }
  }

  /** No-key skips from while the key was away, for scheduled users. */
  private flushSkips(view: PoolView, userId: string, pool: Pool): void {
    const mine = this.unrecorded.filter((s) => s.userId === userId && s.pool === pool);
    if (!mine.length) return;
    for (const s of mine) this.unrecorded.splice(this.unrecorded.indexOf(s), 1);
    if (this.mode(userId, pool) === "manual" && mine.every((s) => s.reason === "scheduled")) return;
    for (const s of mine) view.own.recordSleepRun(s.reason, "no-key", s.at);
  }

  /**
   * What this run does: resume a partial run whose consolidate finished, or
   * cover everything since the watermark. Undefined when there's nothing to do.
   */
  private plan(view: PoolView, keepOut?: (id: string) => boolean): { phases: SleepPhase[]; until: string; material: SleepMaterial; resume?: SleepRun } | undefined {
    const last = view.own.listSleepRuns(20).find((r) => r.status !== "skipped");
    if (last?.status === "running" && this.active.has(last.id)) return undefined;
    if (last?.status === "running") view.own.updateSleepRun(last.id, { status: "partial", finished: true });
    const unfinished = last && last.status !== "complete" && last.phases.consolidate?.done ? last : undefined;
    if (unfinished) {
      return { phases: PHASES.filter((p) => !unfinished.phases[p]?.done), until: unfinished.until, material: emptySleepMaterial(), resume: unfinished };
    }
    const until = new Date().toISOString();
    const material = view.own.sleepMaterial(view.own.watermark(), until);
    if (keepOut) {
      material.threads = material.threads.filter((t) => !keepOut(`t:${t.id}`));
      material.notes = material.notes.filter((n) => !keepOut(n.id));
      material.edited = material.edited.filter((e) => !keepOut(e.id));
    }
    material.deleted.push(...danglingPages(view).filter((id) => !material.deleted.includes(id)));
    // In private, general's page about the user changing is reason enough to sleep: it may now repeat the private one.
    // A line the person left for tonight is reason enough too.
    const any = material.threads.length || material.notes.length || material.edited.length || material.flagged.length || material.deleted.length || aboutToTidy(view) || view.own.sleepFocus();
    return any ? { phases: [...PHASES], until, material } : undefined;
  }

  /**
   * The context for a sleep phase: the pool's rules, and that phase's model as
   * its chat model. The model's machine is asked first, so a list falls back
   * past one that is off (unless the user turned sleep's Fallback off); throws
   * Offline when none answers.
   */
  private async context(userId: string, pool: Pool, phase: SleepPhase): Promise<{ call: CallContext; ref: { offeringId: string } }> {
    const base: CallContext = { userId, pool, localOnly: pool === "private", fallback: this.fallback(userId, pool) };
    const { ref } = await this.o.models.resolveLive(`sleep.${phase}`, base, {}, { probeLast: true });
    return { ref, call: { ...base, overrides: { chat: [ref], compaction: [ref] } } };
  }

  /**
   * General sleep may run on a cloud model, so it never sees the words of the user's local-only threads (DESIGN.md,
   * "Pools"), whatever model a phase lands on: what it writes, pages and WAKE above all, reaches every General thread.
   */
  private keepOut(userId: string, view: PoolView): ((id: string) => boolean) | undefined {
    return localOnlyWords(view, this.o.models.localOnlyThreads(userId));
  }

  /** A cheap check of each phase's model. Returns why it can't run, if it can't. */
  private async probe(userId: string, pool: Pool, phases: SleepPhase[]): Promise<string | undefined> {
    try {
      for (const p of phases) await this.context(userId, pool, p);
    } catch (err) {
      // Offline (every machine in the list is away) is a NoModel.
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return (err as Error).message;
      throw err;
    }
    return undefined;
  }

  private async phase(view: PoolView, userId: string, pool: Pool, runId: string, phase: SleepPhase, material: SleepMaterial,
    state: { stopped: boolean; abort?: () => Promise<void> }, keepOut?: (id: string) => boolean): Promise<{ thread: string; ok: boolean; limit?: SleepLimit }> {
    const user = this.o.users.get(userId)!;
    const thread = view.own.createThread({ interface: "sleep", title: `Sleep: ${phase}` });
    const done: SleepTools["done"] = { wake: false };
    let ok = false;
    let limit: SleepLimit | undefined;
    try {
      const { call, ref } = await this.context(userId, pool, phase);
      const window = this.o.models.offering(userId, ref.offeringId)?.offering.contextWindow ?? 0;
      const budget = Math.max(this.limits.tokens, this.limits.windows * window);
      const ctx: ThreadContext = { user, pool, interface: "sleep", threadId: thread.id, view, call };
      // What sleep is never shown: pages resting on deleted memory until she has written them again, and a WAKE that may still say what was deleted.
      const withheld = new Set(restingOnDeleted(view));
      const stale = staleWake(view);
      // Her own pool's memories answer to their bare IDs and to the pool's prefix alike.
      const bare = (id: string) => (id.trim().startsWith(`${pool}/`) ? id.trim().slice(pool.length + 1) : id.trim());
      const forgotten = (id: string): boolean => withheld.has(bare(id)) || (stale && bare(id) === "wake");
      // What the dream is shown of memory, kept with its journal entry so it goes when any of it is deleted.
      const read = new Set<string>();
      const tools: SleepTools = { view, runId, threadId: thread.id, withheld, read, proposals: this.o.proposals, done, user: user.profile.displayName, pagesFirst: material.notes.length > 0,
        projectThreads: new Set(material.threads.flatMap((t) => (t.project ? [`t:${t.id}`, `t:${t.project}`] : []))) };
      const { session, dispose } = await openThreadSession({
        thread: ctx, models: this.o.models, cwd: this.o.cwd,
        settings: { retry: { enabled: this.limits.retries > 0, maxRetries: this.limits.retries, baseDelayMs: this.limits.retryDelayMs } },
        extensions: [
          createLyricaExtension(ctx, {
            persona: () => this.o.persona.read(), profile: () => this.o.users.get(userId)!.profile,
            memoryTools: "read", ...(phase === "dream" ? { reached: (ids: string[]) => { for (const id of ids) read.add(id); } } : {}), hide: hiddenBy(phase === "wake" ? hideFromWake : undefined, keepOut, forgotten)!,
          }),
          sleepTools(phase, tools),
        ],
      });
      let turns = 0;
      let tokens = 0;
      let failed = false;
      const halt = (why: SleepLimit) => { limit ??= why; void session.abort(); };
      state.abort = () => session.abort();
      const unsubscribe = session.subscribe((e: AgentSessionEvent) => {
        if (e.type === "turn_end" && ++turns >= this.limits.turns) halt("turns");
        if (e.type === "message_end" && e.message.role === "assistant") {
          tokens += e.message.usage?.totalTokens ?? 0;
          failed = e.message.stopReason === "error" || e.message.stopReason === "aborted";
          if (tokens > budget) halt("tokens");
        }
      });
      const timer = setTimeout(() => halt("time"), this.limits.timeoutMs);
      try {
        if (!state.stopped) await session.prompt(sleepInstruction(phase, { view, user: user.profile.displayName, pronouns: pronounLabel(user.profile.pronouns), material, runId }));
      } catch {
        failed = true;
      } finally {
        clearTimeout(timer);
        unsubscribe();
        state.abort = undefined;
        dispose();
      }
      if (limit) this.log(`sleep ${pool} ${phase} stopped at its ${limit} limit`);
      ok = !failed && !limit && !state.stopped && (phase !== "dream" || !!done.journal) && (phase !== "wake" || done.wake);
    } catch (err) {
      this.log(`sleep ${pool} ${phase} failed: ${(err as Error).name}`);
    }
    return { thread: thread.id, ok, ...(limit ? { limit } : {}) };
  }

  private log(line: string): void { this.o.log?.(line); }
}

/** How many current notes are compared with each of tonight's notes. */
const COPIES_CHECKED = 50;

/**
 * Before consolidation, by plain code: current notes word for word like one of tonight's are superseded by one of
 * them (the user's own, if one is theirs, else the newest), and notes that only read much the same go to
 * consolidation as groups to judge. Returns how many notes were superseded.
 */
export function foldCopies(view: PoolView, runId: string, material: SleepMaterial, keepOut?: (id: string) => boolean): number {
  const own = view.own;
  const gone = new Set<string>();
  const similar: string[][] = [];
  for (const n of material.notes) {
    if (gone.has(n.id)) continue;
    const text = own.get(n.id, { raw: true })?.text ?? "";
    const near = own.search(text, { kinds: ["note"], current: true, limit: COPIES_CHECKED })
      .map((h) => own.get(h.id, { raw: true })).filter((i): i is NonNullable<typeof i> => !!i && i.id !== n.id && !gone.has(i.id) && !keepOut?.(i.id) && nearCopy(text, i.text));
    const same = [own.get(n.id, { raw: true })!, ...near.filter((i) => sameText(text, i.text))];
    if (same.length > 1) {
      const keep = same.find((i) => i.origin === "user") ?? same.reduce((a, b) => (b.createdAt > a.createdAt ? b : a));
      const old = same.filter((i) => i !== keep && i.origin !== "user").map((i) => i.id);
      if (old.length) own.supersede(old, keep.id, "sleep", runId);
      for (const id of old) gone.add(id);
    }
    const others = near.filter((i) => !sameText(text, i.text)).map((i) => i.id);
    if (others.length && !gone.has(n.id)) similar.push([n.id, ...others]);
  }
  material.notes = material.notes.filter((n) => !gone.has(n.id));
  // Each group once, without what was just superseded.
  const seen = new Set<string>();
  material.similar = similar.map((g) => g.filter((id) => !gone.has(id))).filter((g) => {
    const key = [...g].sort().join(" ");
    if (g.length < 2 || seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return gone.size;
}

// --- The sleep-only tools ---

interface SleepTools {
  view: PoolView;
  runId: string;
  threadId: string;
  proposals: PersonaProposals;
  /** What this phase wrote: tonight's journal entry, and whether WAKE is written. */
  done: { journal?: string; wake: boolean };
  /** The person's display name, written as {user} wherever sleep writes it. */
  user: string;
  /** Pages resting on deleted memory, kept from her until she writes them again (the phase's hide reads this set). */
  withheld: Set<string>;
  /** The IDs of what the dream phase was shown of memory. */
  read: Set<string>;
  /** Consolidation has notes to build pages from, so pages come before skimming conversations. */
  pagesFirst: boolean;
  /** Projects' conversations, which their pages are written from, so readable before any page. */
  projectThreads: Set<string>;
}

/** Conversation reads (an entry or thread, or recall) consolidation gets once it has written a page. */
export const GAP_READS = 12;
/** The turn by which consolidation with notes to build from is told to write pages, if it hasn't. */
export const PAGES_NUDGE_TURN = 6;
const PAGES_FIRST = "Write the pages first, from the notes you were shown: p:about-user, and each project's page, with write_page. Then skim the conversations for anything missed.";
const READS_DONE = `That's ${GAP_READS} reads of conversation tonight, which is enough: write what you have and finish.`;

/** The person's whole display name as {user}. Only the whole name: a first name alone can be a date ("May 3rd") or someone else. */
export function asUserToken(text: string, name: string): string {
  const n = name.trim();
  if (n.length < 2) return text;
  const esc = n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return text.replace(new RegExp(`(?<![\\w{])${esc}(?![\\w}])`, "g"), "{user}");
}


const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

/** The tools for one phase: consolidate writes notes, pages and questions; dream the journal; wake WAKE. */
export function sleepTools(phase: SleepPhase, s: SleepTools): ExtensionFactory {
  const { view } = s;
  const own = view.own;
  return (pi) => {
    let pages = 0;
    if (phase === "consolidate") {
      // Pages come first, built from the notes shown; then a few reads of conversation for gaps. A refusal says what to do instead.
      let reads = 0;
      let turns = 0;
      pi.on("tool_call", (e) => {
        const id = e.toolName === "read_memory" ? String((e.input as { id?: unknown }).id ?? "") : "";
        const conversation = e.toolName === "recall" || /^(general\/)?[et]:/.test(id);
        if (!conversation) return;
        if (!pages) return s.pagesFirst && !s.projectThreads.has(id) ? { block: true, reason: PAGES_FIRST } : undefined;
        if (++reads > GAP_READS) return { block: true, reason: READS_DONE };
      });
      pi.on("turn_end", () => {
        if (++turns === PAGES_NUDGE_TURN && s.pagesFirst && !pages) {
          pi.sendMessage({ customType: "lyrica-sleep-nudge", content: PAGES_FIRST, display: false }, { deliverAs: "steer" });
        }
      });
      pi.registerTool({
        name: "remember",
        label: "Remember",
        description: "Save notes you missed in conversation. Each note is one fact and cites the entry it came from, like [e:web/3f7a2c#41]. Write {user} for the person.",
        promptSnippet: "save notes that were missed, citing their entry",
        parameters: Type.Object({
          notes: Type.Array(Type.Object({
            text: Type.String({ description: "One fact, citing its entry [e:…]." }),
            about: Type.Optional(Type.Array(Type.String())),
            supersedes: Type.Optional(Type.Array(Type.String())),
          }), { minItems: 1 }),
        }),
        async execute(_id, params) {
          const notes = params.notes.map((n) => ({ ...n, text: asUserToken(n.text, s.user) }));
          const copies: string[] = [];
          const fresh = notes.filter((n) => {
            const entries = citationsIn(n.text, view.pool).filter((c) => /^e:/.test(c));
            if (!entries.length) throw new Error("each note cites the entry it came from, like [e:web/3f7a2c#41]");
            const gone = entries.find((e) => own.isTombstoned(e));
            if (gone) throw new Error(`what ${gone} said was deleted from memory on purpose: don't note it again`);
            // A note from the same entry that already says this is the note: cite it instead.
            const same = entries.flatMap((e) => own.usedIn(e)).find((id) => id.startsWith("n:") && nearCopy(n.text, own.get(id, { raw: true })?.text ?? ""));
            if (same) copies.push(same);
            return !same;
          });
          const ids = fresh.length ? own.addNotes(fresh, { author: "sleep", run: s.runId }) : [];
          const already = copies.length ? `${ids.length ? " " : ""}Already noted, so not saved again: ${[...new Set(copies)].map((id) => `[${id}]`).join(", ")}.` : "";
          return text(`${ids.length ? `Saved ${ids.join(", ")}.` : ""}${already}`);
        },
      });
      pi.registerTool({
        name: "supersede",
        label: "Supersede",
        description: "Mark older notes as replaced by a newer note that is already saved: a rule, plan or status that has since changed, a duplicate, or step-by-step notes on finished work folded into one. They stay readable, and notes can still cite them; pages cite the newer note, so pages citing them come up for a rewrite.",
        promptSnippet: "mark notes replaced by a newer one",
        parameters: Type.Object({
          notes: Type.Array(Type.String(), { minItems: 1, description: "The older notes' IDs." }),
          by: Type.String({ description: "The newer note that replaces them, like n:20261024-a1b2c3d4." }),
        }),
        async execute(_id, params) {
          own.supersede(params.notes, params.by, "sleep", s.runId);
          const pages = [...new Set(params.notes.flatMap((n) => own.usedIn(n)).filter((id) => id.startsWith("p:")))];
          return text(`Superseded by ${params.by}.${pages.length ? ` Rewrite ${pages.map((p) => `[${p}]`).join(", ")} from current notes.` : ""}`);
        },
      });
      pi.registerTool({
        name: "archive_notes",
        label: "Archive notes",
        description: "Archive notes a page now states in full, so recall finds the page instead of each note. The page must cite them. They stay readable by ID, and come back if the page stops citing them.",
        promptSnippet: "archive notes a page fully states",
        parameters: Type.Object({
          notes: Type.Array(Type.String(), { minItems: 1, description: "The notes' IDs." }),
          page: Type.String({ description: "The page that cites them and says all they say, like p:homelab." }),
        }),
        async execute(_id, params) {
          own.archiveAbsorbed(params.notes, params.page, s.runId);
          return text(`Archived ${params.notes.length === 1 ? "1 note" : `${params.notes.length} notes`} into ${params.page}.`);
        },
      });
      pi.registerTool({
        name: "write_page",
        label: "Write page",
        description: "Create or rewrite a page: your understanding of one subject, citing the notes behind it. The whole text replaces the old one.",
        promptSnippet: "create or rewrite a page, with citations",
        parameters: Type.Object({
          slug: Type.String({ description: "Short name: lowercase letters, digits and '-', like homelab or about-user." }),
          title: Type.String(),
          summary: Type.String({ description: "One line, for the page index." }),
          text: Type.String({ description: "The page, citing notes [n:…] (or other pages [p:…], entries [e:…]) for each claim." }),
          folders: Type.Optional(Type.Array(Type.String(), { description: "Folders this page describes." })),
        }),
        async execute(_id, params) {
          const cites = citationsIn(params.text, view.pool);
          if (!cites.length) throw new Error("a page cites what it rests on, like [n:20261009-a1b2c3d4]");
          // A page rests on notes, which keep its sources when conversations are forgotten: entries alone are too thin. Projects' pages may cite only their conversations.
          if (!params.slug.startsWith("project-") && !cites.some((c) => /^(general\/)?[np]:/.test(c))) {
            throw new Error("a page rests on notes: cite at least one [n:…] or another page [p:…]. Note what a conversation said with remember first, then cite the note");
          }
          // A dream is reflection: a page can't rest on one.
          if (cites.some((c) => hideDreams(c))) throw new Error("a page can't cite the journal or sleep's own threads: dreams aren't facts");
          // A page rests on current notes: a replaced one points to the note that replaced it.
          const old = cites.flatMap((c) => { const by = c.startsWith("n:") ? own.get(c, { raw: true })?.supersededBy : undefined; return by ? [`[${c}] was superseded by [${by}]`] : []; });
          if (old.length) throw new Error(`${old.join("; ")}: cite the current note instead`);
          // A project's page belongs to a logged project in this pool: never one in another pool, or one kept out of memory.
          if (params.slug.startsWith("project-")) {
            const project = own.listThreads({ includeHidden: true }).find((t) => t.project && projectSlug(t.id) === params.slug);
            if (!project && !own.get(`p:${params.slug}`)) throw new Error("pages named project-… are projects' pages, and there's no such project here");
            if (project?.unlogged) throw new Error("that project isn't logged in memory, so it keeps no page");
          }
          // The person's own words on the page stay as they wrote them.
          const theirs = own.revisions(`p:${params.slug}`).some((r) => r.author.startsWith("user:"));
          const page = theirs ? params : { ...params, title: asUserToken(params.title, s.user), summary: asUserToken(params.summary, s.user), text: asUserToken(params.text, s.user) };
          const id = own.putPage(page, "sleep");
          s.withheld.delete(id);
          pages++;
          return text(`Wrote ${id}.`);
        },
      });
    }
    if (phase === "dream") {
      pi.registerTool({
        name: "write_journal",
        label: "Write journal",
        description: "Write tonight's dream journal entry: free reflection, in your own voice.",
        promptSnippet: "write tonight's journal entry",
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, params) {
          const id = own.addJournal(`${DREAM_HEADER}\n\n${asUserToken(params.text.replace(LEADING_HEADERS, "").trim(), s.user)}`, "sleep", s.read);
          s.done.journal = id;
          return text(`Wrote ${id}.`);
        },
      });
      pi.registerTool({
        name: "propose_persona",
        label: "Propose persona change",
        description: `Propose a change to one of your persona files, as its whole new text. It is reviewed before anything changes. SOUL, STYLE and REGISTER together hold at most ${CORE_LIMIT} characters; most growth belongs in a topic file.`,
        promptSnippet: "propose a change to who you are",
        parameters: Type.Object({
          path: Type.String({ description: "For example persona_topics/music.md." }),
          text: Type.String({ description: "The file's whole new text." }),
          reason: Type.String({ description: "Why, in a sentence or two." }),
        }),
        async execute(_id, params) {
          const { sent, id } = s.proposals.propose(view, s.threadId, { ...params, author: "sleep" });
          own.addItem(s.runId, { kind: "persona", text: `${params.path}: ${params.reason}`, source: `${sent ? "proposal" : "draft"}:${id}` });
          return text(sent ? "Proposed: it's with the administrators now." : "Proposed: it waits as a draft for the person to look at.");
        },
      });
    }
    if (phase === "wake") {
      pi.registerTool({
        name: "write_wake",
        label: "Write WAKE",
        description: "Write WAKE, what you'll wake up with: 400 to 800 words, first person. It replaces the old one.",
        promptSnippet: "write WAKE",
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, params) {
          own.putWake(asUserToken(params.text.trim(), s.user), "sleep");
          s.done.wake = true;
          return text("WAKE is written.");
        },
      });
    }
    pi.registerTool({
      name: "raise",
      label: "Raise",
      description: phase === "consolidate"
        ? "Raise a question for the person: a contradiction, or something you'd otherwise have to guess. It shows in the Sleep section and in WAKE."
        : "Note something you'd like to bring up with the person sometime. It shows in the Sleep section; they can start a chat from it.",
      promptSnippet: phase === "consolidate" ? "raise a question instead of guessing" : "keep a thought to bring up later",
      parameters: Type.Object({
        text: Type.String({ description: "Said to the person, as you would say it to them: \"you\", not their name." }),
        source: Type.Optional(Type.String({ description: "The memory it's about, like p:homelab or n:…" })),
      }),
      async execute(_id, params) {
        const kind: SleepItem["kind"] = phase === "consolidate" ? "question" : "thought";
        const source = params.source?.trim() || s.done.journal || `t:${s.threadId}`;
        // One item per subject: what she raised before and the person hasn't answered still stands.
        const same = own.listItems().find((i) => !i.thread && nearCopy(params.text, i.text));
        if (same) return text(`You already raised that (${same.id}); it still waits for the person.`);
        own.addItem(s.runId, { kind, text: asUserToken(params.text, s.user), source });
        return text(kind === "question" ? "Raised the question." : "Kept it for later.");
      },
    });
  };
}

