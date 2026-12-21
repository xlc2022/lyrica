import { STARTS_MAX } from "./api.ts";
import { checkLoras, INSTRUCTIONS_LIMIT, type ModelRef, type Pool, type ThinkingLevel, type ThreadLoras, type Users, type UserDb } from "@lyrica/core";

// What a user sets about threads and projects that isn't conversation: thread
// pins, and each project's settings (paused, the model, thinking and Fallback its new
// threads start with) and which suggested threads were started. All in the
// user's encrypted user.db, including unsaved Instructions drafts.

export interface ProjectSettings {
  paused: boolean;
  draftInstructions?: string;
  /** The chat model new threads of the project start with; none: the project chat's. */
  model?: ModelRef | ModelRef[];
  thinking?: ThinkingLevel;
  /** LoRA strengths its new threads start with, for the model they were chosen for. */
  loras?: ThreadLoras;
  /** Fallback for its new threads; none: the project chat's. */
  fallback?: boolean;
  /** The project chat looks at what the person and its threads said (watch.ts), while `checkIn` is on too. On unless turned off. */
  watch: boolean;
  /** Check on threads: the project chat may wait in a turn for its working threads (a bare sleep), and looks go only while it is on. On unless turned off; off, it waits for their wakes. */
  checkIn: boolean;
  /** Child threads the project chat may start in one request; none: the default (`ThreadsLimits.perRequest`). */
  starts?: number;
  /** The agent's `threads instructions` stores a draft for the user to save instead of saving. Off unless turned on; only the user turns it off. */
  askFirst: boolean;
}

/** A project_settings row. */
interface Row {
  paused: number; model: string | null; thinking: string | null; watch: number; fallback: number | null; draft_instructions: string | null;
  check_in: number; ask_first: number; starts: number | null; loras: string | null;
}

export class Projects {
  constructor(private readonly users: Users) {}

  /** Pinned threads, as `pool/thread`. */
  pinned(userId: string): Set<string> {
    return new Set(this.db(userId, (db) => db.prepare("SELECT pool, thread FROM pinned_threads").all() as { pool: string; thread: string }[])
      .map((r) => `${r.pool}/${r.thread}`));
  }

  pin(userId: string, pool: Pool, thread: string, pinned: boolean): void {
    this.db(userId, (db) => pinned
      ? db.prepare("INSERT OR IGNORE INTO pinned_threads (pool, thread, pinned_at) VALUES (?, ?, ?)").run(pool, thread, new Date().toISOString())
      : db.prepare("DELETE FROM pinned_threads WHERE pool = ? AND thread = ?").run(pool, thread));
  }

  settings(userId: string, pool: Pool, project: string): ProjectSettings {
    const row = this.db(userId, (db) => db.prepare("SELECT * FROM project_settings WHERE pool = ? AND thread = ?").get(pool, project)) as Row | undefined;
    return {
      paused: row?.paused === 1,
      watch: row?.watch !== 0,
      checkIn: row?.check_in !== 0,
      askFirst: row?.ask_first === 1,
      ...(row?.starts ? { starts: Math.min(row.starts, STARTS_MAX) } : {}),
      ...(row?.loras ? { loras: JSON.parse(row.loras) as ThreadLoras } : {}),
      ...(row?.draft_instructions !== null && row?.draft_instructions !== undefined ? { draftInstructions: row.draft_instructions } : {}),
      ...(row?.model ? { model: JSON.parse(row.model) as ModelRef | ModelRef[] } : {}),
      ...(row?.thinking ? { thinking: row.thinking as ThinkingLevel } : {}),
      ...(row?.fallback === 0 || row?.fallback === 1 ? { fallback: row.fallback === 1 } : {}),
    };
  }

  /** Changes some of a project's settings; `null` clears the model, thinking, LoRA strengths, start limit or Fallback. */
  set(userId: string, pool: Pool, project: string, change: { loras?: ThreadLoras | null; checkIn?: boolean; askFirst?: boolean; starts?: number | null; paused?: boolean; model?: ModelRef | ModelRef[] | null; thinking?: ThinkingLevel | null; fallback?: boolean | null; watch?: boolean; draftInstructions?: string | null }): ProjectSettings {
    if (change.fallback !== undefined && change.fallback !== null && typeof change.fallback !== "boolean") throw new Error("fallback is true, false or null");
    const draft = change.draftInstructions;
    if (draft !== undefined && draft !== null && (typeof draft !== "string" || draft.length > INSTRUCTIONS_LIMIT)) throw new Error(`a project draft has at most ${INSTRUCTIONS_LIMIT} characters`);
    if (change.checkIn !== undefined && typeof change.checkIn !== "boolean") throw new Error("checkIn is true or false");
    if (change.askFirst !== undefined && typeof change.askFirst !== "boolean") throw new Error("askFirst is true or false");
    if (change.starts !== undefined && change.starts !== null && (!Number.isInteger(change.starts) || change.starts < 1)) throw new Error("starts is a whole number from 1, or null");
    const loras = change.loras === undefined ? undefined : change.loras === null || !change.loras.list.length ? null : checkLoras(change.loras);
    const now = this.settings(userId, pool, project);
    const pick = <T>(next: T | null | undefined, was: T | undefined): T | undefined => next === undefined ? was : next ?? undefined;
    const model = pick(change.model, now.model), thinking = pick(change.thinking, now.thinking), fallback = pick(change.fallback, now.fallback);
    // Above the most it is clamped, as the number box shows.
    const starts = pick(change.starts === undefined || change.starts === null ? change.starts : Math.min(change.starts, STARTS_MAX), now.starts);
    const kept = pick(loras, now.loras);
    this.db(userId, (db) => db.prepare(`INSERT INTO project_settings (pool, thread, paused, model, thinking, watch, fallback, draft_instructions, check_in, ask_first, starts, loras)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(pool, thread) DO UPDATE SET paused = excluded.paused, model = excluded.model, thinking = excluded.thinking,
        watch = excluded.watch, fallback = excluded.fallback, draft_instructions = excluded.draft_instructions, check_in = excluded.check_in, ask_first = excluded.ask_first,
        starts = excluded.starts, loras = excluded.loras`)
      .run(pool, project, (change.paused ?? now.paused) ? 1 : 0, model ? JSON.stringify(model) : null, thinking ?? null, (change.watch ?? now.watch) ? 1 : 0,
        fallback === undefined ? null : fallback ? 1 : 0,
        change.draftInstructions === undefined ? now.draftInstructions ?? null : change.draftInstructions,
        (change.checkIn ?? now.checkIn) ? 1 : 0, (change.askFirst ?? now.askFirst) ? 1 : 0, starts ?? null, kept ? JSON.stringify(kept) : null));
    return this.settings(userId, pool, project);
  }

  paused(userId: string, pool: Pool, project: string): boolean {
    return this.settings(userId, pool, project).paused;
  }

  /** Which of a suggest call's threads were started, by index, with the thread made. */
  started(userId: string, pool: Pool, project: string): Map<string, string> {
    return new Map(this.db(userId, (db) => db.prepare("SELECT call, idx, child FROM started_suggestions WHERE pool = ? AND thread = ?").all(pool, project) as { call: string; idx: number; child: string }[])
      .map((r) => [`${r.call}#${r.idx}`, r.child]));
  }

  markStarted(userId: string, pool: Pool, project: string, call: string, idx: number, child: string): void {
    this.db(userId, (db) => db.prepare("INSERT OR IGNORE INTO started_suggestions (pool, thread, call, idx, child) VALUES (?, ?, ?, ?, ?)").run(pool, project, call, idx, child));
  }

  /** Forgotten threads: their pins, settings and started suggestions go. */
  forget(userId: string, pool: Pool, threads: string[]): void {
    const t = JSON.stringify(threads);
    this.db(userId, (db) => {
      for (const table of ["pinned_threads", "project_settings", "started_suggestions"]) {
        db.prepare(`DELETE FROM ${table} WHERE pool = ? AND thread IN (SELECT value FROM json_each(?))`).run(pool, t);
      }
    });
  }

  private db<T>(userId: string, fn: (db: UserDb) => T): T {
    return fn(this.users.userDb(userId));
  }
}
