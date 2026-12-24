import type { Db } from "../db.ts";
import type { Kind } from "./refs.ts";
import { dots } from "./vector-scan.ts";

// Recall by meaning, held in memory (docs/memory.md, "Recall"). A pool's
// vectors are read from its database once, before its first search by meaning
// (warmVectors, in slices that give the event loop back between them), and
// kept here at one byte per number, shared by every connection to that file. Later searches compare in memory and read only the few candidates
// they keep, so their scores are exactly what the database holds.
//
// The cache sees every change because each writable pool connection carries
// temporary triggers (watchVectors) that name the vector rows it changes;
// the next search re-reads just those rows. All the caches together stay
// under VECTOR_CACHE_BYTES: the least recently used pool is let go first,
// and a pool too big for the budget on its own is searched from disk.
// A cache unused for VECTOR_CACHE_IDLE_MS is let go too.

/** All pools' vectors in memory together stay under this (the operator's limit is 4 GB; this leaves room). */
export const VECTOR_CACHE_BYTES = 2 * 1024 ** 3;
/** A pool's vectors unused this long leave memory. */
export const VECTOR_CACHE_IDLE_MS = 15 * 60_000;
/** The limits in force; tests lower them. */
export const vectorCacheLimits = { bytes: VECTOR_CACHE_BYTES, idleMs: VECTOR_CACHE_IDLE_MS };
/** What one entry's id and slot cost besides its numbers, roughly. */
const ENTRY_OVERHEAD = 96;
/** Candidates the scan gathers past `limit` before it narrows them. */
const RESCORE_SLACK = 16;
/**
 * How far a rounded score may be from the exact one, in the vector's own steps. Each number is off by at most half a
 * step, evenly spread, so against a query of length one the score is off by 0.29 steps on average (one standard
 * deviation); this is seven of those.
 */
const ROUNDING_STEPS = 2;
/** The most candidates scored exactly: only a pool with this many nearly equal vectors reaches it. */
const RESCORE_MAX = 1000;
/** After a pool proved too big for the budget, how long before it is tried again. */
const TOO_BIG_RETRY_MS = 60 * 60_000;
/** Vectors read from the database at a time, and how long warmVectors reads before it gives the event loop back. */
const LOAD_ROWS = 64;
const SLICE_MS = 5;

interface Cache {
  model: string;
  dim: number;
  /** Slot → item, undefined for a free slot. */
  ids: (string | undefined)[];
  kinds: Kind[];
  /** Unit vectors rounded to whole numbers from -127 to 127, `dim` per slot. */
  codes: Int8Array;
  /** What one step of a slot's codes is worth. */
  scales: Float32Array;
  slot: Map<string, number>;
  free: number[];
  /** Rough bytes held: the arrays' capacity plus each entry's overhead. */
  idBytes: number;
  lastUsed: number;
}

const caches = new Map<string, Cache>();
/** The cache warmVectors is filling, by file: searched only once it is whole. Taken out of here, its loading stops. */
const loading = new Map<string, Cache>();
/** warmVectors' loads run one after another, so two big pools never compete for the budget half-read. */
let queue: Promise<unknown> = Promise.resolve();
/** The loads in that queue that haven't started. Taken out of here (a lock, a wipe), one never does. */
const waiting = new Set<{ path: string }>();
/** Per file: ids changed since its cache last caught up, or "all" after too many to track. */
const changed = new Map<string, Set<string> | "all">();
const tooBig = new Map<string, { model: string; until: number }>();
const watched = new WeakSet<Db>();
let sweeper: ReturnType<typeof setInterval> | undefined;

const bytesOf = (c: Cache) => c.codes.byteLength + c.scales.byteLength + c.idBytes;
const totalBytes = (except?: Cache) => [...caches.values(), ...loading.values()].reduce((n, c) => (c === except ? n : n + bytesOf(c)), 0);

/**
 * Has this writable connection report every change to its pool's vectors, so
 * the cache can follow. Every writable pool connection must carry it
 * (Memory opens them so); a read-only one needn't.
 */
export function watchVectors(db: Db): void {
  if (watched.has(db) || db.readonly || db.memory) return;
  const path = db.name;
  db.function("lyrica_vector_changed", { deterministic: false }, (id: unknown) => {
    if (typeof id !== "string" || !(caches.has(path) || loading.has(path))) return null;
    const seen = changed.get(path);
    if (seen === "all") return null;
    const set = seen ?? new Set<string>();
    set.add(id);
    // A wholesale change (a model swap, a big wipe) is cheaper to reread whole.
    changed.set(path, set.size > Math.max(1000, (caches.get(path)?.slot.size ?? 0) / 4) ? "all" : set);
    return null;
  });
  db.exec(`CREATE TEMP TRIGGER IF NOT EXISTS lyrica_vectors_ins AFTER INSERT ON main.vectors BEGIN SELECT lyrica_vector_changed(NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS lyrica_vectors_upd AFTER UPDATE ON main.vectors BEGIN SELECT lyrica_vector_changed(OLD.id); SELECT lyrica_vector_changed(NEW.id); END;
    CREATE TEMP TRIGGER IF NOT EXISTS lyrica_vectors_del AFTER DELETE ON main.vectors BEGIN SELECT lyrica_vector_changed(OLD.id); END;`);
  watched.add(db);
}

/** Lets go of the vectors held for files under this path (a wiped pool, a deleted user). */
export function forgetVectors(pathPrefix: string): void {
  for (const key of [...caches.keys()]) if (key.startsWith(pathPrefix)) drop(key);
  for (const key of [...loading.keys()]) if (key.startsWith(pathPrefix)) drop(key);
  for (const w of waiting) if (w.path.startsWith(pathPrefix)) waiting.delete(w);
  for (const key of [...tooBig.keys()]) if (key.startsWith(pathPrefix)) tooBig.delete(key);
}

/** How many bytes the caches hold now, for tests and the budget. */
export function vectorCacheBytes(): number { return totalBytes(); }

function drop(path: string): void {
  caches.delete(path);
  loading.delete(path);
  changed.delete(path);
  if (!caches.size && sweeper) { clearInterval(sweeper); sweeper = undefined; }
}

function sweep(): void {
  const cut = Date.now() - vectorCacheLimits.idleMs;
  for (const [path, c] of caches) if (c.lastUsed < cut) drop(path);
}

/** Frees the least recently used other caches until `need` more bytes fit; false when they can't. */
function makeRoom(need: number, keep: Cache): boolean {
  while (totalBytes() + need > vectorCacheLimits.bytes) {
    let oldest: [string, Cache] | undefined;
    for (const e of caches) if (e[1] !== keep && (!oldest || e[1].lastUsed < oldest[1].lastUsed)) oldest = e;
    // A search that needs the room now goes before another pool's load ahead of its search.
    if (!oldest) for (const e of loading) if (e[1] !== keep) oldest = e;
    if (!oldest) return false;
    drop(oldest[0]);
  }
  return true;
}

/**
 * Grows a cache's arrays to hold `want` slots, within the budget; false when it can't. The old arrays
 * count until the copy is done, so even mid-copy the caches stay under the budget.
 */
function grow(c: Cache, want: number): boolean {
  const have = c.scales.length;
  if (want <= have) return true;
  const next = Math.max(want, Math.ceil(have * 1.25), 64);
  if (!makeRoom(next * (c.dim + 4) + (next - have) * ENTRY_OVERHEAD, c)) return false;
  const codes = new Int8Array(next * c.dim); codes.set(c.codes);
  const scales = new Float32Array(next); scales.set(c.scales);
  c.codes = codes; c.scales = scales;
  return true;
}

const floats = (b: Buffer) => new Float32Array(b.buffer, b.byteOffset, b.byteLength / 4);

/** Puts one vector in its slot (a new one if the id has none); false when the budget can't take it. */
function put(c: Cache, id: string, kind: Kind, v: Float32Array): boolean {
  let at = c.slot.get(id);
  if (at === undefined) {
    at = c.free.pop() ?? c.ids.length;
    if (at === c.ids.length) {
      if (!grow(c, at + 1)) return false;
      c.ids.push(undefined); c.kinds.push(kind);
    }
    c.slot.set(id, at);
    c.idBytes += ENTRY_OVERHEAD + 2 * id.length;
  }
  c.ids[at] = id; c.kinds[at] = kind;
  let norm = 0, max = 0;
  for (let i = 0; i < v.length; i++) { const x = v[i]!; norm += x * x; const a = Math.abs(x); if (a > max) max = a; }
  const base = at * c.dim;
  if (!norm || !max) { c.scales[at] = 0; c.codes.fill(0, base, base + c.dim); return true; }
  // Each number of the unit vector in steps of `step`: v[i] / |v| / step = v[i] * 127 / max.
  c.scales[at] = max / Math.sqrt(norm) / 127;
  const per = 127 / max;
  const codes = c.codes;
  for (let i = 0; i < c.dim; i++) { const y = v[i]! * per; codes[base + i] = y < 0 ? (y - 0.5) | 0 : (y + 0.5) | 0; }
  return true;
}

function remove(c: Cache, id: string): void {
  const at = c.slot.get(id);
  if (at === undefined) return;
  c.slot.delete(id);
  c.ids[at] = undefined; c.scales[at] = 0;
  c.free.push(at);
  c.idBytes -= ENTRY_OVERHEAD + 2 * id.length;
}

/** Gives up holding this pool's vectors for a while: it is searched from disk. */
function tooLarge(path: string, model: string): undefined {
  drop(path);
  tooBig.set(path, { model, until: Date.now() + TOO_BIG_RETRY_MS });
  return undefined;
}

const emptyCache = (model: string): Cache => ({ model, dim: 0, ids: [], kinds: [], codes: new Int8Array(0), scales: new Float32Array(0), slot: new Map(), free: [], idBytes: 0, lastUsed: Date.now() });

/** Reads the cache's vectors from the database, LOAD_ROWS at each step; returns false when they don't fit the budget. */
function* fill(db: Db, c: Cache): Generator<void, boolean> {
  // Sized once up front, so loading doesn't copy as it grows.
  const first = db.prepare("SELECT length(vec) AS n FROM vectors WHERE model = ? AND vec IS NOT NULL LIMIT 1").get(c.model) as { n: number } | undefined;
  if (first) {
    c.dim = first.n / 4;
    // The rows that hold a vector, by vectors_held: skipped items (tool results, messages with no words) take no slot.
    const count = (db.prepare("SELECT count(*) AS n FROM vectors WHERE model = ? AND vec IS NOT NULL").get(c.model) as { n: number }).n;
    if (!grow(c, count)) return false;
  }
  // By row number, which vectors_held keeps in order for each model. No statement stays open between two steps.
  const read = db.prepare("SELECT rowid AS row, id, kind, vec FROM vectors WHERE model = ? AND vec IS NOT NULL AND rowid > ? ORDER BY rowid LIMIT ?");
  for (let last = Number.MIN_SAFE_INTEGER; ; ) {
    const rows = read.all(c.model, last, LOAD_ROWS) as { row: number; id: string; kind: Kind; vec: Buffer }[];
    for (const r of rows) {
      const v = floats(r.vec);
      if (!c.dim) c.dim = v.length;
      // One model, one size; a stray row of another size is never a hit, as on disk.
      if (v.length === c.dim && !put(c, r.id, r.kind, v)) return false;
    }
    if (rows.length < LOAD_ROWS) return true;
    last = rows.at(-1)!.row;
    yield;
  }
}

function hold(path: string, c: Cache): Cache {
  loading.delete(path);
  caches.set(path, c);
  c.lastUsed = Date.now();
  sweeper ??= setInterval(sweep, 60_000).unref();
  return c;
}

/** Reads `model`'s vectors whole at once, for a search nothing warmed; undefined when they don't fit the budget. */
function load(db: Db, path: string, model: string): Cache | undefined {
  drop(path);
  const c = emptyCache(model);
  loading.set(path, c);
  const steps = fill(db, c);
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value ? hold(path, c) : tooLarge(path, model);
}

/**
 * Brings this pool's vectors into memory before a search by meaning, a few milliseconds at a time: read at once, 50,000
 * of them held lyricad's event loop for 1.8 s. What changes meanwhile is caught up by the search, as for a cache
 * already held. A search that doesn't wait for it reads them whole itself, and this stops.
 */
export function warmVectors(db: Db, model: string): Promise<void> {
  if (warm(db, model)) return Promise.resolve();
  const mine = { path: db.name };
  waiting.add(mine);
  const run = queue.then(() => (waiting.delete(mine) ? loadInSlices(db, model) : undefined));
  queue = run.catch(() => {});
  return run;
}

/** Nothing to load: held already, too big to hold, or closed meanwhile (the user locked). */
function warm(db: Db, model: string): boolean {
  if (!db.open || db.memory) return true;
  const path = db.name, big = tooBig.get(path);
  return (caches.get(path)?.model === model && changed.get(path) !== "all") || (big?.model === model && big.until > Date.now());
}

async function loadInSlices(db: Db, model: string): Promise<void> {
  if (warm(db, model)) return;
  const path = db.name;
  drop(path);
  const c = emptyCache(model);
  loading.set(path, c);
  try {
    const steps = fill(db, c);
    for (let until = performance.now() + SLICE_MS; ; ) {
      const step = steps.next();
      if (step.done) { if (step.value) hold(path, c); else tooLarge(path, model); return; }
      if (performance.now() < until) continue;
      await new Promise((go) => setImmediate(go));
      // Let go of meanwhile (a lock, a wipe, a search that read them itself), or its connection closed.
      if (loading.get(path) !== c || !db.open) return;
      until = performance.now() + SLICE_MS;
    }
  } finally {
    if (loading.get(path) === c) drop(path);
  }
}

/** Brings a cache up to date with the rows its watchers saw change. */
function catchUp(db: Db, path: string, c: Cache): Cache | undefined {
  const seen = changed.get(path);
  if (!seen) return c;
  changed.delete(path);
  if (seen === "all") return load(db, path, c.model);
  const read = db.prepare("SELECT kind, model, vec FROM vectors WHERE id = ?");
  for (const id of seen) {
    const r = read.get(id) as { kind: Kind; model: string; vec: Buffer | null } | undefined;
    const v = r?.vec ? floats(r.vec) : undefined;
    if (r && v && r.model === c.model && (!c.dim || v.length === c.dim)) {
      if (!c.dim) c.dim = v.length;
      if (!put(c, id, r.kind, v)) return tooLarge(path, c.model);
    } else remove(c, id);
  }
  return c;
}

/**
 * The `limit` items nearest `q` (already of length one) by cosine at or
 * above `floor`, from memory, only of `kinds` and only those `accept` takes
 * when given (before the cut, so nearer items that don't fit never take the
 * places, and one scan is enough); `accept` is asked only of an item close
 * enough to be kept. Undefined when this
 * pool's vectors can't be held, for the caller to read them from disk instead.
 */
export function nearestInMemory(db: Db, model: string, q: Float32Array, limit: number, floor: number, kinds?: readonly Kind[], accept?: (id: string, kind: Kind) => boolean): { id: string; kind: Kind; score: number }[] | undefined {
  if (db.memory) return undefined;
  const path = db.name;
  const big = tooBig.get(path);
  if (big && big.model === model && big.until > Date.now()) return undefined;
  let c = caches.get(path);
  if (c && c.model !== model) c = undefined;
  c = c ? catchUp(db, path, c) : load(db, path, model);
  if (!c) return undefined;
  c.lastUsed = Date.now();
  if (!c.dim || q.length !== c.dim) return [];
  // Rounded scores first, then everything that could still be among the best exactly from the database. A model with a
  // few very large numbers rounds the rest coarsely, so how near counts as "could be" follows each vector's own step.
  type Pick = { at: number; score: number; off: number };
  let picked: Pick[] = [];
  let sure = -Infinity, prune = (limit + RESCORE_SLACK) * 4;
  const narrow = () => {
    if (picked.length > limit) {
      // The least score `limit` items are sure to reach.
      sure = picked.map((p) => p.score - p.off).sort((x, y) => y - x)[limit - 1]!;
      picked = picked.filter((p) => p.score + p.off >= sure);
    }
    if (picked.length > RESCORE_MAX) picked = picked.sort((x, y) => y.score - x.score).slice(0, Math.max(RESCORE_MAX, limit + RESCORE_SLACK));
    prune = Math.max((limit + RESCORE_SLACK) * 4, picked.length * 2);
  };
  const products = dots(c.codes, c.dim, c.ids.length, q);
  for (let at = 0; at < c.ids.length; at++) {
    const step = c.scales[at]!;
    if (!step || (kinds && !kinds.includes(c.kinds[at]!))) continue;
    const score = products[at]! * step, off = step * ROUNDING_STEPS;
    if (score + off < floor || score + off < sure) continue;
    if (accept && !accept(c.ids[at]!, c.kinds[at]!)) continue;
    picked.push({ at, score, off });
    if (picked.length > prune) narrow();
  }
  narrow();
  const ids = picked.map((p) => c.ids[p.at]!);
  if (!ids.length) return [];
  // `+model` keeps SQLite on the few IDs: through vectors_held it read every row of the model to find them. By row, as
  // a scan of the table reads them, so items with the same score keep its order.
  const rows = db.prepare("SELECT id, kind, vec FROM vectors WHERE +model = ? AND vec IS NOT NULL AND id IN (SELECT value FROM json_each(?)) ORDER BY rowid")
    .all(model, JSON.stringify(ids)) as { id: string; kind: Kind; vec: Buffer }[];
  return exactScores(rows, q, floor).slice(0, limit);
}

/** Cosine of each stored vector with `q` (of length one), at or above `floor`, best first: the database's own numbers. */
export function exactScores(rows: { id: string; kind: Kind; vec: Buffer }[], q: Float32Array, floor: number): { id: string; kind: Kind; score: number }[] {
  const found: { id: string; kind: Kind; score: number }[] = [];
  for (const r of rows) {
    const v = floats(r.vec);
    if (v.length !== q.length) continue;
    let dot = 0, norm = 0;
    for (let i = 0; i < v.length; i++) { dot += v[i]! * q[i]!; norm += v[i]! * v[i]!; }
    const score = norm > 0 ? dot / Math.sqrt(norm) : 0;
    if (score >= floor) found.push({ id: r.id, kind: r.kind, score });
  }
  return found.sort((a, b) => b.score - a.score);
}
