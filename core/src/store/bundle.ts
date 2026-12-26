import { randomUUID } from "node:crypto";
import type { Pool } from "../types/index.ts";
import { cleanSteps, type ThreadStep } from "../threads.ts";
import type { BundledArtifact } from "./artifacts.ts";
import type { OwnerView } from "./memory.ts";
import { conversationEntries, projectSlug, type Author, type BundledEntry, type BundledThread, type PoolStore, type Thread } from "./pool.ts";
import { exportMemories, importMemories, type Exported, type ImportResult } from "./transfer.ts";

// A thread or a project as a Lyrica file carries it (docs/daemon.md, "Export
// and import of threads and projects"): the store's half. It reads the
// threads, their entries and the memories that came from them, and writes
// them back in one transaction. The daemon adds what lives outside the pool
// (settings, files, artifacts) and the file itself. Nothing here touches the
// disk, and what is read from a file is untrusted.

/** The file format's version: a reader refuses any other (2: memories are pages of lines). */
export const BUNDLE_FORMAT = 2;
/** The most threads one file holds. */
export const BUNDLE_THREADS = 2000;

/** One thread in a file: its row, its checklist, and for a project its instructions. */
export interface ThreadRecord {
  thread: BundledThread;
  steps?: ThreadStep[];
  /** A project's instructions, the owner's mentions as `{user}`. */
  instructions?: string;
}

export interface BundleContents {
  /** The root first, each thread after its parent. */
  threads: ThreadRecord[];
  entries: Map<string, BundledEntry[]>;
  /** The memories that came from the threads, as the Memory page exports them; absent when none travel. */
  memories?: { markdown: string; count: number };
  /** The threads' artifacts, each with every version. */
  artifacts?: BundledArtifact[];
}

/** Where message `n` of a thread went once its entries were numbered again without memories: itself, else the last one before it that stayed; undefined when none did. A thread that wasn't renumbered keeps `n`. */
export type Renumbered = (threadId: string, n: number) => number | undefined;

/** Threads' entries as the conversation alone, numbered from 1, and where each number went. */
function conversationAlone(): { of: (threadId: string, whole: readonly BundledEntry[]) => BundledEntry[]; renumbered: Renumbered } {
  const threads = new Map<string, { was: number; now: number }[]>();
  return {
    of: (threadId, whole) => {
      const entries = conversationEntries(whole).map((e, i) => ({ ...e, n: i + 1 }));
      const now = new Map(entries.map((e) => [e.piId, e.n]));
      threads.set(threadId, whole.flatMap((e) => { const n = now.get(e.piId); return n === undefined ? [] : [{ was: e.n, now: n }]; }));
      return entries;
    },
    renumbered: (threadId, n) => { const moved = threads.get(threadId); return moved ? moved.findLast((m) => m.was <= n)?.now : n; },
  };
}

/**
 * The threads a file of `rootId` holds, the root first and each after its
 * parent: the root, its subagents' threads and, for a project or with
 * `children`, its other daughters (child threads, branches, copies) with
 * theirs. A subagent's thread isn't exported on its own.
 */
export function bundleThreads(store: PoolStore, rootId: string, opts: { children: boolean }): Thread[] {
  const root = store.getThread(rootId);
  if (!root) throw new Error(`no such thread: ${rootId}`);
  if (root.subagent) throw new Error("a subagent's thread isn't exported on its own");
  const out: Thread[] = [];
  const walk = (t: Thread) => {
    out.push(t);
    if (out.length > BUNDLE_THREADS) throw new Error(`more than ${BUNDLE_THREADS} threads; export its threads one at a time`);
    for (const sub of store.listThreads({ includeHidden: true, parent: t.id })) walk(sub);
    if (opts.children || root.project) for (const c of store.listThreads({ includeHidden: true, parent: t.id, children: true })) walk(c);
  };
  walk(root);
  return out;
}

/**
 * What a file of `rootId` holds from the pool. With `memories`, the entries
 * as they are stored, the lines citing the threads and a project's pages;
 * without, the conversation alone, as a share sends it.
 */
export function exportBundle(o: OwnerView, pool: Pool, rootId: string, opts: { children: boolean; memories: boolean; artifacts?: boolean }): BundleContents & { renumbered: Renumbered } {
  const store = o[pool];
  const threads = bundleThreads(store, rootId, opts);
  const entries = new Map<string, BundledEntry[]>();
  const alone = conversationAlone(), { renumbered } = alone;
  for (const t of threads) {
    const whole = store.wholeEntries(t.id);
    entries.set(t.id, opts.memories ? whole : alone.of(t.id, whole));
  }
  const records = threads.map((t): ThreadRecord => {
    const steps = store.steps(t.id);
    const instructions = opts.memories && t.project ? store.get(`p:${projectSlug(t.id)}`, { raw: true })?.instructions : undefined;
    return {
      // Without memories the entries are renumbered, so the rewind mark means nothing.
      thread: { ...store.bundledThread(t.id), ...(opts.memories ? {} : { cut: 0 }) },
      ...(steps.length ? { steps } : {}),
      ...(instructions ? { instructions: store.portable(instructions) } : {}),
    };
  });
  const ids = threads.map((t) => t.id);
  const artifacts = opts.artifacts ? ids.flatMap((id) => store.artifacts.bundled(id)) : [];
  const made = artifacts.length ? { artifacts } : {};
  if (!opts.memories) return { threads: records, entries, renumbered, ...made };
  const exported = bundledMemories(o, pool, threads);
  return { threads: records, entries, renumbered, ...(exported.count ? { memories: { markdown: exported.markdown, count: exported.count } } : {}), ...made };
}

/** The memories a file of `threads` (the root first, as `bundleThreads` lists them) carries: the lines citing them and, whole, a project's pages. */
export function bundledMemories(o: OwnerView, pool: Pool, threads: Thread[]): Exported {
  const store = o[pool];
  const root = threads[0]!;
  const pages = root.project ? store.pageIndex([root.id]).map((p) => p.id) : [];
  return exportMemories(o, [...pages, ...store.linesFrom(threads.map((t) => t.id))].map((id) => ({ pool, id })));
}

const THREAD_ID = /^[a-z]+\/[0-9a-f]{8}$/, UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

/**
 * Rewrites every ID of a thread or an artifact that changed, wherever it is written: in links, entry IDs and a project
 * page's name. In one pass over the text, however many changed: a large project's records run to tens of megabytes.
 */
export function renamer(ids: ReadonlyMap<string, string>): (text: string) => string {
  const swaps = new Map<string, string>();
  const interfaces = new Set<string>();
  // An ID of neither shape is one a file made up: replaced on its own.
  const odd: [string, string][] = [];
  let uuids = false;
  for (const [was, now] of ids) {
    if (was === now) continue;
    if (THREAD_ID.test(was)) { interfaces.add(was.slice(0, -9)); swaps.set(projectSlug(was), projectSlug(now)); }
    else if (UUID.test(was)) uuids = true;
    else { odd.push([was, now], [projectSlug(was), projectSlug(now)]); continue; }
    swaps.set(was, now);
  }
  // Only these interfaces' names, so an escape before one (`\nweb/…` in JSON) isn't taken for a part of it.
  const names = [...interfaces].join("|");
  const shapes = [...(names ? [`(?:${names})/[0-9a-f]{8}`, `project-(?:${names})-[0-9a-f]{8}`] : []), ...(uuids ? [UUID.source.slice(1, -1)] : [])];
  const any = shapes.length ? new RegExp(shapes.join("|"), "g") : undefined;
  return (text) => odd.reduce((s, [was, now]) => (s.includes(was) ? s.split(was).join(now) : s), any ? text.replace(any, (id) => swaps.get(id) ?? id) : text);
}

export interface BundleImport {
  /** Of the file's own thread IDs. */
  renumbered: Renumbered;
  root: Thread;
  threads: Thread[];
  memories?: ImportResult;
}

/**
 * Writes a file's threads into `pool` under the IDs in `ids` (its own where
 * free), all in one transaction. The root goes under `attachTo` (its
 * project, when that is here) or to the top level. With `memories` off, or
 * a file that carried none, the entries are stored as the conversation
 * alone. Imported memories keep who made them.
 */
export function importBundle(o: OwnerView, pool: Pool, file: BundleContents, opts: { ids: ReadonlyMap<string, string>; memories: boolean; author: Author; attachTo?: string }): BundleImport {
  const store = o[pool];
  // An artifact keeps its ID where free, so the cards that name it still open it; a second copy gets its own.
  const artifactIds = new Map((file.artifacts ?? []).map((a) => [a.id, store.artifacts.isFree(a.id) ? a.id : randomUUID()]));
  const rename = renamer(new Map([...opts.ids, ...artifactIds]));
  const idOf = (was: string) => { const id = opts.ids.get(was); if (!id) throw new Error("a thread in the file has a parent that isn't in it"); return id; };
  const root = file.threads[0];
  if (!root) throw new Error("the file holds no thread");
  if (file.threads.length > BUNDLE_THREADS) throw new Error(`a file holds at most ${BUNDLE_THREADS} threads`);
  const alone = conversationAlone();
  return store.atomic(() => {
    const made: Thread[] = [];
    for (const rec of file.threads) {
      const t = rec.thread;
      const top = rec === root;
      const attach = top ? opts.attachTo : undefined;
      const thread: BundledThread = top
        ? { ...t, id: idOf(t.id), parent: attach, subagent: false, child: !!attach, project: t.project && !attach }
        : { ...t, id: idOf(t.id), parent: idOf(t.parent ?? "") };
      if (thread.parent === undefined) delete thread.parent;
      const stored = file.entries.get(t.id) ?? [];
      const kept: BundledEntry[] = opts.memories ? stored : alone.of(t.id, stored);
      const entries = kept.map((e): BundledEntry => ({ ...e, data: JSON.parse(rename(JSON.stringify(e.data ?? null))) as unknown, text: rename(e.text), ...(e.orig ? { orig: rename(e.orig) } : {}) }));
      made.push(store.importThread({ ...thread, ...(opts.memories ? {} : { cut: 0 }) }, entries));
      if (rec.steps?.length) store.setSteps(thread.id, cleanSteps(rec.steps));
    }
    for (const a of file.artifacts ?? []) store.artifacts.importArtifact({ ...a, id: artifactIds.get(a.id)!, thread: idOf(a.thread) });
    const arriving = new Set(made.map((t) => t.id));
    const memories = opts.memories && file.memories
      ? importMemories(o, [{ text: file.memories.markdown }], { pool, author: opts.author, keepOrigin: true, arriving: (id) => arriving.has(id), rename })
      : undefined;
    // After the page, so the instructions land on the page the file brought rather than an empty one.
    if (opts.memories && root.instructions && made[0]!.project) store.setProjectInstructions(made[0]!.id, root.instructions, opts.author);
    return { renumbered: alone.renumbered, root: made[0]!, threads: made, ...(memories ? { memories } : {}) };
  });
}
