import { EventEmitter } from "node:events";
import type { AgentSessionEvent, ExtensionFactory } from "@earendil-works/pi-coding-agent";
import {
  pronounLabel, ABOUT_USER, CORE_LIMIT, projectSlug, emptySleepMaterial, dreamsOnDeleted, kindOf, NoModel, CloudModelForbidden, Offline, resolve, sleepInstruction, splitId, tidyScope, tidyScopes, zoneOf,
  type CallContext, type Memory, type Models, type PersonaProposals, type PersonaStore, type Pool, type PoolView, type Scope,
  type SkipReason, type SleepItem, type SleepMaterial, type SleepLimit, type SleepPhase, type SleepRunRecord, type Users,
  type SleepMode,
} from "@lyrica/core";
import { Type } from "typebox";
import { createLyricaExtension, type ThreadContext } from "./index.ts";
import { hiddenBy, localOnlyWords, nearCopy } from "./memory.ts";
import { saveLine } from "./tools.ts";
import { openThreadSession } from "./session.ts";
import { wholeWord } from "./whole-word.ts";
export type { SleepMode } from "@lyrica/core";

// Sleep (docs/sleep.md): tidy → dream → wake, each an agentic Pi session in a
// `sleep` thread of the pool, with the persona and memory tools only. Tidy
// runs once for each scope with something new: memory outside projects, and
// each project. Each user's runs go one at a time; different users' runs go side by side.

export const PHASES: readonly SleepPhase[] = ["tidy", "dream", "wake"];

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

/** How much of a failed phase's error its run keeps, for the Sleep page. */
const ERROR_MAX = 300;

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

/** What a run does (Sleep.plan): its phases, the time it covers to, its material, and the scopes a stopped Tidy finished. */
interface Plan { phases: SleepPhase[]; until: string; material: SleepMaterial; resume?: SleepRunRecord; tidied: Record<string, string> }
export type SleepRun = SleepRunRecord;

interface Who { userId: string; pool: Pool; runId: string }
export type SleepEvent =
  | ({ type: "queued"; reason: SleepRun["reason"] } & Who)
  | ({ type: "started"; reason: SleepRun["reason"] } & Who)
  | ({ type: "phase"; phase: SleepPhase; state: "started" | "done" | "stopped" } & Who)
  | ({ type: "finished"; status: SleepRun["status"]; skipReason?: SkipReason } & Who);

/** The wake phase's hidden memory: the old WAKE, which its instruction shows beside the lines written since. */
/** How long a recall waits for its query's vector before searching by words alone, as in a conversation. */
const EMBED_WAIT_MS = 8_000;
const hideFromWake = (id: string): boolean => id === "wake";

const SETTING = "sleep.mode";
const FALLBACK = "sleep.fallback";
const TIME = "sleep.time";
const CLOCK = /^([01]\d|2[0-3]):[0-5]\d$/;

export class Sleep {
  readonly events = new EventEmitter();
  readonly limits: SleepLimits;
  /** Each user's runs, one at a time: their pools never sleep side by side. Other users' runs don't wait for them. */
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly running = new Map<string, { pool: Pool; stopped: boolean; abort?: () => Promise<void>; done: Promise<unknown> }>();
  /** Runs asked for and not yet begun, by `userId/pool`: they wait for the run going now. */
  private readonly pending = new Map<string, number>();
  /** How often each user's sleep was stopped: a run asked for before the latest stop doesn't begin. */
  private readonly stops = new Map<string, number>();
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

  /** Each pool has its own schedule, scheduled unless set to manual. */
  mode(userId: string, pool: Pool): SleepMode {
    return this.setting(userId, `${SETTING}.${pool}`) === "manual" ? "manual" : "scheduled";
  }

  setMode(userId: string, pool: Pool, mode: SleepMode): void {
    if (mode !== "scheduled" && mode !== "manual") throw new Error("sleep mode is scheduled or manual");
    this.setting(userId, `${SETTING}.${pool}`, mode);
  }

  /** Fallback for a pool's sleep phases, on unless turned off. Off, each phase uses its list's first model only. */
  fallback(userId: string, pool: Pool): boolean { return this.setting(userId, `${FALLBACK}.${pool}`) !== "off"; }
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
    const db = this.o.users.userDb(userId);
    if (time === null) db.prepare("DELETE FROM settings WHERE key = ?").run(`${TIME}.${pool}`);
    else db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(`${TIME}.${pool}`, time);
    this.times.delete(userId);
  }

  /** Reads the user's sleep times from user.db again, after a settings import wrote them. */
  forgetTimes(userId: string): void {
    this.times.delete(userId);
  }

  private setting(userId: string, key: string, value?: string): string | undefined {
    const db = this.o.users.userDb(userId);
    if (value !== undefined) db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)").run(key, value);
    return (db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined)?.value;
  }

  /** Sleeps one pool, after whatever run of the same user's is going now. Never throws for a skip: it is the run's status. */
  run(userId: string, pool: Pool, reason: SleepRun["reason"]): Promise<SleepRun> {
    const key = `${userId}/${pool}`;
    this.pending.set(key, (this.pending.get(key) ?? 0) + 1);
    // Until it begins (behind another run, for as long as that takes), the pool says it waits, so a page shows it.
    this.emit({ type: "queued", userId, pool, runId: "", reason });
    const stops = this.stops.get(userId);
    const next = (this.queues.get(userId) ?? Promise.resolve()).then(() => {
      const n = (this.pending.get(key) ?? 1) - 1;
      if (n > 0) this.pending.set(key, n); else this.pending.delete(key);
      if (this.stops.get(userId) !== stops) return this.dropped(userId, pool, reason);
      return this.runNow(userId, pool, reason);
    });
    const tail = next.catch(() => {});
    this.queues.set(userId, tail);
    // The last run of a user's queue leaves no entry behind.
    void tail.then(() => { if (this.queues.get(userId) === tail) this.queues.delete(userId); });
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
      return down ?? {};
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

  /**
   * Lock and shutdown: the running phase stops, and the run is marked partial. A run still waiting behind it is
   * dropped unrecorded, so the next unlock sees that pool's night as missed. Resolves once the running one is recorded.
   */
  async stop(userId: string): Promise<void> {
    this.stops.set(userId, (this.stops.get(userId) ?? 0) + 1);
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

  /** A run that never began: said to the page, recorded nowhere. */
  private dropped(userId: string, pool: Pool, reason: SleepRun["reason"]): SleepRun {
    const at = new Date().toISOString();
    this.emit({ type: "finished", userId, pool, runId: "", status: "skipped", skipReason: "no-key" });
    return { id: "", reason, status: "skipped", skipReason: "no-key", until: at, phases: {}, startedAt: at, finishedAt: at };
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
      return this.dropped(userId, pool, reason);
    }
    const state = { pool, stopped: false, abort: undefined as (() => Promise<void>) | undefined, done: Promise.resolve() as Promise<unknown> };
    let finish!: () => void;
    state.done = new Promise<void>((r) => (finish = r));
    this.running.set(userId, state);
    const view = this.o.memory.openThreadView(userId, pool);
    let live: string | undefined;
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
      const down = await this.probe(userId, pool, plan.phases);
      if (down) return skip(down.skip);

      const runId = plan.resume?.id ?? view.own.startSleepRun(reason, plan.until, begun);
      this.active.add(live = runId);
      const phases: SleepRun["phases"] = { ...(plan.resume?.phases ?? {}) };
      // Tidy's scopes are recorded as each finishes, so a run stopped part way doesn't tidy them again (plan).
      const scopes: Record<string, string> = { ...plan.tidied };
      const tidied = (key: string) => {
        scopes[key] = plan.until;
        view.own.updateSleepRun(runId, { phases: { ...phases, tidy: { thread: phases.tidy?.thread ?? "", done: false, scopes } } });
      };
      view.own.updateSleepRun(runId, { status: "running" });
      this.emit({ type: "started", userId, pool, runId, reason });
      let ok = true;
      for (const phase of plan.phases) {
        if (state.stopped) { ok = false; break; }
        this.emit({ type: "phase", userId, pool, runId, phase, state: "started" });
        const began = new Date().toISOString();
        const result = await this.phase(view, userId, pool, runId, phase, plan.material, state, keepOut, { tidied });
        // The person's line for tonight is spent once a dream that saw it has written its entry.
        if (phase === "dream" && result.ok) view.own.clearSleepFocus(began);
        phases[phase] = {
          thread: result.thread, done: result.ok, ...(result.limit ? { limit: result.limit } : {}), ...(result.error ? { error: result.error } : {}),
          ...(phase === "tidy" && !result.ok && Object.keys(scopes).length ? { scopes } : {}),
        };
        view.own.updateSleepRun(runId, { phases });
        this.emit({ type: "phase", userId, pool, runId, phase, state: result.ok ? "done" : "stopped" });
        if (result.ok) continue;
        ok = false;
        // A Tidy too big for its limits would stop at them every night, so the dream and WAKE don't wait for it. The watermark
        // does: the next Tidy has the rest.
        if (phase !== "tidy" || !result.limit || state.stopped) break;
      }
      const status = ok ? "complete" : "partial";
      // A phase the plan's usage limit cut off: the rest waits for the reset, as a skipped run would.
      const cut = !ok && !state.stopped ? this.limitedPlan(userId, pool, plan.phases) : undefined;
      if (cut) this.waiting.set(`${userId}/${pool}`, { userId, pool, endpointId: cut });
      view.own.updateSleepRun(runId, { status, finished: true });
      this.log(`sleep ${pool}: ${status} in ${Math.round((Date.now() - started) / 1000)} s`);
      this.emit({ type: "finished", userId, pool, runId, status });
      return view.own.getSleepRun(runId)!;
    } finally {
      // Also after a storage error, or every later night would find this run still going.
      if (live) this.active.delete(live);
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
   * When a user's key comes back: a pool whose last run ended before `since`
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
        // By when each ended: a run resumed on a later night keeps the time it first began.
        const last = view.own.listSleepRuns(20);
        missed = !!last.length && last.every((r) => (r.finishedAt ?? r.startedAt) < since);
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
   * What this run does, or undefined when there's nothing to do (docs/sleep.md, "Watermark and limits"):
   *
   * - Anything new since the watermark: a whole night over it. A run stopped after its Tidy is then left as it is,
   *   since this night's Dream and Wake cover its time too, rather than waiting a night behind it.
   * - Nothing new, and the last run stopped after its Tidy: that run's Dream and Wake.
   *
   * A Tidy stopped part way kept the scopes it finished (`scopes`): each of those is tidied again only for what
   * came after the time it covered. Only a deletion new since the watermark: Tidy (which has nothing to do, and so
   * moves the watermark) and Wake, so WAKE stops saying what went; no dream.
   */
  private plan(view: PoolView, keepOut?: (id: string) => boolean): Plan | undefined {
    const last = view.own.listSleepRuns(20).find((r) => r.status !== "skipped");
    if (last?.status === "running" && this.active.has(last.id)) return undefined;
    if (last?.status === "running") { view.own.updateSleepRun(last.id, { status: "partial", finished: true }); last.status = "partial"; }
    const since = view.own.watermark();
    const until = new Date().toISOString();
    const tidied = last && last.status !== "complete" && !last.phases.tidy?.done ? { ...last.phases.tidy?.scopes } : {};
    const material = shown(this.material(view, since, until, tidied), keepOut);
    // A line the person left for tonight is reason enough to sleep.
    if (material.threads.length || material.edited.length || view.own.sleepFocus()) return { phases: [...PHASES], until, material, tidied };
    if (view.own.deletedSince(since, until)) return { phases: ["tidy", "wake"], until, material, tidied };
    const unfinished = last && last.status !== "complete" && last.phases.tidy?.done ? last : undefined;
    // A Wake that ran with no Dream before it: a night after a deletion, which has none, so only Wake is left.
    const left = unfinished && PHASES.filter((p) => !unfinished.phases[p]?.done && !(p === "dream" && !unfinished.phases.dream && unfinished.phases.wake));
    if (unfinished && left) return { phases: left, until: unfinished.until, material: emptySleepMaterial(), resume: unfinished, tidied: {} };
    return undefined;
  }

  /**
   * The night's material from the watermark, except for the scopes a stopped Tidy finished: theirs is only what came
   * after the time it covered. A thread's scope is its project's (or "" outside projects); a page or line's, its page's.
   */
  private material(view: PoolView, since: string | undefined, until: string, tidied: Record<string, string>): SleepMaterial {
    const all = view.own.sleepMaterial(since, until);
    if (!Object.keys(tidied).length) return all;
    const later = new Map<string, SleepMaterial>();
    for (const at of new Set(Object.values(tidied))) later.set(at, view.own.sleepMaterial(at, until));
    const scopeOfId = (id: string) => view.own.get(id, { raw: true })?.project ?? "";
    const pick = <T>(key: (m: SleepMaterial) => T[], scope: (x: T) => string): T[] => [
      ...key(all).filter((x) => tidied[scope(x)] === undefined),
      ...[...later].flatMap(([at, m]) => key(m).filter((x) => tidied[scope(x)] === at)),
    ];
    return {
      threads: pick((m) => m.threads, (t) => t.project ?? ""),
      edited: pick((m) => m.edited, (e) => scopeOfId(e.id)),
      changed: pick((m) => m.changed, scopeOfId).sort(),
    };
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
    // Apply the same rule to search hits, their context and read_memory windows, in every
    // phase. Consult the owning pool live, including general memory read from private sleep.
    let threads: string[] = [];
    let local: ((id: string) => boolean) | undefined;
    return (id) => {
      const now = this.o.models.localOnlyThreads(userId);
      if (now.join() !== threads.join()) local = localOnlyWords(view, threads = now);
      if (local?.(id)) return true;
      const ref = splitId(id);
      if (!ref?.id.startsWith("e:")) return false;
      const store = !ref.pool || ref.pool === view.pool ? view.own : view.reads.find((r) => r.pool === ref.pool);
      return store?.isExcludedSource(ref.id) ?? true;
    };
  }

  /** A cheap check of each phase's model. Returns why it can't run, if it can't: no machine answers, or no model is set that it may use. */
  private async probe(userId: string, pool: Pool, phases: SleepPhase[]): Promise<{ skip: SkipReason; reason: string } | undefined> {
    try {
      for (const p of phases) await this.context(userId, pool, p);
    } catch (err) {
      if (err instanceof Offline) return { skip: "endpoint-down", reason: err.message };
      if (err instanceof NoModel || err instanceof CloudModelForbidden) return { skip: "no-model", reason: (err as Error).message };
      throw err;
    }
    return undefined;
  }

  /**
   * One phase. Tidy is one session for each scope with something new (memory outside projects, then each project),
   * and is done when all are. One that stops at a limit doesn't hold up the others. A night with only a line left for the dream has none. Dream and Wake read and write
   * memory outside projects only.
   */
  private async phase(view: PoolView, userId: string, pool: Pool, runId: string, phase: SleepPhase, material: SleepMaterial,
    state: { stopped: boolean; abort?: () => Promise<void> }, keepOut: ((id: string) => boolean) | undefined,
    progress: { tidied: (scope: string) => void }): Promise<{ thread: string; ok: boolean; limit?: SleepLimit; error?: string }> {
    if (phase !== "tidy") return this.session(view, userId, pool, runId, phase, tidyScope(view), material, state, keepOut);
    let first: { thread: string; ok: boolean; limit?: SleepLimit; error?: string } | undefined;
    let limit: SleepLimit | undefined;
    for (const project of tidyScopes(view, material)) {
      // Nothing of it is left to show once its threads went local-only during the run.
      if (!tidyScopes(view, shown(material, keepOut)).includes(project)) continue;
      const result = await this.session(view, userId, pool, runId, phase, tidyScope(view, project), material, state, keepOut);
      first ??= result;
      if (!result.ok && (!result.limit || state.stopped)) return { ...result, thread: first.thread };
      if (result.limit) { limit ??= result.limit; continue; }
      progress.tidied(project ?? "");
    }
    if (limit) return { thread: first!.thread, ok: false, limit };
    return first ?? { thread: "", ok: !state.stopped };
  }

  /**
   * `night`: the run's material, without what went local-only since. A thread of General that goes local-only while a
   * session runs ends it before its next request, whatever its model: its words may be in the session's context, and
   * what sleep writes reaches every General thread. The rest of the run waits for the next sleep.
   */
  private async session(view: PoolView, userId: string, pool: Pool, runId: string, phase: SleepPhase, scope: Scope, night: SleepMaterial,
    state: { stopped: boolean; abort?: () => Promise<void> }, keepOut?: (id: string) => boolean): Promise<{ thread: string; ok: boolean; limit?: SleepLimit; error?: string }> {
    const user = this.o.users.get(userId)!;
    const thread = view.own.createThread({ interface: "sleep", title: `Sleep: ${phase}` });
    const done: SleepTools["done"] = { wake: false };
    let ok = false;
    let limit: SleepLimit | undefined;
    let error: string | undefined;
    const localThen = new Set(this.o.models.localOnlyThreads(userId));
    const material = shown(night, keepOut);
    try {
      const { call, ref } = await this.context(userId, pool, phase);
      const window = this.o.models.offering(userId, ref.offeringId)?.offering.contextWindow ?? 0;
      const budget = Math.max(this.limits.tokens, this.limits.windows * window);
      const ctx: ThreadContext = { user, pool, interface: "sleep", threadId: thread.id, view, call };
      // What the dream is shown of memory, kept with its journal entry so it goes when any of it is deleted.
      const read = new Set<string>();
      const hide = hiddenBy(phase === "wake" ? hideFromWake : undefined, keepOut);
      const tools: SleepTools = { view, scope, runId, threadId: thread.id, read, proposals: this.o.proposals, done, user: user.profile.displayName, hide };
      let lyrica: ReturnType<typeof createLyricaExtension>;
      const { session, dispose } = await openThreadSession({
        thread: ctx, models: this.o.models, cwd: this.o.cwd,
        beforeDispatch: () => {
          if (pool === "general" && this.o.models.localOnlyThreads(userId).some((t) => !localThen.has(t))) throw new CloudModelForbidden("a thread went local-only while this ran");
        },
        settings: { retry: { enabled: this.limits.retries > 0, maxRetries: this.limits.retries, baseDelayMs: this.limits.retryDelayMs } },
        extensions: [
          lyrica = createLyricaExtension(ctx, {
            persona: () => this.o.persona.read(), profile: () => this.o.users.get(userId)!.profile,
            // The session reads the scope sleep gives it, and nothing is recalled for it: its instruction says what to read.
            memoryTools: "read", scope: () => scope, autoRecall: false,
            // Tidy's instruction holds the page about the user and the page index, with line IDs; WAKE is no use to it.
            // Left in the system prompt too, they'd be sent twice on every turn (docs/sleep.md, "Tidy").
            ...(phase === "tidy" ? { omit: ["wake", "about", "pageIndex"] as const } : {}),
            // Recall by meaning, as in a conversation: each pool's index model, asked in the run's context. General sleep
            // never sees a local-only thread's words (`keepOut`), so the queries it writes may go to a cloud embedder as its prompt may.
            embed: (text: string, pools: readonly Pool[]) => this.o.models.queryVectors(call, text, pools, { timeoutMs: EMBED_WAIT_MS }),
            ...(phase === "dream" ? { reached: (ids: string[]) => { for (const id of ids) read.add(id); } } : {}), ...(hide ? { hide } : {}),
          }),
          sleepTools(phase, tools),
          lyrica.finish,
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
          error = e.message.stopReason === "error" ? e.message.errorMessage : undefined;
          if (tokens > budget) halt("tokens");
        }
      });
      const timer = setTimeout(() => halt("time"), this.limits.timeoutMs);
      try {
        if (!state.stopped) await session.prompt(sleepInstruction(phase, { view, scope, user: user.profile.displayName, zone: zoneOf(user.profile), pronouns: pronounLabel(user.profile.pronouns), material, runId, ...(hide ? { hide } : {}) }));
      } catch (err) {
        failed = true;
        error = (err as Error).message;
      } finally {
        clearTimeout(timer);
        unsubscribe();
        state.abort = undefined;
        dispose();
      }
      if (limit) this.log(`sleep ${pool} ${phase} stopped at its ${limit} limit`);
      if (!failed && phase === "dream" && !done.journal) error = "The model ended without writing a dream.";
      if (!failed && phase === "wake" && !done.wake) error = "The model ended without writing WAKE.";
      ok = !failed && !error && !limit && !state.stopped;
    } catch (err) {
      error = (err as Error).message;
      this.log(`sleep ${pool} ${phase} failed: ${(err as Error).name}`);
    }
    // A stop (Lock, an update) and a limit say themselves why the phase ended.
    return { thread: thread.id, ok, ...(limit ? { limit } : error && !state.stopped ? { error: error.slice(0, ERROR_MAX) } : {}) };
  }

  private log(line: string): void { this.o.log?.(line); }
}

/** The night's material without what the run must not see now. */
const shown = (m: SleepMaterial, keepOut?: (id: string) => boolean): SleepMaterial => keepOut
  ? { ...m, threads: m.threads.filter((t) => !keepOut(`t:${t.id}`)), edited: m.edited.filter((e) => !keepOut(e.id)) } : m;

// --- The sleep-only tools ---

interface SleepTools {
  view: PoolView;
  /** Where this session reads and writes: memory outside projects, or one project. */
  scope: Scope;
  runId: string;
  threadId: string;
  proposals: PersonaProposals;
  /** What this phase wrote: tonight's journal entry, and whether WAKE is written. */
  done: { journal?: string; wake: boolean };
  /** The person's display name, written as {user} wherever sleep writes it. */
  user: string;
  /** The IDs of what the dream phase was shown of memory. */
  read: Set<string>;
  /** What the session must not see (a local-only thread's words): never a line's source either. */
  hide?: (id: string) => boolean;
}

/** The person's whole display name as {user}. Only the whole name: a first name alone can be a date ("May 3rd") or someone else. */
export function asUserToken(text: string, name: string): string {
  const n = name.trim();
  if (n.length < 2) return text;
  return text.replace(new RegExp(`(?<!\\{)${wholeWord(n)}(?!\\})`, "gu"), "{user}");
}


const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

/** The tools for one phase: Tidy writes lines and pages and raises questions; the dream writes the journal and proposes persona changes; Wake writes WAKE. */
export function sleepTools(phase: SleepPhase, s: SleepTools): ExtensionFactory {
  const { view } = s;
  const own = view.own;
  /** A line of this session's scope in its own pool, by ID: Tidy changes nothing else. */
  const mine = (id: string): string => {
    const found = resolve(s.scope, id.trim());
    if (!found || found.prefix || kindOf(found.id) !== "line" || s.hide?.(found.id)) throw new Error(`there is no line ${id} here`);
    return found.id;
  };
  return (pi) => {
    if (phase === "tidy") {
      pi.registerTool({
        name: "remember",
        label: "Remember",
        description: "Add lines that conversation never saved, or correct one in place. Each line is one fact on the page it belongs to, with the message it came from as its source. Write {user} for the person.",
        promptSnippet: "add lines that were missed, each with its source",
        parameters: Type.Object({
          lines: Type.Array(Type.Object({
            page: Type.String({ description: "The page it belongs on: an ID (p:…), or a title for a new page." }),
            summary: Type.Optional(Type.String({ description: "For a new page only: one line saying what the page is about." })),
            text: Type.String({ description: "One fact, in a sentence or two." }),
            source: Type.String({ description: "The message it came from, like e:web/3f7a2c#41." }),
            replaces: Type.Optional(Type.String({ description: "The ID of the line (l:…) this one corrects." })),
          }), { minItems: 1 }),
        }),
        async execute(_id, params) {
          return text(params.lines.map((line) => {
            try {
              const source = line.source.trim().replace(/^\[|\]$/g, "");
              const found = resolve(s.scope, source);
              if (!found || found.prefix || kindOf(found.id) !== "entry" || s.hide?.(found.id)) throw new Error(`${source} isn't a message here: a line's source is a message of a conversation you were shown`);
              const replaces = line.replaces ? mine(line.replaces) : undefined;
              return saveLine(view, s.scope, { page: line.page, ...(line.summary ? { summary: asUserToken(line.summary, s.user) } : {}), text: asUserToken(line.text, s.user), ...(replaces ? { replaces } : {}) }, { author: "sleep", source: found.id, run: s.runId, hide: s.hide }).said;
            } catch (err) {
              return `Not saved (${line.text.slice(0, 40)}${line.text.length > 40 ? "…" : ""}): ${(err as Error).message}.`;
            }
          }).join("\n"));
        },
      });
      pi.registerTool({
        name: "merge_lines",
        label: "Merge lines",
        description: "Fold lines of one page that say the same thing, or follow one piece of work step by step, into one line. It takes the first line's place and keeps every source the lines had. A line the person wrote can't be folded.",
        promptSnippet: "fold repeated lines into one",
        parameters: Type.Object({
          lines: Type.Array(Type.String(), { minItems: 2, description: "The lines' IDs (l:…), all on one page." }),
          text: Type.String({ description: "The one line that says what they said." }),
        }),
        async execute(_id, params) {
          const id = own.mergeLines(params.lines.map(mine), asUserToken(params.text, s.user), "sleep", s.runId);
          return text(`Merged into [${id}].`);
        },
      });
      pi.registerTool({
        name: "move_lines",
        label: "Move lines",
        description: "Move lines to the end of another page here, to divide a page that is close to its size or to put a line where it belongs. Make the page first with write_page if it isn't there.",
        promptSnippet: "move lines to another page",
        parameters: Type.Object({
          lines: Type.Array(Type.String(), { minItems: 1, description: "The lines' IDs (l:…)." }),
          page: Type.String({ description: "The page they go to, like p:homelab." }),
        }),
        async execute(_id, params) {
          const named = params.page.trim();
          // The page about the user, and a project's main page, are there to move to even before they have a line.
          const fixed = !s.scope.project && named === ABOUT_USER ? own.aboutPage("sleep", s.runId)
            : s.scope.project && named === `p:${projectSlug(s.scope.project)}` ? own.mainPage(s.scope.project, "sleep", s.runId) : named;
          const page = own.get(fixed, { raw: true });
          if (page?.kind !== "page" || (page.project ?? undefined) !== s.scope.project) throw new Error(`there is no page ${params.page} here`);
          own.moveLines(params.lines.map(mine), page.id, "sleep", s.runId);
          return text(`Moved to [${page.id}].`);
        },
      });
      pi.registerTool({
        name: "write_page",
        label: "Write page",
        description: "Make a page for one subject (it starts with no lines), or correct a page's title or one-line summary. A page's lines are written with remember, merge_lines and move_lines.",
        promptSnippet: "make a page, or correct its summary",
        parameters: Type.Object({
          page: Type.Optional(Type.String({ description: "The page to correct, like p:homelab. Leave out to make a new one." })),
          title: Type.Optional(Type.String()),
          summary: Type.Optional(Type.String({ description: "One line, for the page index." })),
        }),
        async execute(_id, params) {
          const title = params.title === undefined ? undefined : asUserToken(params.title, s.user);
          const summary = params.summary === undefined ? undefined : asUserToken(params.summary, s.user);
          if (!params.page) {
            if (!title?.trim() || !summary?.trim()) throw new Error("a new page needs a title and a one-line summary");
            const id = own.createPage({ title, summary, ...(s.scope.project ? { project: s.scope.project } : {}) }, "sleep", s.runId);
            return text(`Made [${id}].`);
          }
          const page = own.get(params.page.trim(), { raw: true });
          if (page?.kind !== "page" || (page.project ?? undefined) !== s.scope.project) throw new Error(`there is no page ${params.page} here`);
          own.editPage(page.id, { ...(title !== undefined ? { title } : {}), ...(summary !== undefined ? { summary } : {}) }, "sleep", s.runId);
          return text(`Corrected [${page.id}].`);
        },
      });
    }
    // The dream's only output beyond its journal entry is a persona suggestion (docs/sleep.md, "Dream").
    if (phase !== "dream") pi.registerTool({
      name: "raise",
      label: "Raise",
      description: phase === "tidy"
        ? `Raise a question for the person: a contradiction, or something you'd otherwise have to guess. It shows in the Sleep section${s.scope.project ? "" : " and in WAKE"}.`
        : "Note something you'd like to bring up with the person sometime. It shows in the Sleep section; they can start a chat from it.",
      promptSnippet: phase === "tidy" ? "raise a question instead of guessing" : "keep a thought to bring up later",
      parameters: Type.Object({
        text: Type.String({ description: "Said to the person, as you would say it to them: \"you\", not their name." }),
        source: Type.Optional(Type.String({ description: "The memory it's about, like p:homelab or l:…" })),
      }),
      async execute(_id, params) {
        const kind: SleepItem["kind"] = phase === "tidy" ? "question" : "thought";
        const source = params.source?.trim() || `t:${s.threadId}`;
        // One item per subject: what was raised before and the person hasn't answered still stands.
        const same = own.listItems().find((i) => !i.thread && nearCopy(params.text, i.text));
        if (same) return text(`You already raised that (${same.id}); it still waits for the person.`);
        // A project's question stays in its project.
        own.addItem(s.runId, { kind, text: asUserToken(params.text, s.user), source, ...(s.scope.project ? { project: s.scope.project } : {}) });
        return text(kind === "question" ? "Raised the question." : "Kept it for later.");
      },
    });
    if (phase === "dream") {
      pi.registerTool({
        name: "write_journal",
        label: "Write journal",
        description: "Write tonight's dream journal entry: free reflection, in your own voice.",
        promptSnippet: "write tonight's journal entry",
        parameters: Type.Object({ text: Type.String() }),
        async execute(_id, params) {
          if (!params.text.trim()) throw new Error("the entry is empty: write tonight's journal entry as text");
          const id = own.addJournal(asUserToken(params.text.trim(), s.user), "sleep", s.read);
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
          if (!params.text.trim()) throw new Error("WAKE is empty: write it as text, 400 to 800 words");
          own.putWake(asUserToken(params.text.trim(), s.user), "sleep", s.runId);
          s.done.wake = true;
          return text("WAKE is written.");
        },
      });
    }
  };
}
