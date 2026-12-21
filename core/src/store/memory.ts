import { existsSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { openEncrypted, type Db } from "../db.ts";
import type { Keyring } from "../keyring.ts";
import type { UserId } from "../mentions.ts";
import type { Profile } from "../profile.ts";
import type { Pool } from "../types/index.ts";
import type { Users } from "../users.ts";
import { fuse, PoolReader, PoolStore, type Areas, type Hit, type Item, type SearchOptions, type StoredEntry } from "./pool.ts";
import { kindOf, splitId } from "./refs.ts";
import { checkReadable, migrate, SCHEMA, schemaOf } from "../migrations.ts";
import { SkillLibrary, type Skill } from "../skills.ts";
import { watchVectors } from "./vector-cache.ts";

/**
 * Store handles for one conversation (or one sleep run). A general view holds
 * only general.db. A private view writes private.db and reads general.db
 * through a read-only connection. Nothing hands a general view a private handle.
 */
export interface PoolView {
  readonly pool: Pool;
  readonly own: PoolStore;
  readonly reads: readonly PoolReader[];
  close(): void;
}

/** Both of a user's pools, read and write, for the memory browser and `lyrica mem`. Never given to a session. */
export interface OwnerView {
  readonly userId: UserId;
  readonly general: PoolStore;
  readonly private: PoolStore;
  close(): void;
}

const threadViews = new WeakSet<object>();

/** True only for views made by `openThreadView`. The extension refuses anything else. */
export function isThreadView(view: unknown): view is PoolView {
  return typeof view === "object" && view !== null && threadViews.has(view);
}

/** Opens the pool databases, keyed with the user's pool subkeys. */
export class Memory {
  constructor(private readonly keyring: Keyring, private readonly users: Users) {}

  /** The only way to get store handles for conversation work. */
  openThreadView(userId: UserId, pool: Pool): PoolView {
    const own = new PoolStore(this.context(userId, pool, "thread"));
    const reads: PoolReader[] = [];
    try {
      if (pool === "private") reads.push(new PoolReader(this.context(userId, "general", "thread", true)));
    } catch (err) {
      own.close();
      throw err;
    }
    const view: PoolView = {
      pool, own, reads: Object.freeze(reads),
      close: () => { own.close(); for (const r of reads) r.close(); },
    };
    threadViews.add(view);
    return Object.freeze(view);
  }

  openOwnerView(userId: UserId): OwnerView {
    const general = new PoolStore(this.context(userId, "general", "owner"));
    const priv = new PoolStore(this.context(userId, "private", "owner"));
    return Object.freeze({ userId, general, private: priv, close: () => { general.close(); priv.close(); } });
  }

  /**
   * After a wipe that kept skills (`wipePools` with `keepSkills`): copies each set-aside pool's active universal
   * skills into the fresh pool, then deletes the set-aside files. Project skills go (their project is wiped with
   * everything else), as do waiting and declined drafts and links to the agent's threads.
   */
  carrySkills(userId: UserId): void {
    const dir = this.users.userDir(userId);
    for (const pool of ["general", "private"] as const) {
      const path = join(dir, `${pool}.keep.db`);
      if (!existsSync(path)) continue;
      const kept = openEncrypted(path, { raw: this.keyring.subkey(userId, `pool:${pool}`) });
      let skills: Skill[] = [];
      try {
        migrate(kept, "pool");
        if (kept.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'skills'").get()) skills = new SkillLibrary(kept, pool).active();
      } finally { kept.close(); }
      const view = this.openThreadView(userId, pool);
      try { view.own.skills.restore(skills); } finally { view.close(); }
      for (const name of readdirSync(dir)) if (name.startsWith(`${pool}.keep.db`)) rmSync(join(dir, name), { force: true });
    }
  }

  private context(userId: UserId, pool: Pool, mode: "thread" | "owner", readonly = false) {
    return { db: this.open(userId, pool, readonly), pool, owner: userId, profiles: () => this.profiles(), mode, tombstoneKey: this.keyring.subkey(userId, `tombstone:${pool}`), questionChange: <T>(db: Db, thread: string, fn: () => T): T => {
      // Attach only for this short synchronous change. The pool connection never
      // exposes user.db to callers; both waiting flags commit in one transaction.
      db.prepare(`ATTACH DATABASE ? AS question_user KEY "x'${this.keyring.userKey(userId).toString("hex")}'"`).run(join(this.users.userDir(userId), "user.db"));
      try { return db.transaction(() => {
        // Only a question opening or closing moves the flag: needsYou from a plain message stays.
        const open = () => (db.prepare("SELECT EXISTS (SELECT 1 FROM main.questions WHERE thread = ? AND closed IS NULL) AS o").get(thread) as { o: number }).o;
        const before = open();
        const result = fn();
        const after = open();
        if (after !== before) db.prepare("UPDATE question_user.child_threads SET needs_you = ? WHERE pool = ? AND thread = ?").run(after, pool, thread);
        return result;
      })(); } finally { db.exec("DETACH DATABASE question_user"); }
    } };
  }

  private open(userId: UserId, pool: Pool, readonly: boolean): Db {
    const path = join(this.users.userDir(userId), `${pool}.db`);
    const key = { raw: this.keyring.subkey(userId, `pool:${pool}`) };
    if (readonly && !existsSync(path)) {
      const made = openEncrypted(path, key);
      try { migrate(made, "pool"); } finally { made.close(); }
    }
    if (readonly) {
      let db: Db | undefined;
      try {
        db = openEncrypted(path, key, { readonly: true });
        checkReadable(db, "pool");
        // A read-only handle never migrates, but a pool opened at an older schema must be brought up before a
        // private thread reads its skills or pages (the writable path migrates; this cross-pool reader must too).
        if (schemaOf(db).version < SCHEMA.pool) {
          db.close();
          db = undefined;
          const write = openEncrypted(path, key);
          try { migrate(write, "pool"); } finally { write.close(); }
          db = openEncrypted(path, key, { readonly: true });
          checkReadable(db, "pool");
        }
        return db;
      } catch (err) {
        try { db?.close(); } catch { /* already closed */ }
        throw err;
      }
    }
    const db = openEncrypted(path, key);
    try {
      db.pragma("secure_delete = ON");
      migrate(db, "pool");
      watchVectors(db);
    } catch (err) {
      db.close();
      throw err;
    }
    return db;
  }

  private profiles(): Map<UserId, Profile> {
    return new Map(this.users.all().map((u) => [u.id, u.profile]));
  }
}

// Reading across a view's pools. IDs from the other pool carry it: `general/l:…`.

/**
 * Where one conversation reads (docs/memory.md, "Projects"): each store it may read, with the areas of it (a project,
 * or memory outside projects). A thread outside projects reads memory outside projects, in its own pool and, when
 * private, in general. A project's thread reads its project, and only with the project's Outside memory on what a
 * thread outside projects of its pool reads. Every memory read a conversation makes goes through one of these.
 */
export interface Scope {
  /** The project chat whose memory this is; none outside projects. */
  readonly project?: string;
  readonly stores: readonly { readonly prefix: string; readonly store: PoolReader; readonly areas: Areas }[];
}

/** The scope of one thread, from where it is now: a thread moved into a project reads the project's memory from then on. */
export function scopeOf(view: PoolView, threadId: string): Scope {
  if (!isThreadView(view)) throw new Error("a scope needs a view from openThreadView");
  return scope(view, view.own.projectFor(threadId), true);
}

/**
 * Sleep's scope for one Tidy: a project alone (never memory outside it, whatever its Outside memory says, so nothing
 * from outside is written into it), or with no project what a thread outside projects reads.
 */
export function tidyScope(view: PoolView, project?: string): Scope {
  if (!isThreadView(view)) throw new Error("a scope needs a view from openThreadView");
  return scope(view, project, false);
}

function scope(view: PoolView, project: string | undefined, outside: boolean): Scope {
  const others = view.reads.map((store) => ({ prefix: `${store.pool}/`, store, areas: [null] as Areas }));
  if (!project) return Object.freeze({ stores: Object.freeze([{ prefix: "", store: view.own, areas: [null] as Areas }, ...others]) });
  const out = outside && view.own.outsideMemory(project);
  return Object.freeze({ project, stores: Object.freeze([{ prefix: "", store: view.own, areas: (out ? [project, null] : [project]) as Areas }, ...(out ? others : [])]) });
}

/** A query's vector for each pool it searches, from the model that pool's vectors were made with (`Models.queryVectors`). */
export type QueryVectors = Partial<Record<Pool, { model: string; values: Float32Array }>>;

export type ViewSearchOptions = Omit<SearchOptions, "areas" | "vector"> & {
  /** By pool: a pool without one is searched by words alone. */
  vectors?: QueryVectors;
};

/**
 * Searches what the scope reads. The pools' lists are merged before they are fused (docs/memory.md, "Search"): the
 * hits by words of every pool in one list by BM25, and the hits by meaning in one list for each model by cosine, which
 * compares only within one model. So the first hit of a small pool doesn't tie with the first of a large one, as it
 * would if each pool were fused alone and the results merged by score.
 */
export function searchView(at: Scope, query: string, opts: ViewSearchOptions = {}): Hit[] {
  const limit = opts.limit ?? 8;
  const { vectors, ...rest } = opts;
  const words: Hit[] = [];
  const meaning = new Map<string, Hit[]>();
  let anyMeaning = false;
  for (const { prefix, store, areas } of at.stores) {
    const vector = vectors?.[store.pool];
    const named = (h: Hit): Hit => ({ ...h, id: prefix + h.id, ...(h.page ? { page: prefix + h.page } : {}) });
    const lists = store.ranked(query, { ...rest, areas, ...(vector ? { vector } : {}), ...(opts.hide ? { hide: (id: string) => opts.hide!(prefix + id) } : {}) });
    words.push(...lists.words.map(named));
    if (lists.meaning && vector) {
      anyMeaning = true;
      meaning.set(vector.model, [...meaning.get(vector.model) ?? [], ...lists.meaning.map(named)]);
    }
  }
  const best = (list: Hit[]) => list.sort((a, b) => b.score - a.score).slice(0, limit);
  if (!anyMeaning) return best(words);
  return fuse([best(words), ...[...meaning.values()].map(best)], limit);
}

/** The pools of the scope that a search with `vectors` reads by words alone. */
export function wordsOnlyPools(at: Scope, vectors: QueryVectors | undefined): Pool[] {
  return [...new Set(at.stores.map((s) => s.store.pool))].filter((pool) => !vectors?.[pool]);
}

/** Resolves an ID (`l:…`, or `general/l:…` from a private view) to the store that holds it, if the scope reads it there. */
export function resolve(at: Scope, id: string): { store: PoolReader; id: string; prefix: string } | undefined {
  const ref = splitId(id);
  if (!ref) return undefined;
  const own = at.stores.find((s) => !s.prefix);
  const pool = ref.pool ?? own?.store.pool;
  const found = at.stores.find((s) => s.store.pool === pool);
  // Dreams are for the user to read: no conversation opens the journal, or one of sleep's threads.
  if (!found || /^j:|^[et]:sleep\//.test(ref.id) || !found.store.inAreas(ref.id, found.areas)) return undefined;
  return { store: found.store, id: ref.id, prefix: found.prefix };
}

/**
 * A memory, or a window of a past thread around an entry, as the scope may read it: nothing outside it, as if it
 * weren't there. `page` reads the window just before or just after the entry instead. Never a journal entry or one
 * of sleep's own threads, where the dream was written: the dream is for the user to read (docs/sleep.md, "Dream").
 */
export function readView(at: Scope, id: string, fromThread?: string, page?: "back" | "on"): { item?: Item; entries?: StoredEntry[] } | undefined {
  const found = resolve(at, id);
  if (!found || kindOf(found.id) === "journal" || /^[et]:sleep\//.test(found.id)) return undefined;
  if (/^[et]:/.test(found.id)) {
    let entry = found.id.startsWith("t:") ? `e:${found.id.slice(2)}#1` : found.id;
    const n = /^(e:.+#)(\d+)$/.exec(entry);
    if (page && n) entry = `${n[1]}${Number(n[2]) + (page === "back" ? -5 : 5)}`;
    const entries = found.store.entryWindow(entry, 4, !found.prefix ? fromThread : undefined);
    return entries.length ? { entries } : undefined;
  }
  const item = found.store.get(found.id);
  return item && { item };
}
