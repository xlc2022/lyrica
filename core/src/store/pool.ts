import { removeSecrets } from "../secrets.ts";
import { pathRewriter, rewriteStrings, workspacePaths, type Respelling } from "../workspace/renames.ts";
import { SkillLibrary } from "../skills.ts";
import { CommandOutputs } from "./outputs.ts";
import { ArtifactLibrary } from "./artifacts.ts";
import { exactScores, nearestInMemory, warmVectors } from "./vector-cache.ts";
import { randomBytes } from "node:crypto";
import { checkRoutineMetadata, nextRun, parseSchedule, type RoutineMetadata, type RoutineMetadataEdit, type Schedule } from "../routines.ts";
import type { ForgeKind, ForgeWatchState } from "../forge/types.ts";
import type { Db } from "../db.ts";
import { render, toStored, type UserId } from "../mentions.ts";
import type { Profile } from "../profile.ts";
import type { Interface, Pool, Origin, SkipReason, SleepPhase } from "../types/index.ts";
import { askOfCall, isQuestionCall, type Ask, FROM_PARENT, ROUTINE, WAKEUP, WATCHING, type ThreadStep } from "../threads.ts";
import { citationsIn, everyWord, ftsQuery, indexText, kindOf, queryWords, searchWords, snippet, stripCitations, unspaced, type Kind } from "./refs.ts";
import { MEMORY_CAPS } from "./caps.ts";
export type { Origin, SkipReason, SleepPhase } from "../types/index.ts";

/** A user-role entry lyricad wrote: a message from another of the agent's threads (a parent's or sibling's), a watch, a wake-up or a routine. The agent's, not the person's. */
const isMarked = (text: string) => [FROM_PARENT, WATCHING, WAKEUP, ROUTINE].some((m) => m.test(text));

/** Who made a change. Thread views write as `lyrica` or `sleep`; the owner view as `user:<id>`. */
export type Author = "lyrica" | "sleep" | `user:${string}`;
/** The browse pane's orders (docs/memory.md, The memory browser): last changed, newest, oldest, most used (the 31 days of recall counts), title (pages). */
export const MEMORY_SORTS = ["changed", "added", "oldest", "used", "title"] as const;
export type MemorySort = (typeof MEMORY_SORTS)[number];

export interface Thread {
  id: string;
  interface: Interface;
  parent?: string;
  /** Delegated by its parent: the UI nests it there. */
  subagent: boolean;
  /** Started by Lyrica from its parent with `threads start`: one level deep, never a parent of another. */
  child: boolean;
  /** A project chat: its child threads are the project's threads. */
  project: boolean;
  title?: string;
  hidden: boolean;
  unlogged: boolean;
  createdAt: string;
}

/** One Pi session entry. `text` is what search and thread windows see (tool output already shortened). */
export interface NewEntry {
  piId: string;
  role: string;
  data: unknown;
  text: string;
}

/**
 * An entry as a share carries it between pools. `unlogged`: written while the
 * thread wasn't logged, so never logged in the copy either. A share stored
 * before entries carried it has none, and its entries are imported unlogged.
 */
export interface ExportedEntry extends NewEntry { createdAt: string; unlogged?: boolean }

/** A thread's own row as a Lyrica file carries it (docs/daemon.md, "Export and import"). `cut`: the highest entry number a rewind removed. */
export interface BundledThread extends Thread { cut: number }

/** An entry as a Lyrica file carries it: an exported entry with its number and, kept whole, what it was copied from, its pin and its reactions. */
export interface BundledEntry extends ExportedEntry { n: number; orig?: string; pinned?: boolean; reactions?: Reaction[] }

/** Memory tools, sleep's included: what they read or wrote belongs to the pool, and a copy that leaves it carries none of it. */
export const MEMORY_TOOLS: ReadonlySet<string> = new Set(["remember", "recall", "read_memory", "merge_lines", "move_lines", "write_page", "write_journal", "write_wake", "raise", "propose_persona"]);

interface Part { type: string; text?: string; name?: string; toolName?: string }

/** A Pi entry's place in its session's tree. */
interface PiLink { id?: string; parentId?: string | null }

/** A Pi entry with another parent; one without a parent field is left as it is. */
function relink(data: unknown, parentId: string | null): unknown {
  return data && typeof data === "object" && "parentId" in data && (data as PiLink).parentId !== parentId ? { ...data, parentId } : data;
}

/**
 * A Pi entry as the conversation alone, for a share (DESIGN.md, "Share
 * with": none of the sender's memory goes): user messages, the agent's text and its
 * other tools' calls and results. The agent's per-turn context, memory tool calls
 * and results, and thinking are left out, and citations are stripped from
 * the agent's text. `undefined` when nothing of the entry travels.
 */
export function conversationOnly(data: unknown): unknown {
  const entry = data as { type?: string; message?: { role?: string; content?: unknown; toolName?: string } };
  if (entry?.type !== "message" || !entry.message) return undefined;
  const m = entry.message;
  if (m.role === "toolResult") return MEMORY_TOOLS.has(m.toolName ?? "") ? undefined : data;
  if (m.role !== "user" && m.role !== "assistant") return undefined;
  if (typeof m.content === "string") return m.role === "assistant" ? { ...entry, message: { ...m, content: stripCitations(m.content) } } : data;
  if (!Array.isArray(m.content)) return undefined;
  const parts = (m.content as Part[]).flatMap((p) => {
    if (p.type === "thinking" || p.type === "redacted_thinking") return [];
    if (p.type === "toolCall" && MEMORY_TOOLS.has(p.name ?? "")) return [];
    if (p.type === "text" && m.role === "assistant" && typeof p.text === "string") return [{ ...p, text: stripCitations(p.text) }];
    return [p];
  });
  if (!parts.length) return undefined;
  return { ...entry, message: { ...m, content: parts } };
}

/**
 * Entries as the conversation alone, for a share or a Lyrica file without
 * memories: each keeps whether it was written unlogged, and each Pi parent
 * left out (`conversationOnly`) is replaced by its nearest ancestor that
 * travels, so Pi's walk from the last entry still reaches the first.
 */
export function conversationEntries(rows: readonly ExportedEntry[]): ExportedEntry[] {
  const parentOf = new Map(rows.map((r) => [r.piId, (r.data as PiLink | null)?.parentId ?? null]));
  const kept = new Map(rows.flatMap((r) => { const data = conversationOnly(r.data); return data ? [[r.piId, data] as const] : []; }));
  const ancestor = (id: string | null): string | null => {
    // Bounded by the entries' number, so a malformed cycle ends.
    for (let i = 0; id !== null && i <= rows.length; i++) {
      if (kept.has(id)) return id;
      id = parentOf.get(id) ?? null;
    }
    return null;
  };
  return rows.flatMap((r) => {
    const data = kept.get(r.piId);
    if (!data) return [];
    return [{ piId: r.piId, role: r.role, data: relink(data, ancestor(parentOf.get(r.piId) ?? null)), text: stripCitations(r.text), unlogged: r.unlogged !== false, createdAt: r.createdAt }];
  });
}

/**
 * What the agent said in an assistant entry, without its tool calls (stored as `name({...})` in its
 * searchable text): "" for a turn that only calls tools. An entry without Pi content keeps its text.
 */
function spoken(data: string, text: string): string {
  const content = (JSON.parse(data) as { message?: { content?: unknown } }).message?.content;
  if (typeof content === "string") return content.trim() ? text : "";
  if (!Array.isArray(content)) return text;
  return (content as Part[]).flatMap((p) => (p.type === "text" && p.text?.trim() ? [p.text] : [])).join("\n");
}

export interface StoredEntry {
  /** `e:<thread>#<n>`, or the original entry's ID for an exported copy. */
  id: string;
  role: string;
  text: string;
  unlogged: boolean;
  createdAt: string;
}

/** A thread's note to itself, for `dueAt` (DESIGN.md, Projects). */
/** `source` "forge": a CI or review wake (forge-watch.ts), outside the agent's own wake-up limits; none for the agent's own wake-ups and routines'. */
export interface Wakeup { id: number; thread: string; dueAt: string; note: string; setAt: string; source?: "forge" }

export interface Routine extends RoutineMetadata { id: number; thread: string; schedule: Schedule; note: string; newThread: boolean; paused: boolean; nextAt: string; lastAt?: string; createdAt: string }

/** A pull request a thread opened through its relay, polled until CI and reviews land (DESIGN.md, "CI wakes"). */
export interface Watch {
  id: number;
  thread: string;
  repo: string;
  kind: ForgeKind;
  host: string;
  account: string;
  number: number;
  head: string | null;
  headSince: string;
  notifiedHeads: string[];
  seenReviews: string[];
  /** When the repository last got a signed webhook; the poller then eases to ten minutes. */
  webhookAt?: string;
  createdAt: string;
}

/** One emoji on a message and who put it there: user IDs, or "lyrica". */
export interface Reaction { emoji: string; by: string[] }
export const LYRICA_REACTS = "lyrica";
/** One emoji: pictographs, flags or keycaps, joined with ZWJ, variation selectors and skin tones; up to 32 code units. */
const EMOJI = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)(?:[\u200D\uFE0F]|\p{Emoji_Modifier}|\p{Extended_Pictographic}|\p{Regional_Indicator}|[#*0-9]\uFE0F?\u20E3)*$/u;
export const isEmoji = (s: string): boolean => s.length > 0 && s.length <= 32 && EMOJI.test(s);

/** A pinned entry, with where it is. */
export interface PinnedEntry extends StoredEntry {
  thread: string;
  n: number;
}

/** A new page: its subject's title and a one-line summary for the page index. */
export interface PageInput {
  title: string;
  summary: string;
  /** The project chat whose page it is; none (or null) outside projects. */
  project?: string | null;
  /** A fixed slug (`about-user`, a project's main page); otherwise one is made from the title. */
  slug?: string;
}

/** The editable fields of a memory. One version of it is a revision. */
export interface Body {
  /** A line's words; a page's lines as one text (rendered, never stored); a journal entry's or WAKE's text. */
  text: string;
  title?: string;
  summary?: string;
  /** A line's sources: the entries it came from. */
  sources?: string[];
  /** A project's main page's instructions, the user's own. */
  instructions?: string;
  /** A line's revision: the thread whose conversation wrote it, when one did. */
  thread?: string;
}

/** One line of a page, as a page lists it. */
export interface Line {
  id: string;
  text: string;
  origin: Origin;
  author: string;
  /** A user wrote or edited it: only a user changes it. */
  user: boolean;
  /** What it cites: the entries it came from, and IDs its words mention. */
  sources: string[];
  createdAt: string;
  updatedAt: string;
}

export interface Item extends Body {
  id: string;
  kind: Kind;
  origin?: Origin;
  author?: string;
  /** A page's or a line's page's project chat; none outside projects. */
  project?: string;
  /** A line's page. */
  page?: string;
  /** A page's lines, in order. */
  lines?: Line[];
  /** A page or line a user wrote or edited. */
  user?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Who wrote an entry: the user or the agent. Tool results have no speaker. */
const ENTRY_ORIGIN: Record<string, Origin | undefined> = { user: "user", assistant: "lyrica" };

/** How the agent reached a memory: automatic recall brought it into a turn, a `recall` search found it, or `read_memory` opened it. */
export type RecallHow = "recalled" | "searched" | "opened";
/** One memory's recall counts for one hour (`2026-11-11T06`, UTC). */
export interface RecallCount { id: string; hour: string; recalled: number; searched: number; opened: number }
/** Days of recall counts a pool keeps. */
export const RECALL_DAYS = 31;

export interface Hit {
  id: string;
  kind: Kind;
  snippet: string;
  /** Higher is better. */
  score: number;
  origin?: Origin;
  author?: string;
  /** A line's page, and that page's title. */
  page?: string;
  title?: string;
  /** When it was said (an entry) or last changed (a line). */
  at?: string;
  /** With `SearchOptions.text`: what was searched, whole. Never logged or stored. */
  text?: string;
}

/** A message `searchMessages` found, where it is now, with its stored text (never logged). */
export interface MessageHit {
  thread: string;
  n: number;
  role: "user" | "assistant";
  text: string;
  createdAt: string;
}

/**
 * Where a search or a read may look in one pool (docs/memory.md, "Projects"): the projects whose pages and threads it
 * reads, by their project chat's ID, and `null` for memory outside projects. Only `openThreadView` makes one for a
 * conversation; the owner view reads everything.
 */
export type Areas = readonly (string | null)[];

export interface SearchOptions {
  kinds?: Kind[];
  limit?: number;
  /** Where to look; every area when absent (the owner view). */
  areas?: Areas;
  /** Leave out entries of this thread (already in context). */
  excludeThread?: string;
  /** With `excludeThread`: keep its entries numbered below this, which a compaction took out of context. */
  keepBefore?: number;
  /** The query's vector from `model`: hits by meaning join the keyword hits by rank fusion (docs/memory.md, "Recall by meaning"). */
  vector?: { model: string; values: Float32Array };
  /** Each hit carries its whole text (`Hit.text`), for a reranker to read. */
  text?: boolean;
  /** A hit the searching thread must not see. */
  hide?: (id: string) => boolean;
}

export interface MemoryRevision {
  id: number;
  item: string;
  body: Body;
  author: string;
  createdAt: string;
}

export interface Edited {
  id: string;
  author: string;
  at: string;
}

export type SleepStatus = "running" | "complete" | "partial" | "skipped";
/** The limit a sleep phase stopped at. */
export type SleepLimit = "turns" | "tokens" | "time";

export interface SleepRunRecord {
  id: string;
  reason: "scheduled" | "manual";
  status: SleepStatus;
  skipReason?: SkipReason;
  /** Entries written before this are what the run covers. */
  until: string;
  /**
   * Each phase's thread, whether it finished, and the limit it stopped at or the error that ended it, if one (the
   * error goes with Undo's data once memory is deleted, since a server's error can quote what it was sent). A Tidy that stopped part way also
   * keeps `scopes`: each scope it finished ("" for memory outside projects, else the project's ID), with the time its
   * material ran to, so the next run tidies only what is newer there.
   */
  phases: Partial<Record<SleepPhase, { thread: string; done: boolean; limit?: SleepLimit; error?: string; scopes?: Record<string, string> }>>;
  startedAt: string;
  finishedAt?: string;
}

/** Something the agent would like to raise after a night. Never in any thread's context but the one started from it. */
export interface SleepItem {
  id: string;
  run: string;
  kind: "thought" | "question" | "persona";
  text: string;
  /** What it came from: a journal entry, a page, or `proposal:<id>`. */
  source?: string;
  /** The chat started from it. */
  thread?: string;
  /** The project whose Tidy raised it: it stays in that project (never WAKE, never a chat outside it). */
  project?: string;
  dismissed: boolean;
  createdAt: string;
}

/** What a sleep run has to work with: everything after the watermark and before the run started. */
export interface SleepMaterial {
  /** New logged entries eligible for sleep, their pins and the thread's project. */
  threads: { id: string; title?: string; entries: number; first: string; last: string; pinned?: string[]; project?: string }[];
  /** Lines and pages a user changed or added. */
  edited: Edited[];
  /** Pages whose lines changed in that time, in conversation or by a user. */
  changed: string[];
}

export interface Question { n: number; asked: string; closed?: string; answer?: number | "words" | "withdrawn" }

export interface StoreContext {
  questionChange?: <T>(db: Db, thread: string, fn: () => T) => T;
  db: Db;
  pool: Pool;
  /** The user whose pool this is. `{user}` in written text means them. */
  owner: UserId;
  profiles: () => Map<UserId, Profile>;
  /** "thread" writes as lyrica or sleep; "owner" as the user. */
  mode: "thread" | "owner";
}

const now = () => new Date().toISOString();
/** The vector scaled to length one (a zero vector stays as it is). */
function unit(v: Float32Array): Float32Array {
  let norm = 0;
  for (const x of v) norm += x * x;
  if (!norm) return v;
  const out = new Float32Array(v.length);
  const k = 1 / Math.sqrt(norm);
  for (let i = 0; i < v.length; i++) out[i] = v[i]! * k;
  return out;
}
const json = <T>(s: string): T => JSON.parse(s) as T;
const entryId = (thread: string, n: number) => `e:${thread}#${n}`;
/** A revision's body as a memory's: without the renames a respelling revision keeps. */
const revisionBody = (raw: string): Body => { const { renamed: _, ...body } = JSON.parse(raw) as Body & { renamed?: unknown }; return body; };
/** Renames applied in order, oldest first, each as one rewriter. */
const respeller = (renames: Respelling[][]) => { const fs = renames.map(pathRewriter); return (s: string) => fs.reduce((t, f) => f(t), s); };
/** The hidden threads and every thread under one. */
const UNDER_HIDDEN = "WITH RECURSIVE under(id) AS (SELECT id FROM threads WHERE hidden = 1 UNION SELECT t.id FROM threads t JOIN under u ON t.parent = u.id) SELECT id FROM under";
const TOOL_TEXT_LIMIT = 2000;
/** The most a person's line for tonight's dream holds. */
export const SLEEP_FOCUS_LIMIT = 300;
/** Days of sleep runs Sleep History keeps (docs/sleep.md, "History"). */
export const SLEEP_HISTORY_DAYS = 90;
const sleepHistoryCutoff = () => new Date(Date.now() - SLEEP_HISTORY_DAYS * 24 * 3600_000).toISOString();
/** The most a project's instructions hold. */
export const INSTRUCTIONS_LIMIT = 5000;
/** The most candidates a search scans per query for hits in its areas. */
const SCAN = 2000;
/** The kinds the search indexes hold, each in its own FTS5 table, with `search_rows` saying where each item's row is. */
const INDEXED = ["line", "entry"] as const;
type Indexed = (typeof INDEXED)[number];
const FTS: Record<Indexed, string> = { line: "search_lines", entry: "search_entries" };
/** The most of an item's text that is embedded. */
const EMBED_CHARS = 1500;
/** Rank fusion: a hit scores 1 / (RRF_K + rank) from each list it is in; a hit on both lists outranks one on either. */
export const RRF_K = 60;

/**
 * Rank fusion of ranked lists, each best first: a hit scores 1 / (RRF_K + rank) from each list it is in, so one found
 * both by words and by meaning rises, and one found only one way still comes up. The best `limit`, with those scores.
 */
export function fuse(lists: readonly (readonly Hit[])[], limit: number): Hit[] {
  const fused = new Map<string, Hit>();
  for (const list of lists) {
    list.forEach((h, rank) => {
      const seen = fused.get(h.id);
      fused.set(h.id, { ...(seen ?? h), score: (seen?.score ?? 0) + 1 / (RRF_K + rank + 1) });
    });
  }
  return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
}
/** The least cosine similarity a vector hit needs: below it, a nearest neighbour is only the nearest, not related. */
export const VECTOR_FLOOR = 0.5;

/** The slug of a project's page: thread IDs hold '/', which slugs don't. */
export const projectSlug = (projectId: string) => `project-${projectId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

/** Read access to one pool database. A private thread view holds general memory only through this. */
export class PoolReader {
  private excluded?: ReturnType<Db["prepare"]>;
  constructor(protected readonly c: StoreContext) {}

  get pool(): Pool { return this.c.pool; }
  /** The user whose pool this is. */
  get owner(): UserId { return this.c.owner; }
  protected get db(): Db { return this.c.db; }
  close(): void { this.db.close(); }
  /** This pool's skills (DESIGN.md, "Skills"). A reader's connection is read-only, so only its reads work. */
  get skills(): SkillLibrary { return new SkillLibrary(this.db, this.pool); }
  /** This pool's artifacts (DESIGN.md, "Artifacts"). A reader's connection is read-only, so only its reads work. */
  get artifacts(): ArtifactLibrary { return new ArtifactLibrary(this.db, this.pool); }
  /** This pool's kept command output (docs/workspace.md, "Command output"). A reader's connection is read-only, so only its reads work. */
  get outputs(): CommandOutputs { return new CommandOutputs(this.db); }

  /** Profiles are read (from self.db) only for text that names someone: most text names nobody, and a page index renders hundreds of strings. */
  protected render(text: string): string {
    let profiles: Map<UserId, Profile> | undefined;
    return render(text, (id) => (profiles ??= this.c.profiles()).get(id));
  }

  /**
   * Stored text as it leaves the install (an export): the owner's tokens go
   * back to `{user}`, so an import writes them as the importing user's; anyone
   * else's become their current name.
   */
  portable(text: string): string {
    return this.render(text.replace(/\[\[u:([A-Za-z0-9-]+)(?::([a-z-]+))?\]\]/g, (token, id: string, form?: string) =>
      (id === this.c.owner ? `{user${form ? `:${form}` : ""}}` : token)));
  }

  // Threads and entries

  getThread(id: string): Thread | undefined {
    const row = this.db.prepare("SELECT * FROM threads WHERE id = ?").get(id) as ThreadRow | undefined;
    return row && toThread(row);
  }

  /** The project chat a thread belongs to: itself if it is one, or its parent if it is a project's thread. */
  projectOf(threadId: string): string | undefined {
    const thread = this.getThread(threadId);
    if (!thread) return undefined;
    if (thread.project) return thread.id;
    if (thread.child && thread.parent && this.getThread(thread.parent)?.project) return thread.parent;
    return undefined;
  }

  /** A project chat and its threads (not their subagents). Empty if the thread is in no project. */
  projectThreads(threadId: string): string[] {
    const project = this.projectOf(threadId);
    if (!project) return [];
    const children = this.db.prepare("SELECT id FROM threads WHERE parent = ? AND child = 1 ORDER BY created_at").all(project) as { id: string }[];
    return [project, ...children.map((r) => r.id)];
  }

  /**
   * With `parent`, only that thread's subagents, or with `children` its other daughters (child threads, branches, copies).
   * Without `includeHidden`, a hidden thread takes those under it along: hiding a project hides its threads.
   */
  listThreads(opts: { includeHidden?: boolean; parent?: string; children?: boolean } = {}): Thread[] {
    const where = [opts.includeHidden ? "" : `id NOT IN (${UNDER_HIDDEN})`, opts.parent === undefined ? "" : `parent = @parent AND subagent = ${opts.children ? 0 : 1}`].filter(Boolean);
    const rows = this.db.prepare(`SELECT * FROM threads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at`)
      .all(opts.parent === undefined ? {} : { parent: opts.parent }) as ThreadRow[];
    return rows.map(toThread);
  }

  /** The thread's child threads, branches and copies, and theirs, each after its parent. Subagents' threads aren't among them. */
  daughters(threadId: string): Thread[] {
    return this.listThreads({ includeHidden: true, parent: threadId, children: true }).flatMap((t) => [t, ...this.daughters(t.id)]);
  }

  /** Every thread that is hidden, or is under one that is. */
  hiddenThreads(): Set<string> {
    return new Set((this.db.prepare(UNDER_HIDDEN).all() as { id: string }[]).map((r) => r.id));
  }

  /** The thread's Pi entries, in order, for `SessionManager.inMemory`. */
  loadEntries(threadId: string): unknown[] {
    return (this.db.prepare("SELECT data FROM entries WHERE thread = ? ORDER BY n").all(threadId) as { data: string }[])
      .map((r) => json(r.data));
  }

  /**
   * A page of the thread's raw entries, oldest first: the newest `limit`, or those before entry `before`, from entry
   * `from` on, and only those with one of `roles`. Each row is read whole, images and all, so a caller that needs a
   * few entries asks for those rather than filtering a page of the thread.
   */
  entryPage(threadId: string, opts: { before?: number; from?: number; roles?: string[]; limit: number }): { entries: { n: number; data: unknown; createdAt: string; pinned: boolean; reactions: Reaction[] }[]; hasMore: boolean } {
    const roles = opts.roles ? `AND role IN (${opts.roles.map(() => "?").join(",")})` : "";
    const rows = this.db.prepare(`SELECT n, data, created_at, pinned, reactions FROM entries WHERE thread = ? AND n < ? AND n >= ? ${roles} ORDER BY n DESC LIMIT ?`)
      .all(threadId, opts.before ?? Number.MAX_SAFE_INTEGER, opts.from ?? 0, ...(opts.roles ?? []), opts.limit + 1) as { n: number; data: string; created_at: string; pinned: number; reactions: string | null }[];
    const hasMore = rows.length > opts.limit;
    return { entries: rows.slice(0, opts.limit).reverse().map((r) => ({ n: r.n, data: json(r.data), createdAt: r.created_at, pinned: r.pinned === 1, reactions: parseReactions(r.reactions) })), hasMore };
  }

  /**
   * The agent's replies and tool results of the thread that name tool call `callId`, oldest first: where the call was
   * made and what it returned. Rows are matched in SQL by the ID's text, so a long thread's history isn't read into
   * memory; the caller checks the matched entries' structure.
   */
  entriesWithCall(threadId: string, callId: string): { n: number; data: unknown }[] {
    if (!callId) return [];
    return (this.db.prepare("SELECT n, data FROM entries WHERE thread = ? AND role IN ('assistant', 'toolResult') AND instr(data, ?) > 0 ORDER BY n")
      .all(threadId, JSON.stringify(callId)) as { n: number; data: string }[]).map((r) => ({ n: r.n, data: json(r.data) }));
  }

  /**
   * Where the turn now running began: the entry after the last one an earlier turn ended with (the agent's reply or a
   * tool result) before the newest stored user message. A sent message is stored before the model runs, so the
   * turn's first entries may already be here; with none stored yet, it is the next entry.
   */
  turnStartN(threadId: string): number {
    const row = this.db.prepare(`SELECT
        (SELECT max(n) FROM entries WHERE thread = @id AND role = 'user') AS user,
        (SELECT max(n) FROM entries WHERE thread = @id AND role IN ('assistant', 'toolResult')) AS reply`)
      .get({ id: threadId }) as { user: number | null; reply: number | null };
    if (row.user === null || (row.reply !== null && row.reply > row.user)) return this.nextEntryN(threadId);
    const before = this.db.prepare("SELECT max(n) AS n FROM entries WHERE thread = ? AND role IN ('assistant', 'toolResult') AND n < ?")
      .get(threadId, row.user) as { n: number | null };
    const cut = (this.db.prepare("SELECT cut FROM threads WHERE id = ?").get(threadId) as { cut: number | null } | undefined)?.cut ?? 0;
    return Math.max(before.n ?? 0, cut) + 1;
  }

  /** The number the thread's next entry will get: past every entry, and past what a rewind removed. */
  nextEntryN(threadId: string): number {
    const row = this.db.prepare("SELECT max(coalesce((SELECT max(n) FROM entries WHERE thread = @id), 0), cut) + 1 AS n FROM threads WHERE id = @id")
      .get({ id: threadId }) as { n: number } | undefined;
    if (!row) throw new Error(`no such thread: ${threadId}`);
    return row.n;
  }

  /**
   * The Pi ID of the thread's last entry after its session header, or null: a new entry's parent, read without
   * loading the thread (whose entries can hold many megabytes of images).
   */
  lastPiId(threadId: string): string | null {
    const row = this.db.prepare("SELECT pi_id FROM entries WHERE thread = ? AND role != 'session' ORDER BY n DESC LIMIT 1").get(threadId) as { pi_id: string } | undefined;
    return row?.pi_id ?? null;
  }

  /** Pi entry IDs already stored for the thread. */
  storedPiIds(threadId: string): Set<string> {
    return new Set((this.db.prepare("SELECT pi_id FROM entries WHERE thread = ?").all(threadId) as { pi_id: string }[]).map((r) => r.pi_id));
  }

  /** The number a thread's entry was stored under, by its Pi entry ID. */
  entryNumber(threadId: string, piId: string): number | undefined {
    return (this.db.prepare("SELECT n FROM entries WHERE thread = ? AND pi_id = ?").get(threadId, piId) as { n: number } | undefined)?.n;
  }

  /** The ID an entry goes by: its own, or the original's for a copy. */
  entryId(threadId: string, n: number): string | undefined {
    const row = this.db.prepare("SELECT coalesce(orig, 'e:' || thread || '#' || n) AS id FROM entries WHERE thread = ? AND n = ?").get(threadId, n) as { id: string } | undefined;
    return row?.id;
  }

  /** The user's unsent composer text for a thread, if any. */
  draft(threadId: string): { text: string; updatedAt: string } | undefined {
    const row = this.db.prepare("SELECT text, updated_at FROM drafts WHERE thread = ?").get(threadId) as { text: string; updated_at: string } | undefined;
    return row && { text: row.text, updatedAt: row.updated_at };
  }

  /** How many of the thread's entries have this role, such as `compaction`. */
  countEntries(threadId: string, role: string): number {
    return (this.db.prepare("SELECT count(*) AS n FROM entries WHERE thread = ? AND role = ?").get(threadId, role) as { n: number }).n;
  }

  /** The newest entry of the thread with one of the roles, or of any role. */
  lastEntry(threadId: string, roles?: string[]): StoredEntry | undefined {
    const filter = roles ? `AND role IN (${roles.map(() => "?").join(",")})` : "";
    const row = this.db.prepare(`SELECT * FROM entries WHERE thread = ? ${filter} ORDER BY n DESC LIMIT 1`)
      .get(threadId, ...(roles ?? [])) as EntryRow | undefined;
    return row && toEntry(row);
  }

  /** Whether the agent has said anything in the thread: an aborted, empty reply doesn't count. */
  hasReply(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM entries WHERE thread = ? AND role = 'assistant' AND trim(text) != '' LIMIT 1").get(threadId);
  }

  questions(thread: string): Question[] {
    return (this.db.prepare("SELECT n, asked, closed, answer FROM questions WHERE thread = ? ORDER BY n").all(thread) as { n: number; asked: string; closed: string | null; answer: string | null }[])
      .map(r => ({ n: r.n, asked: r.asked, ...(r.closed ? { closed: r.closed, answer: /^\d+$/.test(r.answer ?? "") ? Number(r.answer) : r.answer as "words" | "withdrawn" } : {}) }));
  }
  openQuestion(thread: string): Question | undefined {
    return this.db.prepare("SELECT n, asked FROM questions WHERE thread = ? AND closed IS NULL").get(thread) as Question | undefined;
  }
  /** Every thread's open question, in the order the threads were made. */
  openQuestions(): (Question & { thread: string })[] {
    return this.db.prepare("SELECT q.thread, q.n, q.asked FROM questions q JOIN threads t ON t.id = q.thread WHERE q.closed IS NULL ORDER BY t.created_at").all() as (Question & { thread: string })[];
  }
  /** Read question words only through this thread's existing encrypted reader. */
  readAsk(thread: string, n: number): Ask | undefined {
    const entry = this.entryPage(thread, { before: n + 1, limit: 1 }).entries.find(e => e.n === n);
    const parts = (entry?.data as { message?: { content?: unknown } } | undefined)?.message?.content;
    if (!Array.isArray(parts)) return undefined;
    const call = parts.find(p => p.type === "toolCall" && isQuestionCall(p.name, p.arguments));
    return call ? askOfCall(call.name, call.arguments) : undefined;
  }
  /**
   * The card a root step or a secret's card showed, as its tool stored it (its `details.root`): the
   * machine, path and hash the run route checks the script against. Read from the encrypted log.
   */
  readStep(thread: string, n: number): { tool: string; step: Record<string, unknown> } | undefined {
    const entry = this.entryPage(thread, { before: n + 1, limit: 1 }).entries.find(e => e.n === n);
    const parts = (entry?.data as { message?: { content?: unknown } } | undefined)?.message?.content;
    if (!Array.isArray(parts)) return undefined;
    const call = parts.find(p => p.type === "toolCall" && isQuestionCall(p.name, p.arguments) && p.name !== "threads");
    if (!call) return undefined;
    const rows = this.db.prepare("SELECT data FROM entries WHERE thread = ? AND n > ? AND role = 'toolResult' ORDER BY n LIMIT 20").all(thread, n) as { data: string }[];
    for (const r of rows) {
      const m = (json(r.data) as { message?: { toolCallId?: unknown; isError?: unknown; details?: { root?: unknown } } }).message;
      if (m?.toolCallId !== call.id) continue;
      const step = m?.isError ? undefined : m?.details?.root;
      return step && typeof step === "object" ? { tool: String(call.name), step: step as Record<string, unknown> } : undefined;
    }
    return undefined;
  }
  questionCall(thread: string, id: string): number | undefined {
    const rows = this.db.prepare("SELECT n, data FROM entries WHERE thread = ? AND role = 'assistant' ORDER BY n DESC").all(thread) as { n: number; data: string }[];
    return rows.find(r => {
      const parts = (json(r.data) as { message?: { content?: unknown } }).message?.content;
      return Array.isArray(parts) && parts.some(p => p.type === "toolCall" && p.id === id && isQuestionCall(p.name, p.arguments));
    })?.n;
  }

  /** A thread's checklist (`threads steps`); empty when it has none. */
  steps(threadId: string): ThreadStep[] {
    const row = this.db.prepare("SELECT steps FROM thread_steps WHERE thread = ?").get(threadId) as { steps: string } | undefined;
    return row ? JSON.parse(row.steps) as ThreadStep[] : [];
  }

  /** A thread's wake-ups not yet fired, soonest first; or every thread's. */
  wakeups(threadId?: string): Wakeup[] {
    const rows = this.db.prepare(`SELECT * FROM wakeups WHERE fired_at IS NULL ${threadId ? "AND thread = ?" : ""} ORDER BY due_at, id`)
      .all(...(threadId ? [threadId] : [])) as { id: number; thread: string; due_at: string; note: string; set_at: string; source: string | null }[];
    return rows.map((r) => ({ id: r.id, thread: r.thread, dueAt: r.due_at, note: r.note, setAt: r.set_at, ...(r.source === "forge" ? { source: "forge" as const } : {}) }));
  }

  /** Recurring turns belonging to this pool, including paused ones. */
  routines(threadId?: string): Routine[] {
    const rows = this.db.prepare(`SELECT * FROM routines ${threadId ? "WHERE thread = ?" : ""} ORDER BY next_at, id`).all(...(threadId ? [threadId] : [])) as {
      id: number; thread: string; schedule: string; note: string; new_thread: number; paused: number; next_at: string; last_at: string | null; created_at: string; title: string | null; description: string | null;
    }[];
    return rows.map(r => ({ id: r.id, thread: r.thread, schedule: parseSchedule(JSON.parse(r.schedule)), note: r.note, newThread: !!r.new_thread, paused: !!r.paused, nextAt: r.next_at, lastAt: r.last_at ?? undefined, createdAt: r.created_at, ...(r.title != null ? { title: r.title } : {}), ...(r.description != null ? { description: r.description } : {}) }));
  }

  /** When a thread's wake-ups or routines fired since `since`, oldest first. */
  wakeupsFired(threadId: string, since: string, source?: "forge"): string[] {
    return (this.db.prepare(`SELECT fired_at FROM wakeups WHERE thread = ? AND fired_at >= ? AND source IS ${source ? "'forge'" : "NULL"} ORDER BY fired_at`)
      .all(threadId, since) as { fired_at: string }[]).map((r) => r.fired_at);
  }

  /** A thread's watched pull requests, oldest first; or every thread's. */
  watches(threadId?: string): Watch[] {
    const rows = this.db.prepare(`SELECT * FROM watches ${threadId ? "WHERE thread = ?" : ""} ORDER BY created_at, id`)
      .all(...(threadId ? [threadId] : [])) as WatchRow[];
    return rows.map(toWatch);
  }

  /** A thread's latest `limit` messages as another thread reads them: logged ones with text, no tool results; oldest first. */
  latestEntries(threadId: string, limit: number): StoredEntry[] {
    const rows = this.db.prepare("SELECT * FROM entries WHERE thread = ? AND unlogged = 0 AND role != 'toolResult' AND trim(text) != '' ORDER BY n DESC LIMIT ?")
      .all(threadId, limit) as EntryRow[];
    return rows.reverse().map(toEntry);
  }

  /** When the user last spoke in this pool, in any thread: not sleep's instructions, a subagent's task or what lyricad wrote in their role (`isMarked`). */
  lastUserMessage(): Date | undefined {
    // Newest first by the index of the user's messages: stops at the first spoken one, where max() would read every row.
    const row = this.db.prepare("SELECT created_at AS at FROM entries INDEXED BY entries_user_at WHERE role = 'user' AND unlogged = 0 AND text != '' AND text NOT LIKE '[From t:%' AND text NOT LIKE '[Watching threads]%' AND text NOT LIKE '[Wake-up, set %' AND text NOT LIKE '[Routine, %' AND EXISTS (SELECT 1 FROM threads t WHERE t.id = entries.thread AND t.interface != 'sleep' AND t.subagent = 0) ORDER BY created_at DESC LIMIT 1").get() as { at: string } | undefined;
    return row ? new Date(row.at) : undefined;
  }

  /**
   * Entry `e:<thread>#<n>` with the `radius` before and after it, for reading a past conversation, or with `page` the
   * same number just before or just after it. Counted by entry, not by number: a rewind leaves a gap in the numbers.
   * Entries written unlogged are never shown outside their own thread.
   */
  entryWindow(id: string, radius = 4, fromThread?: string, page?: "back" | "on"): StoredEntry[] {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    if (!m) return [];
    const thread = m[1]!, n = Number(m[2]);
    const from = `SELECT * FROM entries WHERE thread = ? ${thread === fromThread ? "" : "AND unlogged = 0"}`;
    const here = this.db.prepare(`${from} AND n = ?`).get(thread, n) as EntryRow | undefined;
    if (!here) {
      // Rewound away from its thread, but a branch still holds a copy: read it there, leaving out
      // what the branch wrote unlogged (it may have been made unlogged after the copy).
      const copy = this.db.prepare("SELECT thread, n FROM entries WHERE orig = ? AND unlogged = 0 ORDER BY rowid LIMIT 1").get(id) as { thread: string; n: number } | undefined;
      if (copy) return this.entryWindow(entryId(copy.thread, copy.n), radius, undefined, page);
    }
    const before = (limit: number) => (this.db.prepare(`${from} AND n < ? ORDER BY n DESC LIMIT ?`).all(thread, n, limit) as EntryRow[]).reverse();
    const after = (limit: number) => this.db.prepare(`${from} AND n > ? ORDER BY n LIMIT ?`).all(thread, n, limit) as EntryRow[];
    if (page) return (page === "back" ? before : after)(2 * radius + 1).map(toEntry);
    if (!radius) return here ? [toEntry(here)] : [];
    // Gone, or not to be read from here: only what stood right around it.
    if (!here) return (this.db.prepare(`${from} AND n BETWEEN ? AND ? ORDER BY n`).all(thread, n - radius, n + radius) as EntryRow[]).map(toEntry);
    return [...before(radius), here, ...after(radius)].map(toEntry);
  }

  /** The ID of a thread's first entry that `fromThread` may read: not always number 1, which a rewind may have removed. */
  firstEntryId(threadId: string, fromThread?: string): string | undefined {
    const row = this.db.prepare(`SELECT min(n) AS n FROM entries WHERE thread = ? ${threadId === fromThread ? "" : "AND unlogged = 0"}`).get(threadId) as { n: number | null };
    return row.n === null ? undefined : entryId(threadId, row.n);
  }

  /**
   * The message an entry answered: the last logged message before it in its thread, by the user or the agent, in its own
   * words. A short reply ("Yes, it is completely clean.") means nothing without it.
   */
  answered(id: string): { id: string; role: "user" | "assistant"; text: string } | undefined {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    if (!m) return undefined;
    const rows = this.db.prepare("SELECT n, role, orig FROM entries WHERE thread = ? AND n < ? AND unlogged = 0 AND role IN ('user', 'assistant') ORDER BY n DESC LIMIT 4")
      .all(m[1]!, Number(m[2])) as { n: number; role: "user" | "assistant"; orig: string | null }[];
    for (const r of rows) {
      const at = entryId(m[1]!, r.n);
      const text = this.render(this.saidText(at)).trim();
      if (text) return { id: r.orig ?? at, role: r.role, text };
    }
    return undefined;
  }

  /** An entry's own words: the text parts of its message, without the tool calls its stored text also holds. */
  protected saidText(id: string): string {
    const [, thread, n] = /^e:(.+)#(\d+)$/.exec(id) as unknown as [string, string, string];
    const row = (this.db.prepare("SELECT data FROM entries WHERE thread = ? AND n = ?").get(thread, Number(n))
      ?? this.db.prepare("SELECT data FROM entries WHERE orig = ? AND unlogged = 0 ORDER BY rowid LIMIT 1").get(id)) as { data: string } | undefined;
    const content = (json<{ message?: { content?: unknown } }>(row?.data ?? "{}")).message?.content;
    if (typeof content === "string") return content;
    return Array.isArray(content) ? content.filter((p) => p?.type === "text" && typeof p.text === "string").map((p) => p.text as string).join("\n") : "";
  }

  // Memories (docs/memory.md): pages of lines, WAKE and the journal

  /** The project chat whose memory a thread uses: its project's, or, for a subagent, its nearest ordinary ancestor's. */
  projectFor(threadId: string): string | undefined {
    let thread = this.getThread(threadId);
    for (let hop = 0; thread?.subagent && thread.parent && hop < 64; hop++) thread = this.getThread(thread.parent);
    return thread ? this.projectOf(thread.id) : undefined;
  }

  /** The lines in `areas` written or changed after `since`, oldest change first, each with its page. */
  linesSince(since: string, areas: Areas): { id: string; page: string; text: string; user: boolean }[] {
    const { sql, params } = areaSql(areas);
    return (this.db.prepare(`SELECT l.id, l.page, l.text, l.user FROM lines l JOIN pages ON pages.slug = l.page WHERE l.updated_at > @since AND ${sql} ORDER BY l.updated_at, l.rowid`)
      .all({ ...params, since }) as { id: string; page: string; text: string; user: number }[])
      .map((r) => ({ id: r.id, page: `p:${r.page}`, text: this.render(r.text), user: r.user === 1 }));
  }

  /** A project's main page (`p:project-<id>`), with its lines and the user's instructions, if it has been made. */
  mainPageOf(projectId: string): Item | undefined {
    return this.get(`p:${projectSlug(projectId)}`);
  }

  /** The lines citing any of `threads` (the thread, or one of its entries), oldest first. */
  linesFrom(threads: string[]): string[] {
    const out = new Set<string>();
    const cite = this.db.prepare("SELECT DISTINCT src FROM citations WHERE src GLOB 'l:*' AND ((dst >= ? AND dst < ?) OR dst = ?)");
    for (const t of threads) for (const r of cite.all(`e:${t}#`, `e:${t}$`, `t:${t}`) as { src: string }[]) out.add(r.src);
    return (this.db.prepare("SELECT id FROM lines WHERE id IN (SELECT value FROM json_each(?)) ORDER BY created_at, rowid").all(JSON.stringify([...out])) as { id: string }[]).map((r) => r.id);
  }

  /** Whether a line cites the thread or one of its messages, or a page came out of it when it was a project: words of it are still in memory. */
  restsOn(threadId: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM citations WHERE (dst >= ? AND dst < ?) OR dst = ? LIMIT 1").get(`e:${threadId}#`, `e:${threadId}$`, `t:${threadId}`);
  }

  /** The deleted projects a page, or the page of a line, came out of (`forgetOne`), as `t:<thread>`. */
  formerProjects(id: string): string[] {
    const page = kindOf(id) === "line" ? this.load(id)?.page : id;
    return page ? this.cameFrom(page) : [];
  }

  /** A project's Outside memory setting: whether its threads also read memory from outside projects. Off for a new project. */
  outsideMemory(projectId: string): boolean {
    return (this.db.prepare("SELECT outside_memory AS o FROM threads WHERE id = ? AND project = 1").get(projectId) as { o: number } | undefined)?.o === 1;
  }

  /** A memory or a logged entry, with mentions rendered (or raw, for an editor). */
  get(id: string, opts: { raw?: boolean } = {}): Item | undefined {
    const item = this.load(id);
    if (!item || opts.raw) return item;
    const r = (t: string) => this.render(t);
    return {
      ...item, text: r(item.text), ...(item.title !== undefined ? { title: r(item.title) } : {}), ...(item.summary !== undefined ? { summary: r(item.summary) } : {}),
      ...(item.instructions ? { instructions: r(item.instructions) } : {}), ...(item.lines ? { lines: item.lines.map((l) => ({ ...l, text: r(l.text) })) } : {}),
    };
  }

  protected load(id: string): Item | undefined {
    switch (kindOf(id)) {
      case "page": {
        const r = this.db.prepare("SELECT * FROM pages WHERE slug = ?").get(id.slice(2)) as PageRow | undefined;
        if (!r) return undefined;
        const lines = this.linesOf(r.slug);
        return {
          id, kind: "page", text: pageText(lines), title: r.title, summary: r.summary, lines, ...(r.project ? { project: r.project } : {}),
          ...(r.instructions ? { instructions: r.instructions } : {}), origin: r.origin as Origin, author: r.author, user: r.user === 1, createdAt: r.created_at, updatedAt: r.updated_at,
        };
      }
      case "line": {
        const r = this.db.prepare("SELECT l.*, p.project FROM lines l JOIN pages p ON p.slug = l.page WHERE l.id = ?").get(id) as (LineRow & { project: string | null }) | undefined;
        return r && {
          id, kind: "line", text: r.text, page: `p:${r.page}`, sources: this.sourcesOf(id, r.text), ...(r.project ? { project: r.project } : {}),
          origin: r.origin as Origin, author: r.author, user: r.user === 1, createdAt: r.created_at, updatedAt: r.updated_at,
        };
      }
      case "journal": {
        const r = this.db.prepare("SELECT * FROM journal WHERE id = ?").get(id) as { text: string; created_at: string; updated_at: string } | undefined;
        return r && { id, kind: "journal", text: r.text, createdAt: r.created_at, updatedAt: r.updated_at };
      }
      case "wake": {
        const r = this.db.prepare("SELECT * FROM wake WHERE id = 1").get() as { text: string; updated_at: string } | undefined;
        return r && { id, kind: "wake", text: r.text, createdAt: r.updated_at, updatedAt: r.updated_at };
      }
      case "entry": {
        // A logged message read on its own. Never one written unlogged.
        const [e] = this.entryWindow(id, 0);
        return e && !e.unlogged ? { id, kind: "entry", text: e.text, origin: e.role === "user" && !isMarked(e.text) ? "user" : "lyrica", createdAt: e.createdAt, updatedAt: e.createdAt } : undefined;
      }
      default:
        return undefined;
    }
  }

  /** A page's lines, in order, with their sources. */
  protected linesOf(slug: string): Line[] {
    const rows = this.db.prepare("SELECT * FROM lines WHERE page = ? ORDER BY pos, rowid").all(slug) as LineRow[];
    return rows.map((r) => ({ id: r.id, text: r.text, origin: r.origin as Origin, author: r.author, user: r.user === 1, sources: this.sourcesOf(r.id, r.text), createdAt: r.created_at, updatedAt: r.updated_at }));
  }

  getWake(): string | undefined {
    const text = this.load("wake")?.text;
    return text === undefined ? undefined : this.render(text);
  }

  /**
   * The pages in `areas` (a project's ID, or null for outside projects), title and one-line summary, newest change first.
   * A project's main page is in its project's index.
   */
  pageIndex(areas: Areas): { id: string; title: string; summary: string; project?: string; updatedAt: string }[] {
    const { sql, params } = areaSql(areas);
    return (this.db.prepare(`SELECT slug, project, title, summary, updated_at FROM pages WHERE ${sql} ORDER BY updated_at DESC, slug`).all(params) as PageRow[])
      .map((r) => ({ id: `p:${r.slug}`, title: this.render(r.title), summary: this.render(r.summary), ...(r.project ? { project: r.project } : {}), updatedAt: r.updated_at }));
  }

  /**
   * Each logged project of this pool with a main page: its title and one-line summary only, which a thread outside
   * projects sees in its page index (docs/memory.md, "Projects"). Nothing else of a project leaves it.
   */
  projectsIndex(): { project: string; title: string; summary: string }[] {
    return (this.db.prepare(`SELECT p.slug, p.project, p.title, p.summary FROM pages p JOIN threads t ON t.id = p.project
      WHERE t.unlogged = 0 ORDER BY p.updated_at DESC, p.slug`).all() as PageRow[])
      .filter((r) => r.slug === projectSlug(r.project!))
      .map((r) => ({ project: r.project!, title: this.render(r.title), summary: this.render(r.summary) }));
  }

  /** The page index as a thread of `areas` reads it, one line per page, and its size against MEMORY_CAPS.index. */
  indexText(areas: Areas): string {
    const own = this.pageIndex(areas).map((p) => `- [${p.id}] ${p.title}: ${p.summary}`);
    const projects = areas.includes(null) ? this.projectsIndex().map((p) => `- Project "${p.title}": ${p.summary}`) : [];
    return [...own, ...projects].join("\n");
  }

  /** The lines around `lineId` on its page, `radius` each way, with the page: what a search hit on a line shows. */
  pageSection(lineId: string, radius = 2): { page: string; title: string; lines: Line[] } | undefined {
    const line = this.db.prepare("SELECT page FROM lines WHERE id = ?").get(lineId) as { page: string } | undefined;
    if (!line) return undefined;
    const page = this.db.prepare("SELECT title FROM pages WHERE slug = ?").get(line.page) as { title: string };
    const lines = this.linesOf(line.page).map((l) => ({ ...l, text: this.render(l.text) }));
    const at = lines.findIndex((l) => l.id === lineId);
    return { page: `p:${line.page}`, title: this.render(page.title), lines: lines.slice(Math.max(0, at - radius), at + radius + 1) };
  }

  /** Whether an item is in `areas`: a page or line by its page's project, an entry or thread by its thread's. Undefined areas hold everything. */
  inAreas(id: string, areas: Areas | undefined): boolean {
    if (!areas) return true;
    const kind = kindOf(id);
    if (kind === "page" || kind === "line") {
      const r = (kind === "page" ? this.db.prepare("SELECT project FROM pages WHERE slug = ?").get(id.slice(2))
        : this.db.prepare("SELECT p.project FROM lines l JOIN pages p ON p.slug = l.page WHERE l.id = ?").get(id)) as { project: string | null } | undefined;
      return !!r && areas.includes(r.project);
    }
    if (kind === "entry" || kind === "thread") {
      const thread = kind === "thread" ? id.slice(2) : id.slice(2, id.lastIndexOf("#"));
      // Sleep's own threads are in no area.
      if (thread.startsWith("sleep/") || !this.getThread(thread)) return false;
      return areas.includes(this.projectFor(thread) ?? null);
    }
    return areas.includes(null) && (kind === "wake" || kind === "journal");
  }

  /** Whether a cited ID of this pool still leads somewhere: a memory, a thread, or an entry that wasn't removed. */
  holds(id: string): boolean {
    const kind = kindOf(id);
    if (kind === "thread") return !!this.getThread(id.slice(2));
    if (kind === "entry") return this.entryWindow(id, 0).length > 0;
    return !!this.load(id);
  }

  /** Whether an item's words were deleted: it is gone, and so is the line sleep folded it into, if it did. */
  wasDeleted(id: string): boolean {
    const into = this.db.prepare("SELECT into_id FROM folded WHERE id = ?");
    for (let at = id; !this.holds(at);) {
      const row = into.get(at) as { into_id: string | null } | undefined;
      if (!row) return true;
      if (!row.into_id) return false;
      at = row.into_id;
    }
    return false;
  }

  /**
   * One layer for the memory browser's browse pane, newest change first unless `sort` says otherwise
   * (MEMORY_SORTS; `title` orders pages only). `before` is an `updatedAt` to page from in the default
   * order, `offset` pages any order; `uses` maps an ID to how often the agent reached it, for `used`. `areas` keeps
   * pages to those areas (a project's ID, or null for outside projects); every page when absent.
   */
  listMemories(kind: "page" | "journal" | "wake", opts: { limit: number; before?: string; offset?: number; sort?: MemorySort; uses?: Record<string, number>; origin?: Origin; areas?: Areas }): Item[] {
    const limit = Math.max(1, opts.limit);
    const sort = opts.sort ?? "changed";
    const before = sort === "changed" ? opts.before ?? null : null;
    const offset = Math.max(0, opts.offset ?? 0);
    const order = (id: string, title?: string) => ({
      changed: "updated_at DESC", added: "created_at DESC", oldest: "created_at", used: "coalesce(u.value, 0) DESC, updated_at DESC",
      title: title ? `lower(${title}), ${id}` : "updated_at DESC",
    })[sort] + `, ${id}`;
    const uses = JSON.stringify(opts.uses ?? {});
    let rows: { id: string }[];
    switch (kind) {
      case "page": {
        const area = opts.areas ? areaSql(opts.areas) : { sql: "1", params: {} };
        rows = this.db.prepare(`SELECT 'p:' || slug AS id FROM pages LEFT JOIN json_each(@uses) u ON u.key = 'p:' || pages.slug WHERE (@before IS NULL OR updated_at < @before)
          AND (@origin IS NULL OR origin = @origin) AND ${area.sql} ORDER BY ${order("slug", "title")} LIMIT @limit OFFSET @offset`).all({ ...area.params, uses, before, origin: opts.origin ?? null, limit, offset }) as { id: string }[];
        break;
      }
      case "journal":
        rows = opts.origin && opts.origin !== "sleep" ? [] : this.db.prepare("SELECT id FROM journal WHERE (@before IS NULL OR updated_at < @before) ORDER BY updated_at DESC LIMIT @limit OFFSET @offset")
          .all({ before, limit, offset }) as { id: string }[];
        break;
      case "wake":
        rows = opts.origin && opts.origin !== "sleep" ? [] : this.db.prepare("SELECT 'wake' AS id FROM wake WHERE (@before IS NULL OR updated_at < @before)").all({ before }) as { id: string }[];
        break;
    }
    return rows.map((r) => this.get(r.id)!).filter(Boolean);
  }

  /** How many pages and lines there are. */
  counts(areas?: Areas): { pages: number; lines: number } {
    const area = areas ? areaSql(areas) : { sql: "1", params: {} };
    const n = (sql: string) => (this.db.prepare(sql).get(area.params) as { n: number }).n;
    return {
      pages: n(`SELECT count(*) AS n FROM pages WHERE ${area.sql}`),
      lines: n(`SELECT count(*) AS n FROM lines WHERE page IN (SELECT slug FROM pages WHERE ${area.sql})`),
    };
  }

  /** Pages a user wrote or wrote on, newest change first. */
  userIntroduced(): string[] {
    return (this.db.prepare(`SELECT 'p:' || slug AS id FROM pages p WHERE p.user = 1 OR EXISTS (SELECT 1 FROM lines l WHERE l.page = p.slug AND l.user = 1)
      ORDER BY p.updated_at DESC`).all() as { id: string }[]).map((r) => r.id);
  }

  /** What each dream read from another pool (IDs under `prefix`, such as `general/`), with when its entry was written. */
  dreamReads(prefix: string): { journal: string; id: string; at: string }[] {
    return this.db.prepare("SELECT d.journal, d.id, j.created_at AS at FROM dream_reads d JOIN journal j ON j.id = d.journal WHERE d.id >= ? AND d.id < ? ORDER BY d.journal, d.id")
      .all(prefix, `${prefix}\uffff`) as { journal: string; id: string; at: string }[];
  }

  /**
   * Logged messages sleep hasn't covered yet (written after its watermark), newest first or with
   * `oldest` oldest first: the memory browser's Recent layer. `before` (newest first) or `after` (oldest
   * first) is a `createdAt` to page from. Only what a person or the agent said, never a tool's result, a turn of
   * the agent's that only calls tools (those calls stay searchable, just not listed here) or one of its looks at
   * other threads; a turn with both shows only the words. As for sleep, its own sessions are left out, and a message
   * a branch copied is listed once, at its source.
   */
  recentEntries(opts: { limit: number; before?: string; after?: string; oldest?: boolean }): Item[] {
    const limit = Math.max(1, opts.limit);
    const rows = `SELECT thread, n, role, data, text, created_at FROM entries WHERE unlogged = 0 AND role IN ('user', 'assistant') AND text != ''
      AND orig IS NULL AND thread NOT LIKE 'sleep/%' AND created_at > @since`;
    const stmt = opts.oldest
      ? this.db.prepare(`${rows} AND (@from IS NULL OR created_at > @from) ORDER BY created_at, n LIMIT @limit`)
      : this.db.prepare(`${rows} AND (@from IS NULL OR created_at < @from) ORDER BY created_at DESC, n DESC LIMIT @limit`);
    const since = this.watermark() ?? "";
    let from = (opts.oldest ? opts.after : opts.before) ?? null;
    const out: Item[] = [];
    // A message from another thread, a watch, a wake-up or a routine is the agent's or the daemon's, not a person's: left out.
    for (;;) {
      const batch = limit * 2;
      const rows = stmt.all({ since, from, limit: batch }) as { thread: string; n: number; role: string; data: string; text: string; created_at: string }[];
      for (const r of rows) {
        if (isMarked(r.text)) continue;
        const words = r.role === "assistant" ? spoken(r.data, r.text) : r.text;
        if (!words) continue;
        const item = this.get(entryId(r.thread, r.n));
        if (item) out.push(words === r.text ? item : { ...item, text: words });
        if (out.length === limit) return out;
      }
      if (rows.length < batch) return out;
      from = rows[rows.length - 1]!.created_at;
    }
  }

  listJournal(limit = 20): Item[] {
    return (this.db.prepare("SELECT id FROM journal ORDER BY created_at DESC LIMIT ?").all(limit) as { id: string }[])
      .map((r) => this.get(r.id)!);
  }

  // Sleep

  /** Entries before this time have been slept: the latest run whose tidy finished. */
  watermark(): string | undefined {
    const rows = this.db.prepare("SELECT until, phases FROM sleep_runs WHERE status != 'skipped' ORDER BY until DESC").all() as { until: string; phases: string }[];
    return rows.find((r) => json<SleepRunRecord["phases"]>(r.phases).tidy?.done)?.until;
  }

  /** Everything after `since` and before `until` that sleep should look at. */
  sleepMaterial(since: string | undefined, until: string): SleepMaterial {
    const from = since ?? "";
    const threads = (this.db.prepare(`SELECT e.thread AS id, t.title, count(*) AS entries, min(e.n) AS first, max(e.n) AS last
      FROM entries e JOIN threads t ON t.id = e.thread
      WHERE e.unlogged = 0 AND e.orig IS NULL AND t.interface != 'sleep' AND e.text != '' AND e.created_at >= ? AND e.created_at < ?
        AND 'e:' || e.thread || '#' || e.n NOT IN (SELECT entry FROM excluded_sources)
      GROUP BY e.thread ORDER BY min(e.created_at), min(e.rowid)`).all(from, until) as { id: string; title: string | null; entries: number; first: number; last: number }[])
      .map((r) => {
        const pinned = (this.db.prepare(`SELECT n FROM entries WHERE thread = ? AND pinned = 1 AND unlogged = 0 AND orig IS NULL
          AND n BETWEEN ? AND ? AND 'e:' || thread || '#' || n NOT IN (SELECT entry FROM excluded_sources) ORDER BY n`)
          .all(r.id, r.first, r.last) as { n: number }[]).map((p) => entryId(r.id, p.n));
        const project = this.projectFor(r.id);
        return {
          id: r.id, ...(r.title ? { title: r.title } : {}), entries: r.entries, first: entryId(r.id, r.first), last: entryId(r.id, r.last),
          ...(pinned.length ? { pinned } : {}), ...(project ? { project } : {}),
        };
      });
    const edited = this.editedSince(from).filter((e) => e.at < until);
    // A page changed when a line on it was written or rewritten, or its own fields were.
    const changed = (this.db.prepare(`SELECT 'p:' || page AS id FROM lines WHERE updated_at >= @from AND updated_at < @until
      UNION SELECT 'p:' || slug FROM pages WHERE updated_at >= @from AND updated_at < @until ORDER BY 1`).all({ from, until }) as { id: string }[]).map((r) => r.id);
    return { threads, edited, changed };
  }

  /** What sleep wrote between two times: lines it added, lines it rewrote, merged or moved, pages it changed, journal entries and WAKE. */
  sleepChanges(from: string, to: string): { lines: string[]; edited: string[]; pages: string[]; journal: string[]; wake?: string } {
    const revs = this.db.prepare("SELECT * FROM revisions WHERE author = 'sleep' AND created_at >= ? AND created_at <= ? ORDER BY id").all(from, to) as RevisionRow[];
    const latest = new Map<string, RevisionRow>();
    for (const r of revs) latest.set(r.item, r);
    const firstId = new Map<string, number>();
    for (const r of revs) if (!firstId.has(r.item)) firstId.set(r.item, r.id);
    const ids = [...latest.keys()].filter((id) => this.load(id) || kindOf(id) === "wake");
    const created = (id: string) => firstId.has(id) && !this.db.prepare("SELECT 1 FROM revisions WHERE item = ? AND id < ?").get(id, firstId.get(id));
    // A move writes no revision: the runs' undo records say which page each line was on.
    const moved = (this.db.prepare("SELECT undo FROM sleep_runs WHERE started_at >= ? AND started_at <= ? AND undo IS NOT NULL").all(from, to) as { undo: string }[])
      .flatMap((r) => Object.entries(json<Record<string, { page?: string } | null>>(r.undo)))
      .flatMap(([id, was]) => (kindOf(id) === "line" && was && !latest.has(id) && (this.load(id)?.page ?? `p:${was.page}`) !== `p:${was.page}` ? [id] : []));
    const lines = [...ids.filter((id) => kindOf(id) === "line"), ...moved];
    const pages = new Set(ids.filter((id) => kindOf(id) === "page"));
    for (const id of lines) { const page = this.load(id)?.page; if (page) pages.add(page); }
    const wake = latest.get("wake");
    return {
      lines: lines.filter(created),
      edited: lines.filter((id) => !created(id)),
      pages: [...pages].sort(),
      journal: ids.filter((id) => kindOf(id) === "journal"),
      ...(wake ? { wake: json<Body>(wake.body).text } : {}),
    };
  }

  listSleepRuns(limit = 30): SleepRunRecord[] {
    return (this.db.prepare("SELECT * FROM sleep_runs ORDER BY started_at DESC, rowid DESC LIMIT ?").all(limit) as SleepRunRow[]).map(toRun);
  }

  /** Metadata search and paging, without loading a run's memory text. */
  sleepRunHistory({ limit, offset, q }: { limit: number; offset: number; q: string }) {
    const where = q ? "instr(lower(id || ' ' || started_at || ' ' || status || ' ' || coalesce(skip_reason, '') || ' ' || reason), lower(@q)) > 0" : "@q = ''";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM sleep_runs WHERE ${where}`).get({ q }) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM sleep_runs WHERE ${where} ORDER BY started_at DESC, id DESC LIMIT @limit OFFSET @offset`).all({ q, limit, offset }) as SleepRunRow[];
    return { total, entries: rows.map(toRun) };
  }

  getSleepRun(id: string): SleepRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sleep_runs WHERE id = ?").get(id) as SleepRunRow | undefined;
    return row && toRun(row);
  }

  /** Items from sleep, newest first. Dismissed ones are left out unless asked for. */
  listItems(opts: { run?: string; includeDismissed?: boolean } = {}): SleepItem[] {
    const where = [opts.includeDismissed ? "" : "dismissed = 0", opts.run ? "run = @run" : ""].filter(Boolean);
    return (this.db.prepare(`SELECT * FROM sleep_items ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at DESC, rowid DESC`)
      .all(opts.run ? { run: opts.run } : {}) as ItemRow[]).map((r) => this.shownItem(r));
  }

  getItem(id: string): SleepItem | undefined {
    const row = this.db.prepare("SELECT * FROM sleep_items WHERE id = ?").get(id) as ItemRow | undefined;
    return row && this.shownItem(row);
  }

  /** The item a thread was started from: the only way an item reaches a conversation. */
  itemForThread(threadId: string): SleepItem | undefined {
    const row = this.db.prepare("SELECT * FROM sleep_items WHERE thread = ?").get(threadId) as ItemRow | undefined;
    return row && this.shownItem(row);
  }

  /** An item with its mentions rendered as names. */
  private shownItem(row: ItemRow): SleepItem {
    const item = toItem(row);
    return { ...item, text: this.render(item.text) };
  }

  // Search

  /**
   * The `limit` items nearest the vector by cosine, from `model`'s vectors, at or above VECTOR_FLOOR; `score` is the similarity.
   * With `kinds`, only those kinds compete for the places, and with `accept` only the items it accepts, so one scan
   * finds `limit` that fit however many nearer ones don't.
   * From memory when the pool's vectors fit the cache (vector-cache.ts), else read whole from disk.
   */
  nearest(model: string, values: Float32Array, limit: number, kinds?: readonly Kind[], accept?: (id: string, kind: Kind) => boolean): { id: string; kind: Kind; score: number }[] {
    if (limit <= 0 || !values.length) return [];
    const q = unit(values);
    const held = nearestInMemory(this.db, model, q, limit, VECTOR_FLOOR, kinds, accept);
    if (held) return held;
    const rows = this.db.prepare("SELECT id, kind, vec FROM vectors WHERE model = ? AND vec IS NOT NULL AND (? IS NULL OR kind IN (SELECT value FROM json_each(?)))")
      .all(model, kinds ? 1 : null, JSON.stringify(kinds ?? [])) as { id: string; kind: Kind; vec: Buffer }[];
    const scored = exactScores(rows, q, VECTOR_FLOOR);
    return (accept ? scored.filter((r) => accept(r.id, r.kind)) : scored).slice(0, limit);
  }

  /** Brings `model`'s vectors into memory without holding the event loop: awaited before a search with `vector`. */
  warmVectors(model: string): Promise<void> { return warmVectors(this.db, model); }

  /**
   * Lines and logged messages matching `query`, best first: by words (FTS5, BM25) and, with `vector`, by meaning, the
   * two merged by rank (RRF_K). Only what is in `areas` comes up, and what `hide` hides never does.
   */
  search(query: string, opts: SearchOptions = {}): Hit[] {
    const { words, meaning } = this.ranked(query, opts);
    return meaning ? fuse([words, meaning], opts.limit ?? 8) : words;
  }

  /**
   * `search`'s two lists before they are fused, each best first and at most `limit` long: by words, scored by BM25
   * (higher is better), and with `vector` by meaning, scored by cosine. A search over several pools merges each kind of
   * list across them before fusing (`searchView`), so each pool's first hit doesn't count as much as another's.
   */
  ranked(query: string, opts: SearchOptions = {}): { words: Hit[]; meaning?: Hit[] } {
    const limit = opts.limit ?? 8;
    if (limit <= 0) return { words: [] };
    const words = queryWords(query);
    const fts = ftsQuery(query, this.c.profiles());
    const fits = (id: string, kind: Kind) => (!opts.kinds || opts.kinds.includes(kind)) && !opts.hide?.(id) && this.inAreas(id, opts.areas);
    const byWords: Hit[] = [];
    if (fts) {
      // Each index ranks its own rows; asked for both, the two lists merge by score (BM25), as two pools' hits do.
      for (const kind of INDEXED) {
        if (opts.kinds && !opts.kinds.includes(kind)) continue;
        const rows = this.db.prepare(`SELECT id, bm25(${FTS[kind]}) AS rank FROM ${FTS[kind]} WHERE ${FTS[kind]} MATCH ? ORDER BY rank LIMIT ? OFFSET ?`);
        const found: Hit[] = [];
        // Out-of-area candidates are skipped before the cut; batches double, and the scan stops at SCAN candidates.
        for (let offset = 0, size = limit * 4; ; ) {
          const batch = rows.all(fts, size, offset) as { id: string; rank: number }[];
          for (const r of batch) {
            if (!fits(r.id, kind)) continue;
            const hit = this.hit(r.id, kind, words, -r.rank, opts);
            if (hit && !found.some((h) => h.id === hit.id)) found.push(hit);
            if (found.length >= limit) break;
          }
          offset += batch.length;
          if (found.length >= limit || batch.length < size || offset >= SCAN) break;
          size = Math.min(size * 2, SCAN - offset);
        }
        byWords.push(...found);
      }
      byWords.sort((a, b) => b.score - a.score).splice(limit);
    }
    if (!opts.vector) return { words: byWords };
    // The scan keeps only what fits (the kinds, areas and `hide`), so nearer items that don't never take the places; it
    // widens, up to SCAN, only when hits it kept turn out empty (a message with no words, one still in context).
    let byMeaning: Hit[] = [];
    for (let size = limit * 2; ; size = Math.min(SCAN, size * 2)) {
      const near = this.nearest(opts.vector.model, opts.vector.values, size, opts.kinds, fits);
      byMeaning = near.map((n) => this.hit(n.id, n.kind, words, n.score, opts))
        .filter((h, i, all): h is Hit => !!h && all.findIndex((o) => o?.id === h.id) === i).slice(0, limit);
      if (byMeaning.length >= limit || near.length < size || size >= SCAN) break;
    }
    return { words: byWords, meaning: byMeaning };
  }

  private hit(id: string, kind: Kind, words: string[], score: number, opts: SearchOptions): Hit | undefined {
    if (kind === "entry") {
      if (opts.excludeThread && id.startsWith(`e:${opts.excludeThread}#`) && !(Number(id.slice(opts.excludeThread.length + 3)) < (opts.keepBefore ?? 0))) return undefined;
      if (id.startsWith("e:sleep/")) return undefined;
      const [entry] = this.entryWindow(id, 0);
      if (!entry?.text.trim()) return undefined;
      const text = entry.text;
      const origin = entry.role === "user" && isMarked(entry.text) ? "lyrica" : ENTRY_ORIGIN[entry.role];
      return { id, kind, score, snippet: snippet(text, words), origin, at: entry.createdAt, ...(opts.text ? { text } : {}) };
    }
    if (kind !== "line") return undefined;
    const line = this.get(id);
    if (!line) return undefined;
    const title = this.render((this.db.prepare("SELECT title FROM pages WHERE slug = ?").get(line.page!.slice(2)) as { title: string }).title);
    return { id, kind, score, snippet: snippet(line.text, words), origin: line.origin, author: line.author, page: line.page, title, at: line.updatedAt, ...(opts.text ? { text: `${title}: ${line.text}` } : {}) };
  }

  /**
   * The user's messages and the agent's replies holding every word of `query` (each
   * as a word or the start of one, or in an unspaced script anywhere), newest first, from the search index:
   * at most `limit`, written before `before`, in `threads` when given. Only
   * logged entries are indexed, so nothing written unlogged is found. An
   * entry a rewind removed while a branch still holds its copy is found at
   * the copy, as `entryWindow` reads it.
   */
  searchMessages(query: string, opts: { limit: number; before?: string; threads?: string[] }): MessageHit[] {
    const words = searchWords(query);
    if (!words.length) return [];
    const ids = (this.db.prepare("SELECT id FROM search_entries WHERE search_entries MATCH ?")
      .all(everyWord(words)) as { id: string }[]).map((r) => r.id);
    if (!ids.length) return [];
    const at = { thread: "substr(i.value, 3, instr(i.value, '#') - 3)", n: "CAST(substr(i.value, instr(i.value, '#') + 1) AS INTEGER)" };
    const where = `e.role IN ('user', 'assistant') AND e.unlogged = 0 ${opts.before ? "AND e.created_at < @before" : ""}
      ${opts.threads ? "AND e.thread IN (SELECT value FROM json_each(@threads))" : ""}`;
    const filters = { ...(opts.before ? { before: opts.before } : {}), ...(opts.threads ? { threads: JSON.stringify(opts.threads) } : {}) };
    const list = JSON.stringify(ids);
    const cols = "e.thread, e.n, e.role, e.text, e.created_at";
    type Row = { thread: string; n: number; role: "user" | "assistant"; text: string; created_at: string };
    const rows = this.db.prepare(`SELECT ${cols} FROM json_each(@ids) i JOIN entries e ON e.thread = ${at.thread} AND e.n = ${at.n}
      WHERE ${where} ORDER BY e.created_at DESC, e.thread, e.n DESC LIMIT @limit`).all({ ...filters, ids: list, limit: opts.limit }) as Row[];
    // Rewound away from its thread, but a branch still holds a copy: found there (rare, so one lookup each).
    const gone = this.db.prepare(`SELECT i.value AS id FROM json_each(@ids) i WHERE NOT EXISTS (SELECT 1 FROM entries e WHERE e.thread = ${at.thread} AND e.n = ${at.n})`)
      .all({ ids: list }) as { id: string }[];
    if (gone.length) {
      const copy = this.db.prepare(`SELECT ${cols} FROM entries e WHERE e.orig = @id AND ${where} ORDER BY e.rowid LIMIT 1`);
      for (const { id } of gone) {
        const row = copy.get({ ...filters, id }) as Row | undefined;
        if (row) rows.push(row);
      }
      rows.sort((a, b) => b.created_at.localeCompare(a.created_at) || a.thread.localeCompare(b.thread) || b.n - a.n);
    }
    return rows.slice(0, opts.limit).map((r) => ({ thread: r.thread, n: r.n, role: r.role, text: r.text, createdAt: r.created_at }));
  }

  // Lineage

  /** Journal entries as a history, newest update first; versions use revisionHistory. */
  journalHistory({ limit, offset, q }: { limit: number; offset: number; q: string }) {
    const where = q ? "instr(lower(text || ' ' || updated_at), lower(@q)) > 0" : "@q = ''";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM journal WHERE ${where}`).get({ q }) as { n: number }).n;
    const rows = this.db.prepare(`SELECT id FROM journal WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT @limit OFFSET @offset`).all({ q, limit, offset }) as { id: string }[];
    return { total, entries: rows.map((r) => this.get(r.id)!) };
  }

  /** The messages and threads a line came from: what it cites apart from the citations written in its text. */
  private sourcesOf(id: string, text: string): string[] {
    const inline = new Set(citationsIn(text, this.pool));
    return this.cameFrom(id).filter((c) => !inline.has(c));
  }

  /** What the item cites (its sources, or what a user memory is connected to). */
  cameFrom(id: string): string[] {
    return (this.db.prepare("SELECT dst FROM citations WHERE src = ? ORDER BY dst").all(id) as { dst: string }[]).map((r) => r.dst);
  }

  /** What cites the item. From a private store, pass `general/…` to find private memory citing general. */
  usedIn(id: string): string[] {
    return (this.db.prepare("SELECT src FROM citations WHERE dst = ? ORDER BY src").all(id) as { src: string }[]).map((r) => r.src);
  }

  /**
   * How often the agent reached each line and page per hour from `since` (an ISO time) on, oldest first (docs/memory.md,
   * "Recall counts"). Another pool's memory keeps its prefix (`general/n:…`). Numbers and IDs only.
   */
  recallCounts(since: string): RecallCount[] {
    return this.db.prepare("SELECT id, hour, recalled, searched, opened FROM recalls WHERE hour >= ? ORDER BY hour, id").all(since.slice(0, 13)) as RecallCount[];
  }

  revisions(id: string): MemoryRevision[] {
    return (this.db.prepare("SELECT * FROM revisions WHERE item = ? ORDER BY id").all(id) as RevisionRow[])
      .map((r) => ({ id: r.id, item: r.item, body: revisionBody(r.body), author: r.author, createdAt: r.created_at }));
  }

  /** Versions newest first; search literal text, title, summary, author and date. */
  revisionHistory(id: string, { limit, offset, q }: { limit: number; offset: number; q: string }) {
    const where = "item = @id" + (q ? " AND instr(lower(coalesce(json_extract(body, '$.text'), '') || ' ' || coalesce(json_extract(body, '$.title'), '') || ' ' || coalesce(json_extract(body, '$.summary'), '') || ' ' || author || ' ' || created_at), lower(@q)) > 0" : "");
    const params = { id, ...(q ? { q } : {}) };
    const total = (this.db.prepare(`SELECT count(*) AS n FROM revisions WHERE ${where}`).get(params) as { n: number }).n;
    const rows = this.db.prepare(`SELECT * FROM revisions WHERE ${where} ORDER BY id DESC LIMIT @limit OFFSET @offset`).all({ ...params, limit, offset }) as RevisionRow[];
    return { total, entries: rows.map((r): MemoryRevision => ({ id: r.id, item: r.item, body: revisionBody(r.body), author: r.author, createdAt: r.created_at })) };
  }

  /** Test a canonical message ID against the live exclusions, including changes by the owner view. */
  isExcludedSource(entry: string): boolean {
    this.excluded ??= this.db.prepare("SELECT 1 FROM excluded_sources WHERE entry = ?");
    return !!this.excluded.get(entry);
  }

  /** Whether anyone but sleep deleted memory, a thread or turns in this window: WAKE may still say what went, so the pool sleeps again. */
  deletedSince(since: string | undefined, until: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tombstones WHERE deleted_by != 'sleep' AND deleted_at >= ? AND deleted_at < ? LIMIT 1").get(since ?? "", until);
  }

  /** Memories a user changed after `since` (an ISO time), newest change per item. Sleep treats these as authoritative. */
  editedSince(since: string): Edited[] {
    return (this.db.prepare(
      "SELECT item AS id, author, max(created_at) AS at FROM revisions WHERE author LIKE 'user:%' AND created_at > ? GROUP BY item ORDER BY at",
    ).all(since) as Edited[]);
  }
}

/** Read and write access to one pool database. */
export class PoolStore extends PoolReader {
  /** Metadata for the owner's project browser. The prompt index stays limited to main-page summaries. */
  projectPages(includeHidden = false, query = "") {
    if (this.c.mode !== "owner") throw new Error("Project browsing requires the owner view");
    // Keep one local word hit per project. A busy project mustn't crowd other matches out of the list.
    const hits = new Map<string, { id: string; page: string; snippet: string }>();
    const fts = query && ftsQuery(query, this.c.profiles());
    if (fts) {
      const words = queryWords(query);
      const matches = this.db.prepare(`SELECT id, page, project, text FROM (
        SELECT l.id, l.page, p.project, l.text,
          row_number() OVER (PARTITION BY p.project ORDER BY l.updated_at DESC, l.id) AS n
        FROM search_lines s JOIN lines l ON l.id = s.id JOIN pages p ON p.slug = l.page JOIN threads t ON t.id = p.project
        WHERE search_lines MATCH ? AND t.project = 1 AND t.unlogged = 0 AND (t.hidden = 0 OR ?)
      ) WHERE n = 1`).all(fts, includeHidden ? 1 : 0) as { id: string; page: string; project: string; text: string }[];
      for (const m of matches) hits.set(m.project, { id: m.id, page: `p:${m.page}`, snippet: snippet(this.render(m.text), words) });
    }
    const rows = this.db.prepare(`SELECT t.id, t.title AS name, t.created_at, p.slug, p.title, p.summary, p.updated_at,
      (SELECT count(*) FROM lines WHERE page = p.slug) AS lines
      FROM threads t LEFT JOIN pages p ON t.id = p.project
      WHERE t.project = 1 AND t.unlogged = 0 AND (t.hidden = 0 OR ?)
      ORDER BY p.updated_at DESC, p.slug`).all(includeHidden ? 1 : 0) as
      { id: string; name: string | null; created_at: string; slug: string | null; title: string | null; summary: string | null; updated_at: string | null; lines: number }[];
    return rows.map((r) => ({
      project: r.id, name: r.name || "New project", createdAt: r.created_at, match: hits.get(r.id),
      page: r.slug ? { id: `p:${r.slug}`, title: this.render(r.title!), summary: this.render(r.summary!), lines: r.lines, updatedAt: r.updated_at! } : undefined,
    }));
  }

  // Threads and entries

  /** A daughter of an unlogged thread is always unlogged. Only a top-level thread can be a project. */
  createThread(opts: { interface: Interface; parent?: string; subagent?: boolean; child?: boolean; unlogged?: boolean; title?: string; project?: boolean }): Thread {
    const parent = opts.parent === undefined ? undefined : this.getThread(opts.parent);
    if (opts.parent !== undefined && !parent) throw new Error(`no such thread: ${opts.parent}`);
    if ((opts.subagent || opts.child) && !parent) throw new Error("a subagent's or child thread needs its parent");
    if (opts.child && (opts.subagent || parent!.child || parent!.subagent)) throw new Error("a child thread can't start child threads of its own");
    if (opts.project && (opts.subagent || opts.child)) throw new Error("only a top-level thread can be a project");
    let id: string;
    do id = `${opts.interface}/${randomBytes(4).toString("hex")}`; while (this.getThread(id));
    const unlogged = !!opts.unlogged || !!parent?.unlogged;
    this.db.prepare("INSERT INTO threads (id, interface, parent, subagent, child, project, title, unlogged, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, opts.interface, parent?.id ?? null, opts.subagent ? 1 : 0, opts.child ? 1 : 0, opts.project ? 1 : 0, opts.title ?? null, unlogged ? 1 : 0, now());
    return this.getThread(id)!;
  }

  /** Makes a top-level thread a project. There is no way back; its child threads become the project's threads. */
  setProject(id: string): void {
    const thread = this.mustThread(id);
    if (thread.parent) throw new Error("only a top-level thread can be a project");
    this.db.prepare("UPDATE threads SET project = 1 WHERE id = ?").run(id);
  }

  /** Moves existing work under a project, keeping entries, checklists and wake-ups.
   * Its child threads and branches, and theirs, become siblings, so project depth stays one; subagents stay put.
   */
  foldThread(projectId: string, threadId: string, childrenOnly = false): string[] {
    const project = this.mustThread(projectId), thread = this.mustThread(threadId);
    if (!project.project || projectId === threadId) throw new Error("fold needs a different project chat");
    if (thread.project || thread.child || thread.subagent) throw new Error("only a top-level non-project thread can be folded");
    const ids = [...(childrenOnly ? [] : [threadId]), ...this.daughters(threadId).map(t => t.id)];
    this.tx(() => {
      for (const id of ids) this.db.prepare("UPDATE threads SET parent = ?, child = 1 WHERE id = ?").run(projectId, id);
      if (project.unlogged) for (const id of ids) this.setUnlogged(id, true);
      // What was remembered from them alone is the project's now (docs/memory.md, "Projects").
      else this.moveLinesWith(ids, projectId);
    });
    return ids;
  }

  /**
   * Cuts a daughter (a child thread, branch, fork or copy) loose from its
   * parent: it becomes a top-level thread with its entries as they are, and a
   * child thread is no longer a child. Not a subagent, and not a project's thread.
   */
  detachThread(threadId: string): void {
    const thread = this.mustThread(threadId);
    if (thread.subagent) throw new Error("a subagent's thread can't be detached");
    if (!thread.parent) throw new Error("this thread has no parent to detach from");
    if (thread.child && this.getThread(thread.parent)?.project) throw new Error("a project's thread can't be detached");
    this.db.prepare("UPDATE threads SET parent = NULL, child = 0 WHERE id = ?").run(threadId);
  }

  setTitle(id: string, title: string): void {
    this.mustThread(id);
    const clean = title.trim();
    if (!clean || clean.length > 200) throw new Error("a title has 1 to 200 characters");
    this.db.prepare("UPDATE threads SET title = ? WHERE id = ?").run(clean, id);
  }

  setHidden(id: string, hidden: boolean): void {
    this.mustThread(id);
    this.db.prepare("UPDATE threads SET hidden = ? WHERE id = ?").run(hidden ? 1 : 0, id);
  }

  /** Affects only entries written afterwards. A daughter of an unlogged thread can't be logged. */
  setUnlogged(id: string, unlogged: boolean): void {
    const thread = this.mustThread(id);
    if (!unlogged && thread.parent && this.getThread(thread.parent)?.unlogged) {
      throw new Error("this thread's parent isn't logged, so it can't be logged either");
    }
    this.db.prepare("UPDATE threads SET unlogged = ? WHERE id = ?").run(unlogged ? 1 : 0, id);
  }

  /**
   * Stores one Pi entry and returns its ID. Entries written while unlogged are never indexed;
   * `unlogged` stores one unlogged in a logged thread (an imported share's, `importEntries`).
   */
  appendEntry(threadId: string, entry: NewEntry, at = now(), opts: { unlogged?: boolean } = {}): string {
    const thread = this.mustThread(threadId);
    const unlogged = thread.unlogged || !!opts.unlogged;
    return this.tx(() => {
      // After a rewind, numbering goes on past what was removed: an entry ID always means one entry.
      const n = this.nextEntryN(threadId);
      this.db.prepare("INSERT INTO entries (thread, n, pi_id, role, data, text, unlogged, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(threadId, n, entry.piId, entry.role, JSON.stringify(entry.data), entry.text, unlogged ? 1 : 0, at);
      const id = entryId(threadId, n);
      this.indexEntry(thread.interface, id, entry.role, entry.text, unlogged);
      return id;
    });
  }

  /**
   * Makes a new entry searchable, unless it was written unlogged. A look only quotes other threads
   * (daemon/src/watch.ts): recall finds the words where they were said. Sleep's own threads aren't
   * indexed: recall would find copies of memories deleted since (docs/sleep.md).
   */
  private indexEntry(iface: Interface, id: string, role: string, text: string, unlogged: boolean): void {
    if (!unlogged && iface !== "sleep" && text.trim() && !WATCHING.test(text)) this.indexEntryText(id, role === "toolResult" ? text.slice(0, TOOL_TEXT_LIMIT) : text);
  }

  /**
   * Copies a thread to another interface. The copy's entries keep their
   * original IDs and aren't indexed again, so nothing is processed twice.
   */
  exportThread(threadId: string, to: Interface): Thread {
    const source = this.mustThread(threadId);
    return this.tx(() => {
      const copy = this.createThread({ interface: to, parent: source.id, title: source.title });
      this.copyEntries(source.id, copy.id);
      return copy;
    });
  }

  /**
   * A thread's entries as they are stored, oldest first: what a share carries to another user. Each keeps
   * whether it was written unlogged, and each Pi parent left out (`conversationOnly`) is replaced by its
   * nearest ancestor that travels, so Pi's walk from the last entry still reaches the first.
   */
  exportEntries(threadId: string): ExportedEntry[] {
    return conversationEntries(this.wholeEntries(threadId));
  }

  /** A thread's row with its rewind mark, for a Lyrica file. */
  bundledThread(threadId: string): BundledThread {
    const cut = (this.db.prepare("SELECT cut FROM threads WHERE id = ?").get(threadId) as { cut: number } | undefined)?.cut ?? 0;
    return { ...this.mustThread(threadId), cut };
  }

  /** A thread's entries exactly as they are stored, oldest first: what a Lyrica file kept whole carries. */
  wholeEntries(threadId: string): BundledEntry[] {
    this.mustThread(threadId);
    return (this.db.prepare("SELECT n, pi_id, role, data, text, unlogged, orig, pinned, reactions, created_at FROM entries WHERE thread = ? ORDER BY n").all(threadId) as
      { n: number; pi_id: string; role: string; data: string; text: string; unlogged: number; orig: string | null; pinned: number; reactions: string | null; created_at: string }[])
      .map((r) => {
        const reactions = parseReactions(r.reactions);
        return {
          n: r.n, piId: r.pi_id, role: r.role, data: JSON.parse(r.data) as unknown, text: r.text, unlogged: r.unlogged === 1, createdAt: r.created_at,
          ...(r.orig ? { orig: r.orig } : {}), ...(r.pinned ? { pinned: true } : {}), ...(reactions.length ? { reactions } : {}),
        };
      });
  }

  /**
   * Stores a thread from a Lyrica file under the ID it is given, with its
   * entries under their own numbers, in one transaction. Each entry keeps
   * whether it was written unlogged, and is indexed as `appendEntry` would
   * have indexed it; one copied from an entry that isn't in this pool
   * (`orig`) becomes this thread's own. The file is untrusted: a taken ID, a
   * parent that isn't there, a logged daughter of an unlogged thread or a
   * repeated entry is refused, and nothing is stored.
   */
  importThread(t: BundledThread, entries: BundledEntry[]): Thread {
    const interfaces: Interface[] = ["web", "cli", "matrix", "forum"];
    if (!interfaces.includes(t.interface) || !new RegExp(`^${t.interface}/[0-9a-f]{8}$`).test(t.id)) throw new Error("a thread in the file has an ID that isn't a thread's");
    if (this.getThread(t.id)) throw new Error(`${t.id} is already taken`);
    const parent = t.parent === undefined ? undefined : this.getThread(t.parent);
    if (t.parent !== undefined && !parent) throw new Error(`no such thread: ${t.parent}`);
    if ((t.subagent || t.child) && !parent) throw new Error("a subagent's or child thread needs its parent");
    if (t.child && (t.subagent || parent!.child || parent!.subagent)) throw new Error("a child thread can't start child threads of its own");
    if (t.project && (t.subagent || t.child)) throw new Error("only a top-level thread can be a project");
    const unlogged = t.unlogged || !!parent?.unlogged;
    const time = (at: string) => { if (typeof at !== "string" || Number.isNaN(Date.parse(at))) throw new Error("a time in the file isn't a time"); return new Date(at).toISOString(); };
    return this.tx(() => {
      this.db.prepare("INSERT INTO threads (id, interface, parent, subagent, child, project, title, hidden, unlogged, cut, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(t.id, t.interface, parent?.id ?? null, t.subagent ? 1 : 0, t.child ? 1 : 0, t.project ? 1 : 0,
          t.title ? t.title.slice(0, 200) : null, t.hidden ? 1 : 0, unlogged ? 1 : 0, Number.isInteger(t.cut) && t.cut > 0 ? t.cut : 0, time(t.createdAt));
      const insert = this.db.prepare("INSERT INTO entries (thread, n, pi_id, role, data, text, unlogged, orig, pinned, reactions, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
      for (const e of entries) {
        if (!Number.isInteger(e.n) || e.n < 1 || typeof e.piId !== "string" || typeof e.role !== "string" || typeof e.text !== "string") throw new Error("an entry in the file isn't an entry");
        // A copy whose source isn't here would be found nowhere: it is this thread's own entry instead.
        const orig = e.orig && kindOf(e.orig) === "entry" && this.get(e.orig) ? e.orig : null;
        const off = unlogged || e.unlogged !== false;
        const reactions = (e.reactions ?? []).filter((r) => isEmoji(r.emoji) && r.by.length);
        insert.run(t.id, e.n, e.piId, e.role, JSON.stringify(e.data), e.text, off ? 1 : 0, orig, e.pinned ? 1 : 0, reactions.length ? JSON.stringify(reactions) : null, time(e.createdAt));
        if (!orig) this.indexEntry(t.interface, entryId(t.id, e.n), e.role, e.text, off);
      }
      return this.getThread(t.id)!;
    });
  }

  /**
   * Stores exported entries in an empty thread of this pool, keeping their
   * times. Unlike `copyEntries`, each is a new entry here (indexed unless it
   * or the thread is unlogged): a thread shared from another user's pool is
   * this pool's own from then on. An entry without `unlogged` (a share stored
   * before entries carried it) is stored unlogged, and a Pi parent that isn't
   * among the entries before it (left out by an older share) becomes the one
   * just before it.
   */
  importEntries(threadId: string, entries: ExportedEntry[]): void {
    if ((this.db.prepare("SELECT count(*) AS c FROM entries WHERE thread = ?").get(threadId) as { c: number }).c) throw new Error("entries are imported only into an empty thread");
    this.tx(() => {
      const seen = new Set<string>();
      let last: string | null = null;
      for (const e of entries) {
        const parent = (e.data as PiLink)?.parentId ?? null;
        const data = parent === null || seen.has(parent) ? e.data : relink(e.data, last);
        this.appendEntry(threadId, { piId: e.piId, role: e.role, data, text: e.text }, e.createdAt, { unlogged: e.unlogged !== false });
        seen.add(e.piId);
        last = e.piId;
      }
    });
  }

  /**
   * Copies a thread's entries, or those up to entry `upTo`, into an empty
   * thread (an export, a fork). Each copy keeps its original's ID in `orig`
   * and isn't indexed again, so search and sleep see it once, at its source.
   */
  copyEntries(from: string, to: string, opts: { upTo?: number } = {}): void {
    this.mustThread(from);
    this.mustThread(to);
    if ((this.db.prepare("SELECT count(*) AS c FROM entries WHERE thread = ?").get(to) as { c: number }).c) throw new Error("entries are copied only into an empty thread");
    this.db.prepare(`INSERT INTO entries (thread, n, pi_id, role, data, text, unlogged, orig, pinned, reactions, created_at)
      SELECT ?, n, pi_id, role, data, text, unlogged, coalesce(orig, 'e:' || thread || '#' || n), pinned, reactions, created_at FROM entries WHERE thread = ? AND n <= ?`)
      .run(to, from, opts.upTo ?? Number.MAX_SAFE_INTEGER);
  }

  /**
   * A branch: a child thread holding the conversation up to and including
   * entry `n` (with the results of its tool calls), copied as an export
   * copies it, so citations to those entries still resolve and nothing is
   * processed twice. The source is left as it was. A branch of an unlogged
   * thread is unlogged. In a project, a branch of the project chat or of one
   * of its threads is a thread of the project (a child of the project chat),
   * so threads stay one level deep.
   */
  branchThread(threadId: string, n: number, opts: { title?: string } = {}): Thread {
    const source = this.mustThread(threadId);
    if (source.subagent) throw new Error("a subagent's thread can't be branched");
    if (!this.db.prepare("SELECT 1 FROM entries WHERE thread = ? AND n = ?").get(threadId, n)) throw new Error(`no entry ${n} in ${threadId}`);
    // A reply's tool calls keep their results, so the copy is a conversation a model can go on with.
    const results = this.db.prepare("SELECT n, role FROM entries WHERE thread = ? AND n > ? ORDER BY n").all(threadId, n) as { n: number; role: string }[];
    let upTo = n;
    // A note delivered mid-turn doesn't end the copy before the results.
    for (const r of results) if (r.role === "toolResult") upTo = r.n; else if (r.role !== "custom_message") break;
    const title = (opts.title?.trim() || `${source.title ?? "Untitled"} (branch)`).slice(0, 200);
    const project = this.projectOf(threadId);
    return this.tx(() => {
      const branch = project
        ? this.createThread({ interface: source.interface, parent: project, child: true, unlogged: source.unlogged, title })
        : this.createThread({ interface: source.interface, parent: source.id, title });
      this.copyEntries(source.id, branch.id, { upTo });
      return branch;
    });
  }

  /** The entries whose text holds `needle`, in any thread of this pool: where an upload is still mentioned. */
  entriesMentioning(needle: string): { thread: string; n: number }[] {
    return this.db.prepare("SELECT thread, n FROM entries WHERE instr(text, ?) > 0").all(needle) as { thread: string; n: number }[];
  }

  /** The threads whose entries or draft hold any of `needles`: where a renamed file may be named. */
  threadsMentioning(needles: string[]): string[] {
    if (!needles.length) return [];
    const words = JSON.stringify([...new Set(needles.flatMap((w) => [w, JSON.stringify(w).slice(1, -1)]))]);
    return (this.db.prepare(`SELECT DISTINCT thread FROM entries e WHERE EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(e.data, w.value) > 0)
      UNION SELECT thread FROM drafts d WHERE EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(d.text, w.value) > 0)`).all(words, words) as { thread: string }[]).map((r) => r.thread);
  }

  /**
   * The paths under /workspace and /shared that the thread's entries (but the agent's reasoning and image bytes) and draft
   * name (`workspacePaths`): the files a daughter takes along when it leaves its family (docs/delegation.md, Detaching).
   */
  pathsMentioned(threadId: string): string[] {
    this.mustThread(threadId);
    const out = new Set<string>();
    const collect = (s: string) => { for (const p of workspacePaths(s)) out.add(p); return s; };
    const rows = this.db.prepare("SELECT data FROM entries WHERE thread = ? AND (instr(data, '/workspace/') > 0 OR instr(data, '/shared/') > 0 OR instr(data, '](') > 0)")
      .all(threadId) as { data: string }[];
    for (const r of rows) rewriteStrings(JSON.parse(r.data), collect);
    const draft = this.db.prepare("SELECT text FROM drafts WHERE thread = ?").get(threadId) as { text: string } | undefined;
    if (draft) collect(draft.text);
    return [...out];
  }

  /**
   * A file was renamed or moved (docs/workspace.md, "Renaming keeps links"): every string of the thread's stored
   * entries holding one of `needles` (its text, its tool calls and their results, but not the agent's reasoning or an
   * image's bytes) and its draft go through `rewrite`, in one transaction. A changed entry's search row is made
   * again, and its vector goes so the embedder makes a new one. Returns the entries that changed and whether the draft did.
   */
  rewriteMentions(threadId: string, needles: string[], rewrite: (s: string) => string): { entries: number[]; draft: boolean } {
    this.mustThread(threadId);
    if (!needles.length) return { entries: [], draft: false };
    const words = JSON.stringify([...new Set(needles.flatMap((w) => [w, JSON.stringify(w).slice(1, -1)]))]);
    return this.tx(() => {
      const rows = this.db.prepare(`SELECT n, role, data, text, orig FROM entries e WHERE thread = ? AND EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(e.data, w.value) > 0 OR instr(e.text, w.value) > 0)`)
        .all(threadId, words) as { n: number; role: string; data: string; text: string; orig: string | null }[];
      const changed: number[] = [];
      const update = this.db.prepare("UPDATE entries SET data = ?, text = ? WHERE thread = ? AND n = ?");
      for (const r of rows) {
        const data = JSON.stringify(rewriteStrings(JSON.parse(r.data), rewrite));
        const text = rewrite(r.text);
        if (data === r.data && text === r.text) continue;
        update.run(data, text, threadId, r.n);
        changed.push(r.n);
        // A branch's copy is indexed under its original's ID, and stands for it once a rewind took the original.
        if (text !== r.text && !(r.orig && this.entryThere(r.orig))) this.reindexEntry(r.orig ?? entryId(threadId, r.n), r.role, text);
      }
      const draft = this.db.prepare("SELECT text FROM drafts WHERE thread = ?").get(threadId) as { text: string } | undefined;
      const newDraft = draft && rewrite(draft.text);
      if (draft && newDraft !== draft.text) this.db.prepare("UPDATE drafts SET text = ?, updated_at = ? WHERE thread = ?").run(newDraft, now(), threadId);
      return { entries: changed, draft: !!draft && newDraft !== draft.text };
    });
  }

  /**
   * Keeps a rename for sleep (docs/sleep.md, "Renamed files"): for each thread that can reach the file, its old and
   * new paths as that thread writes them; `thread` null for a grant's file. Paths only.
   */
  recordRename(rows: { thread: string | null; swaps: Respelling[] }[]): void {
    const at = now();
    const put = this.db.prepare("INSERT INTO renames (thread, swaps, at) VALUES (?, ?, ?)");
    this.tx(() => { for (const r of rows) if (r.swaps.length && (r.thread === null || this.getThread(r.thread))) put.run(r.thread, JSON.stringify(r.swaps), at); });
  }

  /** How many renames wait for sleep. */
  pendingRenames(): number {
    return (this.db.prepare("SELECT count(*) AS n FROM renames").get() as { n: number }).n;
  }

  /**
   * Keeps a reply's tone notes apart from its entry (`piId`), for Read aloud
   * alone; nothing that reads entries sees them. Does nothing if the entry
   * isn't stored.
   */
  setTones(threadId: string, piId: string, notes: readonly { at: number; note: string }[]): void {
    const n = this.entryNumber(threadId, piId);
    if (n === undefined || !notes.length) return;
    this.db.prepare("INSERT OR REPLACE INTO tones (thread, n, notes) VALUES (?, ?, ?)").run(threadId, n, JSON.stringify(notes.map(({ at, note }) => ({ at, note }))));
  }

  /** Entry `n`'s tone notes, for Read aloud only: empty when it has none. */
  tones(threadId: string, n: number): { at: number; note: string }[] {
    const row = this.db.prepare("SELECT notes FROM tones WHERE thread = ? AND n = ?").get(threadId, n) as { notes: string } | undefined;
    return row ? JSON.parse(row.notes) as { at: number; note: string }[] : [];
  }

  /** Pins or unpins entry `n`: a pinned entry stays in the agent's context word for word. Throws if there's no such entry. */
  pinEntry(threadId: string, n: number, pinned: boolean): void {
    this.mustThread(threadId);
    const changed = this.db.prepare("UPDATE entries SET pinned = ? WHERE thread = ? AND n = ?").run(pinned ? 1 : 0, threadId, n).changes;
    if (!changed) throw new Error(`no entry ${n} in ${threadId}`);
  }

  /**
   * Puts `by`'s reaction `emoji` on entry `n`, or takes it off, and answers the
   * entry's reactions as they stand. Reactions are kept with the entry (a branch
   * copies them) and never reach the agent's context by themselves: lyricad tells the agent
   * of a user's in the next turn. Throws if there's no such entry.
   */
  react(threadId: string, n: number, emoji: string, by: string, on: boolean): Reaction[] {
    this.mustThread(threadId);
    if (!isEmoji(emoji)) throw new Error("not an emoji");
    const row = this.db.prepare("SELECT reactions FROM entries WHERE thread = ? AND n = ?").get(threadId, n) as { reactions: string | null } | undefined;
    if (!row) throw new Error(`no entry ${n} in ${threadId}`);
    const current = parseReactions(row.reactions);
    const at = current.find((r) => r.emoji === emoji);
    if (on) {
      if (at) { if (!at.by.includes(by)) at.by.push(by); }
      else current.push({ emoji, by: [by] });
    } else if (at) {
      at.by = at.by.filter((x) => x !== by);
    }
    const next = current.filter((r) => r.by.length);
    this.db.prepare("UPDATE entries SET reactions = ? WHERE thread = ? AND n = ?").run(next.length ? JSON.stringify(next) : null, threadId, n);
    return next;
  }

  /** Keeps the user's unsent composer text for a thread; empty text deletes it. Forgetting the thread takes it too. */
  setDraft(threadId: string, text: string): void {
    this.mustThread(threadId);
    if (!text) this.db.prepare("DELETE FROM drafts WHERE thread = ?").run(threadId);
    else this.db.prepare("INSERT INTO drafts (thread, text, updated_at) VALUES (?, ?, ?) ON CONFLICT (thread) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at").run(threadId, text, now());
  }

  /** Changes a question and its project waiting flag together. */
  private questionChange<T>(thread: string, fn: () => T): T {
    return this.c.questionChange ? this.c.questionChange(this.db, thread, fn) : this.tx(fn);
  }
  askQuestion(thread: string, n: number): void {
    this.mustThread(thread);
    if (!this.readAsk(thread, n)) throw new Error("ask needs its stored tool call");
    this.questionChange(thread, () => {
      this.db.prepare("UPDATE questions SET closed = ?, answer = 'withdrawn' WHERE thread = ? AND closed IS NULL").run(now(), thread);
      this.db.prepare("INSERT INTO questions (thread, n, asked) VALUES (?, ?, ?)").run(thread, n, now());
    });
  }
  closeQuestion(thread: string, answer: number | "words" | "withdrawn", n?: number): boolean {
    if (!this.openQuestion(thread) && n === undefined) return false;
    return this.questionChange(thread, () => !!this.db.prepare(`UPDATE questions SET closed = ?, answer = ? WHERE thread = ? AND closed IS NULL ${n === undefined ? "" : "AND n = ?"}`)
      .run(now(), String(answer), thread, ...(n === undefined ? [] : [n])).changes);
  }

  /** Replaces a thread's checklist; none clears it. Forgetting the thread takes it too. */
  setSteps(threadId: string, steps: ThreadStep[]): void {
    this.mustThread(threadId);
    if (!steps.length) this.db.prepare("DELETE FROM thread_steps WHERE thread = ?").run(threadId);
    else this.db.prepare("INSERT INTO thread_steps (thread, steps, updated_at) VALUES (?, ?, ?) ON CONFLICT (thread) DO UPDATE SET steps = excluded.steps, updated_at = excluded.updated_at").run(threadId, JSON.stringify(steps), now());
  }

  /** Pinned entries, oldest first: one thread's, or every thread's in this pool. */
  pins(threadId?: string): PinnedEntry[] {
    const rows = this.db.prepare(`SELECT * FROM entries WHERE pinned = 1 ${threadId === undefined ? "" : "AND thread = ?"} ORDER BY created_at, n`)
      .all(...(threadId === undefined ? [] : [threadId])) as EntryRow[];
    return rows.map((r) => ({ ...toEntry(r), thread: r.thread, n: r.n }));
  }

  /** The subagent threads started in entry `fromN` or later: a rewind from there takes them with it. */
  subagentsSince(threadId: string, fromN: number): string[] {
    const from = this.db.prepare("SELECT created_at FROM entries WHERE thread = ? AND n >= ? ORDER BY n LIMIT 1").get(threadId, fromN) as { created_at: string } | undefined;
    if (!from) return [];
    return (this.db.prepare("SELECT id FROM threads WHERE parent = ? AND subagent = 1 AND created_at >= ? ORDER BY created_at").all(threadId, from.created_at) as { id: string }[])
      .map((r) => r.id);
  }

  /** The tool call IDs of the thread's assistant entries from `fromN` on. */
  private callsSince(threadId: string, fromN: number): string[] {
    const rows = this.db.prepare("SELECT data FROM entries WHERE thread = ? AND n >= ? AND role = 'assistant'").all(threadId, fromN) as { data: string }[];
    return rows.flatMap((r) => {
      const parts = (json(r.data) as { message?: { content?: unknown } }).message?.content;
      return Array.isArray(parts) ? (parts as { type?: string; id?: unknown }[]).filter((p) => p.type === "toolCall" && typeof p.id === "string").map((p) => p.id as string) : [];
    });
  }

  /** A recurring turn in this thread or a fresh thread in the same place. Its times are in `zone`, the user's. */
  addRoutine(threadId: string, schedule: Schedule, note: string, newThread = false, at = now(), zone?: string, metadata?: RoutineMetadata): number {
    this.mustThread(threadId);
    const checked = parseSchedule(schedule);
    const labels = metadata === undefined ? {} : checkRoutineMetadata(metadata);
    return Number(this.db.prepare("INSERT INTO routines (thread, schedule, note, new_thread, next_at, created_at, title, description) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(threadId, JSON.stringify(checked), note, newThread ? 1 : 0, nextRun(checked, new Date(at), zone).toISOString(), at, labels.title ?? null, labels.description ?? null).lastInsertRowid);
  }

  /** Change explicit labels only: an empty one clears it, omitted ones and all execution state stay as they were. */
  editRoutine(threadId: string, id: number, metadata: RoutineMetadataEdit): boolean {
    const labels = checkRoutineMetadata(metadata, { clear: true });
    const keep = (key: keyof RoutineMetadataEdit) => Object.hasOwn(labels, key) ? 0 : 1;
    return this.db.prepare("UPDATE routines SET title = CASE WHEN ? THEN title ELSE ? END, description = CASE WHEN ? THEN description ELSE ? END WHERE thread = ? AND id = ?")
      .run(keep("title"), labels.title ?? null, keep("description"), labels.description ?? null, threadId, id).changes > 0;
  }

  /** The user's time zone changed: every routine's next run moves to its wall time in `zone`. Every-N-hours ones keep theirs. */
  rezoneRoutines(zone: string, at = now()): void {
    this.tx(() => {
      const rows = this.db.prepare("SELECT id, schedule FROM routines").all() as { id: number; schedule: string }[];
      const set = this.db.prepare("UPDATE routines SET next_at = ? WHERE id = ?");
      for (const r of rows) {
        const schedule = parseSchedule(JSON.parse(r.schedule));
        if (schedule.kind !== "every") set.run(nextRun(schedule, new Date(at), zone).toISOString(), r.id);
      }
    });
  }

  /** Resuming also moves the next time to the next run from `at` in `zone`, so the paused span is not a pile of missed runs. */
  pauseRoutine(threadId: string, id: number, paused: boolean, at = now(), zone?: string): boolean {
    return this.tx(() => {
      const row = this.db.prepare("SELECT schedule FROM routines WHERE thread = ? AND id = ?").get(threadId, id) as { schedule: string } | undefined;
      if (!row) return false;
      if (paused) this.db.prepare("UPDATE routines SET paused = 1 WHERE thread = ? AND id = ?").run(threadId, id);
      else this.db.prepare("UPDATE routines SET paused = 0, next_at = ? WHERE thread = ? AND id = ?")
        .run(nextRun(parseSchedule(JSON.parse(row.schedule)), new Date(at), zone).toISOString(), threadId, id);
      return true;
    });
  }

  removeRoutine(threadId: string, id: number): boolean {
    return this.db.prepare("DELETE FROM routines WHERE thread = ? AND id = ?").run(threadId, id).changes > 0;
  }

  /** Move past due runs; a fired run also joins the wake-ups' text-free daily ledger. */
  advanceRoutine(id: number, nextAt: string, firedAt?: string): void {
    this.tx(() => {
      const r = this.db.prepare("SELECT thread FROM routines WHERE id = ?").get(id) as { thread: string } | undefined;
      if (!r) return;
      this.db.prepare("UPDATE routines SET next_at = ?, last_at = coalesce(?, last_at) WHERE id = ?").run(nextAt, firedAt ?? null, id);
      if (firedAt) {
        // An empty-note wakeups row, inserted already fired: a ledger entry for the shared daily cap.
        const ledger = this.addWakeup(r.thread, firedAt, "", firedAt);
        this.fireWakeup(ledger, firedAt);
      }
    });
  }

  /** A wake-up for the thread at `dueAt`, with its note. Returns its ID. */
  addWakeup(threadId: string, dueAt: string, note: string, at = now(), source?: "forge"): number {
    this.mustThread(threadId);
    return Number(this.db.prepare("INSERT INTO wakeups (thread, due_at, note, set_at, source) VALUES (?, ?, ?, ?, ?)").run(threadId, dueAt, note, at, source ?? null).lastInsertRowid);
  }

  /** A wake-up fired: kept a day for the daily cap, without its note. Older fired ones go. */
  fireWakeup(id: number, at = now()): void {
    this.tx(() => {
      this.db.prepare("UPDATE wakeups SET fired_at = ?, note = '' WHERE id = ?").run(at, id);
      this.db.prepare("DELETE FROM wakeups WHERE fired_at < ?").run(new Date(Date.parse(at) - 86_400_000).toISOString());
    });
  }

  /** Removes a thread's pending wake-ups: one, or all the agent's own (not CI and review wakes). Returns how many. */
  removeWakeups(threadId: string, id?: number): number {
    return this.db.prepare(`DELETE FROM wakeups WHERE thread = ? AND fired_at IS NULL ${id !== undefined ? "AND id = ?" : "AND source IS NULL"}`)
      .run(threadId, ...(id !== undefined ? [id] : [])).changes;
  }

  /** A pull request this thread opened through its relay, to watch (DESIGN.md, "CI wakes"). Returns its ID. */
  addWatch(threadId: string, input: { repo: string; kind: ForgeKind; host: string; account: string; number: number }, at = now()): number {
    this.mustThread(threadId);
    return Number(this.db.prepare(`INSERT INTO watches (thread, repo, kind, host, account, number, head_since, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(threadId, input.repo, input.kind, input.host, input.account, input.number, at, at).lastInsertRowid);
  }

  /** Saves a watch's decision state after one poll; false when the watch is already gone. */
  updateWatch(id: number, state: ForgeWatchState): boolean {
    return this.db.prepare("UPDATE watches SET head = ?, head_since = ?, notified_heads = ?, seen_reviews = ? WHERE id = ?")
      .run(state.head, state.headSince, JSON.stringify(state.notifiedHeads), JSON.stringify(state.seenReviews), id).changes > 0;
  }

  /** The watch's repository just got a signed webhook, so the poller eases to ten minutes. */
  markWatchWebhook(id: number, at = now()): void {
    this.db.prepare("UPDATE watches SET webhook_at = ? WHERE id = ?").run(at, id);
  }

  /** A Git account's new name follows into the watches that poll through it. */
  renameWatchAccount(from: string, to: string): void {
    this.db.prepare("UPDATE watches SET account = ? WHERE account = ?").run(to, from);
  }

  removeWatch(id: number): boolean {
    return this.db.prepare("DELETE FROM watches WHERE id = ?").run(id).changes > 0;
  }

  /** One poll's outcome in one transaction: end or save the watch, and record the note's wake-up if there is one. Returns the wake-up's ID. */
  settleWatch(id: number, next: ForgeWatchState, stop: boolean, note: { thread: string; dueAt: string; text: string } | null): number | undefined {
    return this.tx(() => {
      if (!this.db.prepare("SELECT 1 FROM watches WHERE id = ?").get(id)) return undefined; // gone since the poll began
      if (stop) this.removeWatch(id);
      else this.updateWatch(id, next);
      return note ? this.addWakeup(note.thread, note.dueAt, note.text, note.dueAt, "forge") : undefined;
    });
  }

  /** What a thread deleted with its memories kept leaves behind: when it went. No text. */
  getThreadTombstone(threadId: string): { deletedAt: string } | undefined {
    const row = this.db.prepare("SELECT deleted_at FROM tombstones WHERE id = ? AND kind = 'thread'").get(`t:${threadId}`) as { deleted_at: string } | undefined;
    return row ? { deletedAt: row.deleted_at } : undefined;
  }

  // Pages and lines (docs/memory.md, "Pages and lines")

  /** Sets a project's Outside memory: its threads then also read memory from outside projects, as a thread outside projects in this pool does. */
  setOutsideMemory(projectId: string, on: boolean): void {
    if (!this.mustThread(projectId).project) throw new Error("only a project has Outside memory");
    this.db.prepare("UPDATE threads SET outside_memory = ? WHERE id = ?").run(on ? 1 : 0, projectId);
  }

  /**
   * A new page: one subject, outside projects or in `project`. Its slug is made from the title unless given; a slug in
   * use gets a number. The page index it joins must stay within MEMORY_CAPS.index.
   */
  createPage(input: PageInput, author: Author, run?: string): string {
    this.checkAuthor(author);
    const project = input.project ?? null;
    if (project !== null && !this.mustThread(project).project) throw new Error(`${project} isn't a project`);
    const title = this.storedText(input.title.trim()), summary = this.storedText(input.summary.trim());
    if (!title) throw new Error("a page needs a title");
    let slug = input.slug ?? (slugOf(input.title) || "page");
    if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("page slugs use lowercase letters, digits and '-'");
    if (input.slug) {
      if (this.db.prepare("SELECT 1 FROM pages WHERE slug = ?").get(slug)) throw new Error(`a page p:${slug} already exists`);
    } else {
      const base = slug;
      for (let n = 2; this.db.prepare("SELECT 1 FROM pages WHERE slug = ?").get(slug); n++) slug = `${base}-${n}`;
    }
    const id = `p:${slug}`;
    return this.tx(() => {
      this.snapshot(run, id);
      const at = now(), before = this.indexSizes(project);
      this.db.prepare("INSERT INTO pages (slug, project, title, summary, origin, author, user, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(slug, project, title, summary, originOf(author), author, author.startsWith("user:") ? 1 : 0, at, at);
      this.written(id, { text: "", title, summary }, author, at);
      this.checkIndex(project, before);
      return id;
    });
  }

  /** A page's title or summary. A page a user wrote or edited keeps them: only a user changes them. */
  editPage(id: string, change: { title?: string; summary?: string }, author: Author, run?: string): void {
    this.checkAuthor(author);
    const page = this.mustPage(id);
    const user = author.startsWith("user:");
    if (page.user && !user) throw new Error(`${id}'s title and summary are a user's: leave them`);
    const title = change.title === undefined ? page.title : this.storedText(change.title.trim());
    const summary = change.summary === undefined ? page.summary : this.storedText(change.summary.trim());
    if (!title) throw new Error("a page needs a title");
    if (title === page.title && summary === page.summary) return;
    this.tx(() => {
      this.snapshot(run, id);
      const at = now(), before = this.indexSizes(page.project ?? null);
      this.db.prepare("UPDATE pages SET title = ?, summary = ?, user = max(user, ?), updated_at = ? WHERE slug = ?").run(title, summary, user ? 1 : 0, at, id.slice(2));
      this.written(id, { text: "", title, summary, ...(page.instructions ? { instructions: page.instructions } : {}) }, author, at);
      // A line is indexed with its page's title.
      if (title !== page.title) for (const l of this.linesOf(id.slice(2))) this.indexLine(l.id, l.text, title);
      this.checkIndex(page.project ?? null, before);
    });
  }

  /** Copies share a source ID. A rewind can leave the only readable copy on a branch. */
  private sourceId(id: string): string | undefined {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    if (!m) return undefined;
    const row = this.db.prepare("SELECT orig FROM entries WHERE thread = ? AND n = ? AND unlogged = 0")
      .get(m[1], Number(m[2])) as { orig: string | null } | undefined;
    const original = entryId(m[1]!, Number(m[2]));
    if (row) return row.orig ?? original;
    return this.db.prepare("SELECT 1 FROM entries WHERE orig = ? AND unlogged = 0 LIMIT 1").get(original) ? original : undefined;
  }

  /**
   * Adds one line to a page, or with `replaces` rewrites that line in its place (a correction: the old words stay in
   * its revisions, and it keeps its sources as well as the new ones). From a thread the line cites the entry it came
   * from (`sources`); a line the user adds cites nothing. A user's line is changed only by a user, and stays when its
   * sources go (`forgetCiting`). The page must stay within its cap (MEMORY_CAPS.page, or .about for the page about the
   * user), and the line within MEMORY_CAPS.line.
   */
  addLine(pageId: string, text: string, opts: { author: Author; thread?: string; sources?: string[]; replaces?: string; run?: string }): string {
    this.checkAuthor(opts.author);
    if (opts.thread !== undefined && this.mustThread(opts.thread).unlogged) throw new Error("this thread isn't logged in memory, so nothing can be remembered from it");
    // Resolve a branch's local number before checking or saving the citation. Check again at
    // write time because the person can delete a line while a model is still answering.
    const sources = new Set<string>();
    for (const id of opts.sources ?? []) {
      const entry = this.sourceId(id);
      if (!entry) throw new Error(`${id} isn't a message here to cite`);
      if (!opts.author.startsWith("user:") && this.isExcludedSource(entry)) throw new Error("This message can no longer be used to save memories.");
      sources.add(entry);
    }
    return this.writeLine(pageId, text, { ...opts, sources: [...sources] });
  }

  private writeLine(pageId: string, text: string, opts: { author: Author; thread?: string; sources: string[]; replaces?: string; run?: string }): string {
    const page = this.mustPage(pageId);
    const user = opts.author.startsWith("user:");
    const stored = this.storedText(text.replace(/\s+/g, " ").trim());
    if (!stored) throw new Error("a line needs words");
    if (stored.length > MEMORY_CAPS.line) throw new Error(`a line holds at most ${MEMORY_CAPS.line} characters; this one has ${stored.length}. Say one fact, shorter, or split it into two lines`);
    const { sources } = opts;
    return this.tx(() => {
      const at = now();
      let id: string;
      if (opts.replaces) {
        const old = this.db.prepare("SELECT * FROM lines WHERE id = ?").get(opts.replaces) as LineRow | undefined;
        if (!old) throw new Error(`no line ${opts.replaces} to replace`);
        if (old.user && !user) throw new Error(`${opts.replaces} is a user's line: leave it, or ask them`);
        if (`p:${old.page}` !== pageId) throw new Error(`${opts.replaces} is on p:${old.page}, not ${pageId}`);
        id = old.id;
        this.snapshot(opts.run, id);
        const kept = [...new Set([...this.cameFrom(id).filter((c) => /^e:/.test(c)), ...sources])];
        this.db.prepare("UPDATE lines SET text = ?, user = max(user, ?), author = ?, updated_at = ? WHERE id = ?").run(stored, user ? 1 : 0, opts.author, at, id);
        this.written(id, { text: stored, sources: kept, ...(opts.thread ? { thread: opts.thread } : {}) }, opts.author, at);
      } else {
        id = this.newLineId();
        this.snapshot(opts.run, id);
        const pos = ((this.db.prepare("SELECT max(pos) AS p FROM lines WHERE page = ?").get(pageId.slice(2)) as { p: number | null }).p ?? 0) + 1;
        this.db.prepare("INSERT INTO lines (id, page, pos, text, origin, author, user, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
          .run(id, pageId.slice(2), pos, stored, originOf(opts.author), opts.author, user ? 1 : 0, at, at);
        this.written(id, { text: stored, sources, ...(opts.thread ? { thread: opts.thread } : {}) }, opts.author, at);
      }
      this.touchPage(pageId, at);
      this.checkPage(pageId);
      return id;
    });
  }

  /** An imported page of a Lyrica file (transfer.ts): it stays whose it was there, as `importLine` keeps a line's. */
  importPage(input: PageInput, author: Author, was: { origin?: Origin; user: boolean }): string {
    return this.tx(() => {
      const id = this.createPage(input, author);
      const origin = was.origin ?? "user";
      this.db.prepare("UPDATE pages SET origin = ?, author = ?, user = ? WHERE slug = ?").run(origin, origin === "user" ? author : origin, was.user ? 1 : 0, id.slice(2));
      return id;
    });
  }

  /**
   * An import's line (transfer.ts): written unless `skip` already holds its stored words, which then gain them. With
   * `origin` (a Lyrica file's line) it stays the agent's or sleep's and keeps its sources; otherwise it is the importer's.
   * Returns its ID, or undefined for a duplicate.
   */
  importLine(pageId: string, text: string, opts: { author: Author; sources?: string[]; origin?: Origin; skip: Set<string> }): string | undefined {
    const stored = this.storedText(text.replace(/\s+/g, " ").trim());
    if (!stored || opts.skip.has(stored)) return undefined;
    opts.skip.add(stored);
    return this.tx(() => {
      const id = this.addLine(pageId, text, { author: opts.author, sources: opts.sources ?? [] });
      if (opts.origin && opts.origin !== "user") this.db.prepare("UPDATE lines SET origin = ?, author = ?, user = 0 WHERE id = ?").run(opts.origin, opts.origin, id);
      return id;
    });
  }

  /**
   * Sleep folds lines that say the same thing, or follow one subject step by step, into one line, in the first one's
   * place on its page. It cites every source the lines had, so forgetting any of them forgets it. A user's line can't
   * be folded. The lines it replaced go, without a tombstone: nothing was forgotten.
   */
  mergeLines(ids: string[], text: string, author: Author, run?: string): string {
    this.checkAuthor(author);
    const rows = [...new Set(ids)].map((id) => {
      const r = this.db.prepare("SELECT * FROM lines WHERE id = ?").get(id) as LineRow | undefined;
      if (!r) throw new Error(`no line ${id}`);
      if (r.user) throw new Error(`${id} is a user's line: leave it`);
      return r;
    });
    if (rows.length < 2) throw new Error("merging needs two lines or more");
    if (new Set(rows.map((r) => r.page)).size > 1) throw new Error("merged lines are on one page: move them together first");
    const sources = [...new Set(rows.flatMap((r) => this.cameFrom(r.id).filter((c) => /^e:/.test(c))))];
    const [first, ...rest] = rows.sort((a, b) => a.pos - b.pos);
    return this.tx(() => {
      for (const r of rest) {
        this.snapshot(run, r.id, true);
        this.dropLine(r.id);
        this.db.prepare("INSERT OR REPLACE INTO folded (id, into_id) VALUES (?, ?)").run(r.id, first!.id);
      }
      // Folding existing lines inherits their citations. It extracts nothing new from those messages.
      return this.writeLine(`p:${first!.page}`, text, { author, sources, replaces: first!.id, run });
    });
  }

  /** Sleep divides a page near its cap: the lines go, in order, to the end of another page (made first with createPage). */
  moveLines(ids: string[], toPage: string, author: Author, run?: string): void {
    this.checkAuthor(author);
    this.placeLines(ids, toPage, run, false);
  }

  /** `across`: the lines follow their thread into a project (moveLinesWith); otherwise a line never changes project. */
  private placeLines(ids: string[], toPage: string, run: string | undefined, across: boolean): void {
    const target = this.mustPage(toPage);
    this.tx(() => {
      const at = now();
      let pos = ((this.db.prepare("SELECT max(pos) AS p FROM lines WHERE page = ?").get(toPage.slice(2)) as { p: number | null }).p ?? 0);
      const from = new Set<string>();
      for (const id of ids) {
        const r = this.db.prepare("SELECT * FROM lines WHERE id = ?").get(id) as LineRow | undefined;
        if (!r) throw new Error(`no line ${id}`);
        const source = this.mustPage(`p:${r.page}`);
        if (!across && (source.project ?? null) !== (target.project ?? null)) throw new Error("a line moves only between pages of the same project, or both outside projects");
        this.snapshot(run, id);
        this.db.prepare("UPDATE lines SET page = ?, pos = ?, updated_at = ? WHERE id = ?").run(toPage.slice(2), ++pos, at, id);
        this.indexLine(id, r.text, target.title);
        from.add(`p:${r.page}`);
      }
      this.touchPage(toPage, at);
      this.checkPage(toPage);
      for (const p of from) { this.touchPage(p, at); this.dropIfEmpty(p, run); }
    });
  }

  /** A user deletion removes the line and its history and excludes its sources from future extraction. */
  deleteLine(id: string, author: Author): void {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a user deletes a line");
    const row = this.db.prepare("SELECT page FROM lines WHERE id = ?").get(id) as { page: string } | undefined;
    if (!row) throw new Error(`no such line: ${id}`);
    this.tx(() => {
      this.tombstone(id, author);
      this.forgetLines([id]);
      this.dropIfEmpty(`p:${row.page}`);
    });
  }

  /** A page a user deletes, with every line on it. */
  deletePage(id: string, author: Author): void {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a user deletes a page");
    this.mustPage(id);
    this.tx(() => {
      const lines = this.linesOf(id.slice(2)).map((l) => l.id);
      for (const l of lines) this.tombstone(l, author);
      this.forgetLines(lines);
      this.forgetPage(id);
    });
  }

  /**
   * A project's instructions, kept on its main page apart from its lines. The user sets them, and so may the agent (the
   * `threads instructions`, which the daemon turns into a draft while the project's Ask first is on); never sleep.
   * The main page is made, empty, if it isn't there yet.
   */
  setProjectInstructions(id: string, instructions: string, author: Author): void {
    this.checkAuthor(author);
    const thread = this.mustThread(id);
    if (!thread.project) throw new Error("only a project has instructions");
    if (author === "sleep") throw new Error("a project's instructions can't be changed by sleep");
    if (instructions.length > INSTRUCTIONS_LIMIT) throw new Error(`instructions have at most ${INSTRUCTIONS_LIMIT} characters`);
    this.tx(() => {
      const page = this.mainPage(id, author);
      const text = instructions.trim() ? this.storedText(instructions.trim()) : null;
      const at = now();
      const row = this.mustPage(page);
      this.db.prepare("UPDATE pages SET instructions = ?, updated_at = ? WHERE slug = ?").run(text, at, page.slice(2));
      this.written(page, { text: "", title: row.title, summary: row.summary, ...(text ? { instructions: text } : {}) }, author, at);
    });
  }

  /** A project's main page, `p:project-<id>`, made (titled as the project) if it isn't there yet. */
  mainPage(projectId: string, author: Author, run?: string): string {
    const id = `p:${projectSlug(projectId)}`;
    if (this.db.prepare("SELECT 1 FROM pages WHERE slug = ?").get(id.slice(2))) return id;
    const thread = this.mustThread(projectId);
    // A project chat that isn't logged keeps its title out of memory.
    const made = this.createPage({ title: (!thread.unlogged && thread.title) || "Project", summary: "", project: projectId, slug: projectSlug(projectId) }, author, run);
    // Its title is the project's and its summary is empty: neither is a user's own words yet, whoever made it.
    this.db.prepare("UPDATE pages SET user = 0 WHERE slug = ?").run(made.slice(2));
    return made;
  }

  /** The page about the user, `p:about-user`, made if it isn't there yet: every conversation outside a project reads it whole. */
  aboutPage(author: Author, run?: string): string {
    if (this.db.prepare("SELECT 1 FROM pages WHERE slug = ?").get(ABOUT_USER.slice(2))) return ABOUT_USER;
    const made = this.createPage({ title: "About {user}", summary: "What {user} is like, prefers, dislikes and cares about", slug: ABOUT_USER.slice(2) }, author, run);
    // Its title and summary are the harness's words, not a user's own, whoever made it.
    this.db.prepare("UPDATE pages SET user = 0 WHERE slug = ?").run(made.slice(2));
    return made;
  }

  /**
   * Changes a memory from the memory browser: a page's title, summary or lines (its text, one line per line: a line
   * whose words are unchanged stays as it was, a new one is the user's, a missing one is deleted), a line's words, a
   * journal entry or WAKE. A user's edit makes it theirs.
   */
  edit(id: string, change: Partial<Body>, author: Author): void {
    this.checkAuthor(author);
    const kind = kindOf(id);
    if (kind === "page") {
      const page = this.mustPage(id);
      this.tx(() => {
        if (change.title !== undefined || change.summary !== undefined) this.editPage(id, { title: change.title, summary: change.summary }, author);
        if (change.instructions !== undefined && page.project && id === `p:${projectSlug(page.project)}`) this.setProjectInstructions(page.project, change.instructions, author);
        if (change.text !== undefined) this.rewriteLines(id, change.text, author);
      });
      return;
    }
    if (kind === "line") {
      const line = this.load(id);
      if (!line) throw new Error(`no such memory: ${id}`);
      if (change.text !== undefined) this.addLine(line.page!, change.text, { author, replaces: id });
      return;
    }
    if (kind !== "journal" && kind !== "wake") throw new Error(`no such memory: ${id}`);
    const item = this.load(id);
    if (!item) throw new Error(`no such memory: ${id}`);
    const text = this.storedText(change.text ?? item.text);
    const at = now();
    this.tx(() => {
      if (kind === "journal") this.db.prepare("UPDATE journal SET text = ?, updated_at = ? WHERE id = ?").run(text, at, id);
      else this.db.prepare("UPDATE wake SET text = ?, updated_at = ? WHERE id = 1").run(text, at);
      this.written(id, { text }, author, at);
    });
  }

  /** A page's lines as the user wrote them in one text: unchanged ones kept, new ones the user's, missing ones deleted. */
  private rewriteLines(id: string, text: string, author: Author): void {
    const wanted = text.split("\n").map((l) => l.replace(/^\s*[-*]\s+/, "").replace(/\s+/g, " ").trim()).filter(Boolean);
    const lines = this.linesOf(id.slice(2));
    const used = new Set<string>();
    const order: string[] = [];
    for (const w of wanted) {
      const stored = this.storedText(w);
      const same = lines.find((l) => !used.has(l.id) && l.text === stored);
      if (same) { used.add(same.id); order.push(same.id); continue; }
      order.push(this.addLine(id, w, { author }));
    }
    const gone = lines.filter((l) => !used.has(l.id)).map((l) => l.id);
    for (const l of gone) this.tombstone(l, author);
    this.forgetLines(gone);
    order.forEach((l, i) => this.db.prepare("UPDATE lines SET pos = ? WHERE id = ?").run(i + 1, l));
    this.touchPage(id, now());
  }

  /** Brings back an earlier version of a line, page, journal entry or WAKE, as a new revision. */
  restore(id: string, revisionId: number, author: Author): void {
    const rev = this.revisions(id).find((r) => r.id === revisionId);
    if (!rev) throw new Error(`no revision ${revisionId} of ${id}`);
    if (kindOf(id) === "page") return this.edit(id, { title: rev.body.title, summary: rev.body.summary, ...(rev.body.instructions !== undefined || this.load(id)?.instructions ? { instructions: rev.body.instructions ?? "" } : {}) }, author);
    this.edit(id, { text: rev.body.text }, author);
  }

  /** A memory the memory browser deletes: a line or a page (with its lines), a journal entry, or WAKE. */
  delete(id: string, author: Author): void {
    this.deleteMany([id], author);
  }

  /** Forgetting a topic: deletes every memory the user picked, at once. */
  deleteMany(ids: string[], author: Author): void {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a user deletes memories");
    this.tx(() => {
      for (const id of ids) {
        const kind = kindOf(id);
        if (!this.load(id)) continue;
        if (kind === "line") this.deleteLine(id, author);
        else if (kind === "page") this.deletePage(id, author);
        else if (kind === "journal") this.forgetJournal([id]);
        else if (kind === "wake") { this.db.prepare("DELETE FROM wake").run(); this.db.prepare("DELETE FROM revisions WHERE item = 'wake'").run(); this.clearUndo(); }
      }
    });
  }

  putWake(text: string, author: Author, run?: string): void {
    this.checkAuthor(author);
    const stored = this.storedText(text);
    this.tx(() => {
      this.snapshot(run, "wake");
      const at = now();
      if (this.load("wake")) this.db.prepare("UPDATE wake SET text = ?, updated_at = ? WHERE id = 1").run(stored, at);
      else this.db.prepare("INSERT INTO wake (id, text, updated_at) VALUES (1, ?, ?)").run(stored, at);
      this.written("wake", { text: stored }, author, at);
    });
  }

  // Forgetting (docs/memory.md, "Deletion"): plain code, no model

  /**
   * Forgets a thread: its entries, search rows and vectors, its subagents (and with `children` its child threads), and,
   * unless `keepMemories`, every line citing it or one of its entries (but a user's own), each page left with no lines
   * and no words of a user, and the dreams and sleep items that rest on any of it. With `keepMemories` (sleep's own
   * threads) a text-free tombstone stays.
   * A project forgotten with `children` and without `keepMemories` takes its pages; forgotten any other way, its pages
   * become memory outside projects, each citing the project's thread (`formerProjects`).
   */
  forgetThread(threadId: string, author: Author, opts: { children?: boolean; keepMemories?: boolean } = {}): void {
    this.forgetThreads([threadId], author, opts);
  }

  /** forgetThread for several threads, in one transaction. A thread already gone is skipped. */
  forgetThreads(threadIds: string[], author: Author, opts: { children?: boolean; keepMemories?: boolean } = {}): void {
    this.checkAuthor(author);
    this.tx(() => {
      const gone: string[] = [], copied = new Set<string>();
      for (const id of threadIds) if (this.getThread(id)) this.forgetOne(id, author, opts, gone, copied);
      if (!gone.length) return;
      const went = this.unheld([...copied]);
      this.dropFromIndex(went);
      if (!opts.keepMemories) this.forgetCiting([...gone.map((t) => `t:${t}`), ...went], gone);
      for (const t of gone) this.adoptCopies(t);
    });
  }

  /**
   * Entries are searched and slept at their source. When that thread goes and a branch still holds a copy, the first
   * copy becomes the entry: indexed under its own ID, which the other copies, its citations and any exclusion use from then on.
   */
  private adoptCopies(gone: string): void {
    const copies = this.db.prepare(`SELECT e.orig, e.thread, e.n, e.role, e.text, e.unlogged, t.interface FROM entries e JOIN threads t ON t.id = e.thread
      WHERE e.orig >= ? AND e.orig < ? ORDER BY e.unlogged, e.rowid`).all(`e:${gone}#`, `e:${gone}$`) as (EntryRow & { orig: string; interface: Interface })[];
    const adopted = new Set<string>();
    for (const c of copies) {
      if (adopted.has(c.orig)) continue;
      const id = entryId(c.thread, c.n);
      adopted.add(c.orig);
      this.unindex([c.orig]);
      this.db.prepare("UPDATE entries SET orig = NULL WHERE thread = ? AND n = ?").run(c.thread, c.n);
      this.db.prepare("UPDATE entries SET orig = ? WHERE orig = ?").run(id, c.orig);
      this.db.prepare("UPDATE OR REPLACE citations SET dst = ? WHERE dst = ?").run(id, c.orig);
      this.db.prepare("UPDATE OR REPLACE excluded_sources SET entry = ? WHERE entry = ?").run(id, c.orig);
      this.indexEntry(c.interface, id, c.role, c.text, c.unlogged === 1);
    }
    // Only entries without a surviving copy are still under the old thread's ID.
    this.db.prepare("DELETE FROM excluded_sources WHERE entry >= ? AND entry < ?").run(`e:${gone}#`, `e:${gone}$`);
    if (adopted.size) this.clearUndo();
  }

  /** Whether this very entry is still in its thread; a copy of it doesn't count. */
  private entryThere(id: string): boolean {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    return !!m && !!this.db.prepare("SELECT 1 FROM entries WHERE thread = ? AND n = ?").get(m[1], Number(m[2]));
  }

  /** An indexed entry's search row, made again from what it says now. One that isn't indexed stays out. */
  private reindexEntry(id: string, role: string, text: string): void {
    if (this.db.prepare("SELECT 1 FROM search_rows WHERE id = ?").get(id)) this.indexEntryText(id, role === "toolResult" ? text.slice(0, TOOL_TEXT_LIMIT) : text);
  }

  /** Of these entries, those no thread holds any more, as the original or as a copy. */
  private unheld(ids: string[]): string[] {
    const entry = this.db.prepare("SELECT 1 FROM entries WHERE thread = ? AND n = ?");
    const copy = this.db.prepare("SELECT 1 FROM entries WHERE orig = ? LIMIT 1");
    return ids.filter((id) => { const m = /^e:(.+)#(\d+)$/.exec(id); return !m || !(entry.get(m[1], Number(m[2])) ?? copy.get(id)); });
  }

  /** `copied`: gathers the entries of other threads this one held copies of. */
  private forgetOne(threadId: string, author: Author, opts: { children?: boolean; keepMemories?: boolean }, gone: string[], copied: Set<string>): void {
    const thread = this.mustThread(threadId);
    const keep = !!opts.keepMemories;
    // Skills the agent saved from this thread: universal ones stay only with keepMemories (active, without links to the
    // thread), and project-specific ones go even then. A project chat's deletion takes every skill scoped to it.
    if (thread.project) this.db.prepare("DELETE FROM skills WHERE project = ?").run(threadId);
    this.db.prepare("DELETE FROM skills WHERE thread = ? AND project != ''").run(threadId);
    if (keep) {
      this.db.prepare("DELETE FROM skills WHERE thread = ? AND project = '' AND state != 'active'").run(threadId);
      this.db.prepare("UPDATE skills SET thread = NULL, call = NULL WHERE thread = ? AND project = ''").run(threadId);
    } else {
      this.db.prepare("DELETE FROM skills WHERE thread = ? AND project = ''").run(threadId);
    }
    // A project forgotten with its threads takes its pages, the user's words on them too.
    if (thread.project && opts.children && !keep) for (const r of this.db.prepare("SELECT slug FROM pages WHERE project = ?").all(threadId) as { slug: string }[]) {
      const lines = this.linesOf(r.slug).map((l) => l.id);
      this.forgetLines(lines);
      this.forgetPage(`p:${r.slug}`);
    }
    // A project that goes while its threads or its memories stay: its pages become memory outside projects, in this
    // pool, so a scope still reads them. Its instructions were the project's and go with it.
    else if (thread.project) {
      const pages = this.db.prepare("SELECT slug FROM pages WHERE project = ?").all(threadId) as { slug: string }[];
      this.db.prepare("UPDATE revisions SET body = json_remove(body, '$.instructions') WHERE item IN (SELECT 'p:' || slug FROM pages WHERE project = ?)").run(threadId);
      this.db.prepare("UPDATE pages SET project = NULL, instructions = NULL WHERE project = ?").run(threadId);
      // A page remembers the project it came out of: a local-only project's words stay from cloud models (docs/memory.md).
      const mark = this.db.prepare("INSERT OR IGNORE INTO citations (src, dst) VALUES (?, ?)");
      for (const r of pages) { mark.run(`p:${r.slug}`, `t:${threadId}`); this.dropIfEmpty(`p:${r.slug}`); }
      if (pages.length) this.clearUndo();
    }
    for (const sub of this.listThreads({ includeHidden: true, parent: threadId })) this.forgetOne(sub.id, author, { keepMemories: keep }, gone, copied);
    if (opts.children) for (const child of this.listThreads({ includeHidden: true, parent: threadId, children: true })) this.forgetOne(child.id, author, opts, gone, copied);
    // A kept daughter is a thread of its own: a kept child thread is no longer a child, so it may start its own.
    this.db.prepare("UPDATE threads SET parent = NULL, child = 0 WHERE parent = ? AND subagent = 0").run(threadId);
    if (keep) this.db.prepare("INSERT OR REPLACE INTO tombstones (id, kind, deleted_by, deleted_at) VALUES (?, 'thread', ?, ?)").run(`t:${threadId}`, author, now());
    else if (thread.interface !== "sleep" && this.db.prepare("SELECT 1 FROM entries WHERE thread = ? AND unlogged = 0 LIMIT 1").get(threadId)) this.markForgotten(author);
    // Entry IDs are `e:<thread>#<n>`, and '$' sorts right after '#': a range the primary key finds, where LIKE reads every row.
    const ids = (this.db.prepare("SELECT id FROM search_rows WHERE id >= ? AND id < ?").all(`e:${threadId}#`, `e:${threadId}$`) as { id: string }[]).map((r) => r.id);
    this.unindex(ids);
    this.db.prepare("DELETE FROM vectors WHERE id >= ? AND id < ?").run(`e:${threadId}#`, `e:${threadId}$`);
    for (const r of this.db.prepare("SELECT orig FROM entries WHERE thread = ? AND orig IS NOT NULL").all(threadId) as { orig: string }[]) copied.add(r.orig);
    this.db.prepare("DELETE FROM entries WHERE thread = ?").run(threadId);
    this.db.prepare("DELETE FROM wakeups WHERE thread = ?").run(threadId);
    // Its artifacts go with it, as its files do.
    this.artifacts.forgetThread(threadId);
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
    gone.push(threadId);
  }

  /**
   * Removes a thread's entries from `fromN` on (a rewind), with what they made: the lines citing them, the subagents
   * they started, their questions, command output and artifact versions. An entry another thread still holds (a branch's
   * copy, or the original this was a copy of) keeps its lines and search row: it is still said there.
   */
  truncateThread(threadId: string, fromN: number, author: Author): { removed: number; pins: number; subagents: string[] } {
    this.checkAuthor(author);
    this.mustThread(threadId);
    return this.questionChange(threadId, () => this.tx(() => {
      const subagents = this.subagentsSince(threadId, fromN);
      if (subagents.length) this.forgetThreads(subagents, author);
      const rows = this.db.prepare("SELECT n, pinned, orig, unlogged, text FROM entries WHERE thread = ? AND n >= ? ORDER BY n").all(threadId, fromN) as { n: number; pinned: number; orig: string | null; unlogged: number; text: string }[];
      if (!rows.length) return { removed: 0, pins: 0, subagents };
      this.db.prepare("DELETE FROM questions WHERE thread = ? AND n >= ?").run(threadId, fromN);
      // What the removed turns' commands printed and the artifact versions they published go with them.
      const since = (this.db.prepare("SELECT created_at FROM entries WHERE thread = ? AND n = ?").get(threadId, rows[0]!.n) as { created_at: string }).created_at;
      this.outputs.forgetCalls(threadId, this.callsSince(threadId, fromN), since);
      this.artifacts.forgetSince(threadId, since);
      this.db.prepare("DELETE FROM entries WHERE thread = ? AND n >= ?").run(threadId, fromN);
      const went = this.unheld(rows.map((r) => r.orig ?? entryId(threadId, r.n)));
      this.dropFromIndex(went);
      // An entry a branch still holds is found by the branch's words from now on: a file renamed here may have another name there.
      const copy = this.db.prepare("SELECT role, text FROM entries WHERE orig = ? ORDER BY thread, n LIMIT 1");
      for (const r of rows) {
        const id = entryId(threadId, r.n);
        const held = r.orig ? undefined : copy.get(id) as { role: string; text: string } | undefined;
        if (held && held.text !== r.text) this.reindexEntry(id, held.role, held.text);
      }
      this.forgetCiting(went, []);
      if (went.length && rows.some((r) => !r.unlogged)) this.markForgotten(author);
      this.db.prepare("UPDATE threads SET cut = max(cut, ?) WHERE id = ?").run(rows.at(-1)!.n, threadId);
      return { removed: rows.length, pins: rows.filter((r) => r.pinned).length, subagents };
    }));
  }

  /** When a conversation, or turns of one, last went without a trace, for `deletedSince`: one row that names nothing. */
  private markForgotten(author: Author): void {
    this.db.prepare("INSERT OR REPLACE INTO tombstones (id, kind, deleted_by, deleted_at) VALUES ('forgotten', 'forgotten', ?, ?)").run(author, now());
  }

  /** The last copy is gone. Drop its search data and any exclusion. */
  private dropFromIndex(ids: string[]): void {
    this.unindex(ids);
    const gone = JSON.stringify(ids);
    this.db.prepare("DELETE FROM vectors WHERE id IN (SELECT value FROM json_each(?))").run(gone);
    this.db.prepare("DELETE FROM excluded_sources WHERE entry IN (SELECT value FROM json_each(?))").run(gone);
  }

  /**
   * The lines citing any of `ids` (entries, or `t:` threads) or an entry of `threads` go, then the pages left empty, and
   * the dreams that read any of it. A line merged from several sources goes when any one of them does. A line a user
   * wrote or edited stays, with its sources (they say whether it is a local-only thread's), but the versions from
   * before the user's first are the conversation's words and go.
   */
  private forgetCiting(ids: string[], threads: string[]): void {
    const lines = new Set<string>();
    const cite = this.db.prepare("SELECT DISTINCT src FROM citations WHERE src GLOB 'l:*' AND dst = ?");
    for (const id of ids) for (const r of cite.all(id) as { src: string }[]) lines.add(r.src);
    const range = this.db.prepare("SELECT DISTINCT src FROM citations WHERE src GLOB 'l:*' AND dst >= ? AND dst < ?");
    for (const t of threads) for (const r of range.all(`e:${t}#`, `e:${t}$`) as { src: string }[]) lines.add(r.src);
    const users = (this.db.prepare("SELECT id FROM lines WHERE user = 1 AND id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...lines])) as { id: string }[]).map((r) => r.id);
    for (const id of users) {
      lines.delete(id);
      this.db.prepare("DELETE FROM revisions WHERE item = @id AND id < (SELECT min(id) FROM revisions WHERE item = @id AND author LIKE 'user:%')").run({ id });
    }
    const pages = new Set((this.db.prepare("SELECT DISTINCT 'p:' || page AS p FROM lines WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify([...lines])) as { p: string }[]).map((r) => r.p));
    this.forgetLines([...lines], [...ids, ...threads.map((t) => `t:${t}`)]);
    for (const p of pages) this.dropIfEmpty(p);
  }

  /** Lines gone for good: their text, revisions, citations, index rows, vectors and counts, and the dreams and sleep items that rest on them (or on `also`). */
  private forgetLines(ids: string[], also: string[] = []): void {
    for (const id of ids) this.dropLine(id);
    // A line sleep folded into one of these had words of it too.
    const all = (this.db.prepare("WITH RECURSIVE gone (id) AS (SELECT value FROM json_each(?) UNION SELECT f.id FROM folded f JOIN gone g ON f.into_id = g.id) SELECT id FROM gone")
      .all(JSON.stringify([...ids, ...also])) as { id: string }[]).map((r) => r.id);
    this.forgetDreamsReading(all);
    this.forgetItemsAbout(all);
    if (ids.length || also.length) this.clearUndo();
  }

  private dropLine(id: string): void {
    this.db.prepare("DELETE FROM lines WHERE id = ?").run(id);
    this.unindex([id]);
    for (const sql of ["DELETE FROM revisions WHERE item = ?", "DELETE FROM citations WHERE src = ?", "DELETE FROM vectors WHERE id = ?", "DELETE FROM recalls WHERE id = ?"]) this.db.prepare(sql).run(id);
  }

  /** A page with no lines left, no words of a user (its title or summary) and no instructions goes, as its lines did. */
  private dropIfEmpty(page: string, run?: string): void {
    const r = this.db.prepare("SELECT user, instructions FROM pages WHERE slug = ?").get(page.slice(2)) as { user: number; instructions: string | null } | undefined;
    if (!r || r.user || r.instructions || this.db.prepare("SELECT 1 FROM lines WHERE page = ?").get(page.slice(2))) return;
    this.snapshot(run, page, true);
    this.forgetPage(page, !!run);
    if (run) this.db.prepare("INSERT OR REPLACE INTO folded (id, into_id) VALUES (?, NULL)").run(page);
  }

  /** `bySleep`: a night's own change, kept in its undo record, so it doesn't end what can be undone. */
  private forgetPage(page: string, bySleep = false): void {
    this.db.prepare("DELETE FROM pages WHERE slug = ?").run(page.slice(2));
    for (const sql of ["DELETE FROM revisions WHERE item = ?", "DELETE FROM citations WHERE src = ?", "DELETE FROM recalls WHERE id = ?"]) this.db.prepare(sql).run(page);
    this.db.prepare("DELETE FROM folded WHERE id = ?").run(page);
    if (!bySleep) { this.forgetDreamsReading([page]); this.forgetItemsAbout([page]); this.clearUndo(); }
  }

  /** What sleep wanted to raise about any of `ids` (its source, or a mention in its words): a thread's stands for its messages too. */
  private forgetItemsAbout(ids: string[]): void {
    const gone = new Set(ids);
    if (!gone.size) return;
    const rests = (ref: string) => gone.has(ref) || (kindOf(ref) === "entry" && gone.has(`t:${ref.slice(2, ref.lastIndexOf("#"))}`));
    for (const r of this.db.prepare("SELECT id, text, source FROM sleep_items").all() as { id: string; text: string; source: string | null }[]) {
      // Read as the private pool's, which takes a mention of either pool: a stray one mustn't stop a deletion.
      const refs = citationsIn(`[${(r.source ?? "").replace(/^\[|\]$/g, "")}] ${r.text}`.replaceAll(`${this.pool}/`, ""), "private");
      if (refs.some(rests)) this.db.prepare("DELETE FROM sleep_items WHERE id = ?").run(r.id);
    }
  }

  /** The journal entries whose dream read any of `ids` (`dream_reads`): a dream cites nothing, so it goes with what it read. */
  private forgetDreamsReading(ids: string[]): void {
    if (!ids.length) return;
    const own = ids.map((id) => (kindOf(id) === "entry" ? `t:${id.slice(2, id.lastIndexOf("#"))}` : id));
    const dreams = (this.db.prepare("SELECT DISTINCT journal FROM dream_reads WHERE id IN (SELECT value FROM json_each(?))").all(JSON.stringify(own)) as { journal: string }[]).map((r) => r.journal);
    this.forgetJournal(dreams);
  }

  /** `bySleep`: an undone night's own entries going, which ends no other night's undo (as for `forgetPage`). */
  private forgetJournal(ids: string[], bySleep = false): void {
    for (const id of ids) {
      this.db.prepare("DELETE FROM journal WHERE id = ?").run(id);
      this.db.prepare("DELETE FROM dream_reads WHERE journal = ?").run(id);
      this.db.prepare("DELETE FROM revisions WHERE item = ?").run(id);
    }
    if (ids.length && !bySleep) { this.forgetItemsAbout(ids); this.clearUndo(); }
  }

  /** Deletes journal entries by plain code: a private pool's dreams that read general memory since deleted. Returns how many went. */
  forgetDreams(ids: string[], author: Author): number {
    this.checkAuthor(author);
    const there = ids.filter((id) => kindOf(id) === "journal" && this.load(id));
    if (there.length) this.tx(() => this.forgetJournal(there));
    return there.length;
  }

  /** A kept memory can outlive its thread. Exclude only source messages that still exist. */
  private tombstone(id: string, author: Author): void {
    this.db.prepare("INSERT INTO tombstones (id, kind, deleted_by, deleted_at) VALUES (?, 'line', ?, ?)").run(id, author, now());
    const exclude = this.db.prepare("INSERT OR IGNORE INTO excluded_sources (entry) VALUES (?)");
    for (const source of this.cameFrom(id)) {
      if (!source.startsWith("e:")) continue;
      const entry = this.sourceId(source);
      if (entry) exclude.run(entry);
    }
  }

  /** Undo data and a phase's error may hold what was just deleted: no night before now can be undone. */
  private clearUndo(): void {
    this.db.prepare("UPDATE sleep_runs SET undo = NULL WHERE undo IS NOT NULL").run();
    this.db.prepare("UPDATE sleep_runs SET phases = json_remove(phases, '$.tidy.error', '$.dream.error', '$.wake.error') WHERE instr(phases, '\"error\"') > 0").run();
  }

  /**
   * Lines that cite only `threads` (moved into a project) follow them: each to the project's page of the same title,
   * made for it if there is none. A page left empty goes.
   */
  private moveLinesWith(threads: string[], project: string): void {
    const inMoved = (dst: string) => threads.some((t) => dst === `t:${t}` || dst.startsWith(`e:${t}#`));
    const candidates = new Set<string>();
    const range = this.db.prepare("SELECT DISTINCT src FROM citations WHERE src GLOB 'l:*' AND ((dst >= ? AND dst < ?) OR dst = ?)");
    for (const t of threads) for (const r of range.all(`e:${t}#`, `e:${t}$`, `t:${t}`) as { src: string }[]) candidates.add(r.src);
    const byPage = new Map<string, string[]>();
    for (const id of candidates) {
      const line = this.load(id);
      if (!line || line.project === project || !this.cameFrom(id).every(inMoved)) continue;
      byPage.set(line.page!, [...(byPage.get(line.page!) ?? []), id]);
    }
    for (const [page, ids] of byPage) {
      const from = this.mustPage(page);
      const there = this.db.prepare("SELECT slug FROM pages WHERE project = ? AND title = ?").get(project, from.title) as { slug: string } | undefined;
      let to = there && `p:${there.slug}`;
      if (!to) {
        // The project's copy of the page is whose the page was: its title and summary are the same words.
        to = this.createPage({ title: from.title, summary: from.summary, project }, this.c.mode === "owner" ? `user:${this.c.owner}` : "lyrica");
        this.db.prepare("UPDATE pages SET (origin, author, user) = (SELECT origin, author, user FROM pages WHERE slug = ?) WHERE slug = ?").run(page.slice(2), to.slice(2));
        this.db.prepare("INSERT OR IGNORE INTO citations (src, dst) SELECT ?, dst FROM citations WHERE src = ?").run(to, page);
      }
      this.placeLines(ids, to, undefined, true);
    }
  }

  /** `read`: the memories and conversations the dream was shown (IDs only, `dream_reads`), so it goes when one of them is deleted. */
  addJournal(text: string, author: Author, read: Iterable<string> = []): string {
    this.checkAuthor(author);
    const stored = this.storedText(text);
    return this.tx(() => {
      const id = this.newJournalId();
      const at = now();
      this.db.prepare("INSERT INTO journal (id, text, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, stored, at, at);
      const reads = new Set<string>();
      for (const raw of read) {
        // The thread's own pool's memories by their bare ID; a message as its thread.
        const own = raw.trim().startsWith(`${this.pool}/`) ? raw.trim().slice(this.pool.length + 1) : raw.trim();
        const prefix = /^(?:general|private)\//.exec(own)?.[0] ?? "";
        const bare = own.slice(prefix.length);
        if (kindOf(bare)) reads.add(prefix + (kindOf(bare) === "entry" ? `t:${bare.slice(2, bare.lastIndexOf("#"))}` : bare));
      }
      for (const r of reads) this.db.prepare("INSERT OR IGNORE INTO dream_reads (journal, id) VALUES (?, ?)").run(id, r);
      this.written(id, { text: stored }, author, at);
      return id;
    });
  }

  // Sleep runs and items

  /** `startedAt`: when the run began, before its renamed-files step, so the night's changes include those edits. */
  startSleepRun(reason: SleepRunRecord["reason"], until: string, startedAt = now()): string {
    const id = this.newSleepId("s", "sleep_runs");
    this.db.prepare("INSERT INTO sleep_runs (id, reason, status, until, started_at, undo) VALUES (?, ?, 'running', ?, ?, '{}')").run(id, reason, until, startedAt);
    return id;
  }

  updateSleepRun(id: string, change: { status?: SleepStatus; phases?: SleepRunRecord["phases"]; finished?: boolean }): void {
    const run = this.getSleepRun(id);
    if (!run) throw new Error(`no sleep run ${id}`);
    this.db.prepare("UPDATE sleep_runs SET status = ?, phases = ?, finished_at = ? WHERE id = ?")
      .run(change.status ?? run.status, JSON.stringify(change.phases ?? run.phases), change.finished ? now() : run.finishedAt ?? null, id);
  }

  /**
   * Sleep History keeps the last SLEEP_HISTORY_DAYS days: runs that began
   * before `before` go, with their dismissed items that started no chat. Kept
   * whatever their age: the newest run (catching up a missed night), the
   * newest that wasn't skipped (resuming, Undo), and the newest whose
   * tidy finished and that began before `before` (the watermark, also
   * after the newer ones are undone). Returns how many runs went.
   */
  pruneSleepRuns(before = sleepHistoryCutoff()): number {
    const id = (sql: string, ...args: string[]) => (this.db.prepare(sql).get(...args) as { id: string } | undefined)?.id;
    const floor = (this.db.prepare("SELECT id, phases FROM sleep_runs WHERE status != 'skipped' AND started_at < ? ORDER BY until DESC").all(before) as { id: string; phases: string }[])
      .find((r) => json<SleepRunRecord["phases"]>(r.phases).tidy?.done)?.id;
    const keep = [
      id("SELECT id FROM sleep_runs ORDER BY started_at DESC, rowid DESC LIMIT 1"),
      id("SELECT id FROM sleep_runs WHERE status != 'skipped' ORDER BY started_at DESC, rowid DESC LIMIT 1"),
      floor,
    ].filter((k): k is string => !!k);
    const old = (this.db.prepare("SELECT id FROM sleep_runs WHERE started_at < ? AND id NOT IN (SELECT value FROM json_each(?))").all(before, JSON.stringify(keep)) as { id: string }[]).map((r) => r.id);
    if (!old.length) return 0;
    this.tx(() => {
      const items = this.db.prepare("DELETE FROM sleep_items WHERE run = ? AND dismissed = 1 AND thread IS NULL");
      const runs = this.db.prepare("DELETE FROM sleep_runs WHERE id = ?");
      for (const r of old) { items.run(r); runs.run(r); }
    });
    return old.length;
  }

  /** A skipped run: nothing moves, and the reason is kept. */
  /** `startedAt`: earlier than `at` only when the skipped run still respelled renamed files, which its changes then list. */
  recordSleepRun(reason: SleepRunRecord["reason"], skipReason: SkipReason, at = now(), startedAt = at): string {
    const id = this.newSleepId("s", "sleep_runs");
    this.db.prepare("INSERT INTO sleep_runs (id, reason, status, skip_reason, until, started_at, finished_at) VALUES (?, ?, 'skipped', ?, ?, ?, ?)")
      .run(id, reason, skipReason, at, startedAt, at);
    return id;
  }

  addItem(run: string, item: { kind: SleepItem["kind"]; text: string; source?: string; project?: string }): string {
    const text = toStored(removeSecrets(item.text.trim()), this.c.owner);
    if (!text) throw new Error("an item needs text");
    const id = this.newSleepId("i", "sleep_items");
    this.db.prepare("INSERT INTO sleep_items (id, run, kind, text, source, project, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, run, item.kind, text, item.source ?? null, item.project ?? null, now());
    return id;
  }

  /** Links the item to the chat started from it. One chat per item. */
  startItem(id: string, threadId: string): void {
    this.mustThread(threadId);
    if (!this.db.prepare("UPDATE sleep_items SET thread = ? WHERE id = ? AND thread IS NULL AND dismissed = 0").run(threadId, id).changes) {
      throw new Error(`item ${id} is gone or already has a chat`);
    }
  }

  dismissItem(id: string): void {
    if (!this.db.prepare("UPDATE sleep_items SET dismissed = 1 WHERE id = ?").run(id).changes) throw new Error(`no item ${id}`);
  }

  // A line for tonight's dream (docs/sleep.md, "Focus")

  /** The person's line for tonight's dream in this pool, if they left one. */
  sleepFocus(): { text: string; setAt: string } | undefined {
    const r = this.db.prepare("SELECT text, set_at FROM sleep_focus WHERE id = 1").get() as { text: string; set_at: string } | undefined;
    return r && { text: r.text, setAt: r.set_at };
  }

  /** Sets the line, or clears it with empty text. Only a person does. */
  setSleepFocus(text: string, author: Author): void {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a person leaves a line for tonight");
    const clean = removeSecrets(text.trim().replace(/\s+/g, " "));
    if (clean.length > SLEEP_FOCUS_LIMIT) throw new Error(`a line for tonight has at most ${SLEEP_FOCUS_LIMIT} characters`);
    if (!clean) this.db.prepare("DELETE FROM sleep_focus").run();
    else this.db.prepare("INSERT OR REPLACE INTO sleep_focus (id, text, set_at) VALUES (1, ?, ?)").run(clean, now());
  }

  /** Sleep clears the line once a dream that began after it was set has written its entry; a line set since stays. */
  clearSleepFocus(before: string): void {
    this.db.prepare("DELETE FROM sleep_focus WHERE set_at < ?").run(before);
  }

  // Undoing a night (docs/sleep.md, "Undo")

  /** The run a person could undo in this pool: the newest that wasn't skipped, once it has ended. */
  undoableRun(): SleepRunRecord | undefined {
    const row = this.db.prepare("SELECT * FROM sleep_runs WHERE status != 'skipped' ORDER BY started_at DESC, rowid DESC LIMIT 1").get() as SleepRunRow | undefined;
    return row && row.status !== "running" && row.finished_at ? toRun(row) : undefined;
  }

  /** Why `runId` can't be undone now, in plain words, or undefined when it can. */
  sleepUndoBlock(runId: string): string | undefined {
    return this.undoPlan(runId).block;
  }

  /**
   * Takes a night back: each line, page and WAKE it changed is put back as it was before (one it made goes), the
   * journal entries it wrote go, and its items are dismissed. The run becomes skipped as `undone`, so the next sleep
   * covers its time again. Throws with the reason when it can't.
   */
  undoSleepRun(runId: string, author: Author): { removed: string[]; restored: string[] } {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a person undoes a night");
    const plan = this.undoPlan(runId);
    if (plan.block) throw new Error(plan.block);
    const removed: string[] = [], restored: string[] = [];
    this.tx(() => {
      // Lines before pages: a line goes back onto its page before an emptied page is weighed.
      const ids = Object.keys(plan.undo).sort((a, b) => Number(kindOf(b) === "line") - Number(kindOf(a) === "line"));
      for (const id of ids.filter((i) => kindOf(i) === "page" && plan.undo[i])) this.putBack(id, plan.undo[id] as Record<string, unknown>);
      for (const id of ids) {
        const was = plan.undo[id];
        if (was) { if (kindOf(id) !== "page") this.putBack(id, was as Record<string, unknown>); restored.push(id); continue; }
        if (kindOf(id) === "line") this.dropLine(id);
        else if (kindOf(id) === "wake") { this.db.prepare("DELETE FROM wake").run(); this.db.prepare("DELETE FROM revisions WHERE item = 'wake'").run(); }
        removed.push(id);
      }
      for (const id of ids.filter((i) => kindOf(i) === "page" && !plan.undo[i])) {
        if (this.db.prepare("SELECT 1 FROM lines WHERE page = ?").get(id.slice(2))) continue;
        this.forgetPage(id, true);
      }
      // A line is indexed with its page's title: every line of a page put back is indexed again under the title it has now.
      for (const id of ids.filter((i) => kindOf(i) === "page" && plan.undo[i])) {
        const page = this.db.prepare("SELECT title FROM pages WHERE slug = ?").get(id.slice(2)) as { title: string } | undefined;
        if (page) for (const l of this.linesOf(id.slice(2))) this.indexLine(l.id, l.text, page.title);
      }
      const run = this.getSleepRun(runId)!;
      for (const { id } of this.db.prepare("SELECT id FROM journal WHERE created_at >= ? AND created_at <= ?").all(run.startedAt, run.finishedAt) as { id: string }[]) {
        this.forgetJournal([id], true);
        removed.push(id);
      }
      this.db.prepare("UPDATE sleep_items SET dismissed = 1 WHERE run = ?").run(runId);
      this.db.prepare("UPDATE sleep_runs SET status = 'skipped', skip_reason = 'undone', undo = NULL WHERE id = ?").run(runId);
    });
    return { removed, restored };
  }

  /** What undoing `runId` would put back, and why it can't be, if it can't. */
  private undoPlan(runId: string): { block?: string; undo: Record<string, unknown> } {
    const run = this.db.prepare("SELECT * FROM sleep_runs WHERE id = ?").get(runId) as (SleepRunRow & { undo: string | null }) | undefined;
    if (!run) return { block: "There's no such night.", undo: {} };
    if (this.undoableRun()?.id !== runId) return { block: run.status === "running" ? "Sleep is still running." : "Only the newest night can be undone.", undo: {} };
    if (run.undo === null) return { block: "Memory was deleted after that night, so it can't be undone.", undo: {} };
    // The runs before it may be pruned, so undoing it could leave no watermark and the next sleep would cover everything.
    if (run.started_at < sleepHistoryCutoff()) return { block: `That night is more than ${SLEEP_HISTORY_DAYS} days old.`, undo: {} };
    const undo = json<Record<string, unknown>>(run.undo);
    for (const id of Object.keys(undo)) {
      // A page's own time moves with its lines, so its title and summary are judged by its newest revision: one is
      // written only when they change (`editPage`).
      const at = kindOf(id) === "line" ? this.db.prepare("SELECT updated_at AS at FROM lines WHERE id = ?").get(id)
        : kindOf(id) === "page" ? this.db.prepare("SELECT max(created_at) AS at FROM revisions WHERE item = ?").get(id)
          : this.db.prepare("SELECT updated_at AS at FROM wake").get();
      const changed = (at as { at: string | null } | undefined)?.at;
      // Someone may also have changed it while the night still ran: a revision since the night first touched it that isn't sleep's.
      const was = undo[id] as { rev?: number; page?: string } | null;
      const theirs = this.db.prepare("SELECT 1 FROM revisions WHERE item = ? AND id > ? AND author != 'sleep'").get(id, was?.rev ?? 0);
      const after = !!changed && !!run.finished_at && changed > run.finished_at;
      if (after || theirs) return { block: `${id} changed ${after ? "after that night" : "while sleep was running"}: restore it from its History instead.`, undo };
      // A line saved during the night on a page the night made, then moved off it: the undo has no page to put it back on.
      if (was?.page && !undo[`p:${was.page}`] && !this.load(`p:${was.page}`)) return { block: `${id} was on a page that is gone, so that night can't be undone.`, undo };
    }
    return { undo };
  }

  /** An undone night: a line, page or WAKE holds what it held before, with no new revision. */
  private putBack(id: string, was: Record<string, unknown>): void {
    const kind = kindOf(id);
    this.db.prepare("DELETE FROM folded WHERE id = ?").run(id);
    const { rev, revisions } = was as { rev?: number; revisions?: RevisionRow[] };
    this.db.prepare("DELETE FROM revisions WHERE item = ? AND id > ?").run(id, rev ?? 0);
    for (const r of revisions ?? []) this.db.prepare("INSERT OR IGNORE INTO revisions (id, item, body, author, created_at) VALUES (@id, @item, @body, @author, @created_at)").run(r);
    const cite = (sources: string[]) => { for (const dst of sources) this.db.prepare("INSERT OR IGNORE INTO citations (src, dst) VALUES (?, ?)").run(id, dst); };
    if (kind === "line") {
      const r = was as unknown as LineRow & { sources: string[] };
      this.db.prepare(`INSERT INTO lines (id, page, pos, text, origin, author, user, created_at, updated_at) VALUES (@id, @page, @pos, @text, @origin, @author, @user, @created_at, @updated_at)
        ON CONFLICT (id) DO UPDATE SET page = @page, pos = @pos, text = @text, origin = @origin, author = @author, user = @user, updated_at = @updated_at`).run(r);
      this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
      cite(r.sources);
      const title = (this.db.prepare("SELECT title FROM pages WHERE slug = ?").get(r.page) as { title: string }).title;
      this.indexLine(id, r.text, title);
    } else if (kind === "page") {
      const r = was as unknown as PageRow & { sources?: string[] };
      // The project it came out of (`formerProjects`), which went with an emptied page.
      cite(r.sources ?? []);
      this.db.prepare(`INSERT INTO pages (slug, project, title, summary, origin, author, user, instructions, created_at, updated_at)
        VALUES (@slug, @project, @title, @summary, @origin, @author, @user, @instructions, @created_at, @updated_at)
        ON CONFLICT (slug) DO UPDATE SET title = @title, summary = @summary, updated_at = @updated_at`).run({ ...r, instructions: r.instructions ?? null });
    } else {
      const r = was as { text: string; updated_at: string };
      this.db.prepare("INSERT INTO wake (id, text, updated_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at").run(r.text, r.updated_at);
    }
  }

  // Renamed files

  /**
   * Sleep's first step (docs/sleep.md, "Renamed files"): the lines that cite a thread with a
   * waiting rename (by one of its messages or the thread itself) get its new paths, oldest rename first, as an edit by
   * sleep, so the old text stays a revision. A grant's rename reaches every one. A user's own lines follow too: the
   * user renamed the file, or approved it (decided 2026-11-01). The renames are cleared. Returns the memories changed.
   */
  applyRenames(): string[] {
    const rows = this.db.prepare("SELECT id, thread, swaps FROM renames ORDER BY id").all() as { id: number; thread: string | null; swaps: string }[];
    if (!rows.length) return [];
    const threadOf = (dst: string): string | undefined => {
      if (dst.startsWith("t:")) return dst.slice(2);
      if (dst.startsWith("e:") && dst.includes("#")) return dst.slice(2, dst.lastIndexOf("#"));
      return undefined;
    };
    const renamed = new Set(rows.flatMap((r) => (r.thread === null ? [] : [r.thread])));
    const grant = rows.some((r) => r.thread === null);
    const cites = new Map<string, Set<string>>();
    for (const c of this.db.prepare("SELECT src, dst FROM citations").all() as { src: string; dst: string }[]) {
      const t = threadOf(c.dst);
      if (!t || !renamed.has(t)) continue;
      cites.set(c.src, (cites.get(c.src) ?? new Set()).add(t));
    }
    // Only the lines a rename reaches: every line for a grant's file, else those citing a renamed thread.
    const items = grant
      ? this.db.prepare("SELECT id, page, text FROM lines").all() as { id: string; page: string; text: string }[]
      : [...cites.keys()].flatMap((id) => (this.db.prepare("SELECT id, page, text FROM lines WHERE id = ?").all(id) as { id: string; page: string; text: string }[]));
    // One rewriter for each set of renames, however many lines share it.
    const rewriters = new Map<string, { renames: Respelling[][]; apply: (s: string) => string }>();
    const changed: string[] = [];
    this.tx(() => {
      for (const { id, page, text } of items) {
        const mine = cites.get(id) ?? new Set<string>();
        const reach = rows.filter((r) => r.thread === null || mine.has(r.thread));
        if (!reach.length) continue;
        const key = reach.map((r) => r.id).join(",");
        let w = rewriters.get(key);
        if (!w) {
          const renames = reach.map((r) => JSON.parse(r.swaps) as Respelling[]);
          w = { renames, apply: respeller(renames) };
          rewriters.set(key, w);
        }
        const next = w.apply(text);
        if (next === text) continue;
        const at = now();
        this.respell(id, next, w.renames, at);
        this.touchPage(`p:${page}`, at);
        changed.push(id);
      }
      this.db.prepare("DELETE FROM renames WHERE id <= ?").run(rows.at(-1)!.id);
    });
    return changed;
  }

  // Internals

  private newSleepId(prefix: "s" | "i", table: "sleep_runs" | "sleep_items"): string {
    let id: string;
    do id = `${prefix}:${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;
    while (this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id));
    return id;
  }

  /** A page's row, or a throw. */
  private mustPage(id: string): { slug: string; project?: string; title: string; summary: string; user: boolean; instructions?: string } {
    const r = kindOf(id) === "page" ? this.db.prepare("SELECT * FROM pages WHERE slug = ?").get(id.slice(2)) as PageRow | undefined : undefined;
    if (!r) throw new Error(`no page ${id}: pick one from the page index, or make a new one`);
    return { slug: r.slug, ...(r.project ? { project: r.project } : {}), title: r.title, summary: r.summary, user: r.user === 1, ...(r.instructions ? { instructions: r.instructions } : {}) };
  }

  /** Stored form: secrets removed, `{user}` as a token; existing tokens are kept as they are. */
  private storedText(text: string): string {
    return toStored(removeSecrets(text), this.c.owner);
  }

  private touchPage(page: string, at: string): void {
    this.db.prepare("UPDATE pages SET updated_at = ? WHERE slug = ?").run(at, page.slice(2));
  }

  /** Refuses a page past its cap, saying what to do instead. Nothing is ever cut to fit. */
  private checkPage(page: string): void {
    const size = pageText(this.linesOf(page.slice(2))).length;
    const about = page === ABOUT_USER;
    const cap = about ? MEMORY_CAPS.about : MEMORY_CAPS.page;
    if (size <= cap) return;
    throw new Error(`${page} would hold ${size} characters, over its ${cap}. ${about
      ? "Fold lines about the user that say much the same into one, or shorten them, then try again"
      : "Fold lines that say much the same into one, shorten some, or put this on a new page for a narrower subject"}`);
  }

  /** The sizes of the page indexes a page of `project` is in: the one outside projects lists a project's main page too. */
  private indexSizes(project: string | null): number[] {
    return (project === null ? [null] : [project, null]).map((area) => this.indexText([area]).length);
  }

  /**
   * Refuses a write that makes a page index grow past MEMORY_CAPS.index. One already past it (a deleted project's pages
   * joined it) takes any write that doesn't make it longer, so it can be brought back under.
   */
  private checkIndex(project: string | null, before: number[]): void {
    const size = this.indexSizes(project).find((s, i) => s > MEMORY_CAPS.index && s > before[i]!);
    if (size !== undefined) throw new Error(`the page index would hold ${size} characters, over its ${MEMORY_CAPS.index}: shorten page summaries, or put this on a page that exists`);
  }

  private newLineId(): string {
    let id: string;
    do id = `l:${randomBytes(4).toString("hex")}`;
    while (this.db.prepare("SELECT 1 FROM lines WHERE id = ?").get(id) || this.db.prepare("SELECT 1 FROM tombstones WHERE id = ?").get(id));
    return id;
  }

  private newJournalId(): string {
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    let id: string;
    do id = `j:${day}-${randomBytes(4).toString("hex")}`;
    while (this.db.prepare("SELECT 1 FROM journal WHERE id = ?").get(id));
    return id;
  }

  /**
   * Records a new version: a revision and, for a line, its citations and search row. A journal entry gets neither:
   * the dream is for the user to read, and no search or recall reaches it (docs/sleep.md, "Dream").
   */
  private written(id: string, body: Body, author: Author, at: string, renamed?: Respelling[][]): void {
    this.db.prepare("INSERT INTO revisions (item, body, author, created_at) VALUES (?, ?, ?, ?)").run(id, JSON.stringify(renamed ? { ...body, renamed } : body), author, at);
    if (kindOf(id) !== "line") return;
    this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
    const cite = this.db.prepare("INSERT OR IGNORE INTO citations (src, dst) VALUES (?, ?)");
    for (const dst of [...(body.sources ?? []), ...citationsIn(body.text, this.pool)]) if (dst !== id) cite.run(id, dst);
    const page = (this.db.prepare("SELECT p.title FROM lines l JOIN pages p ON p.slug = l.page WHERE l.id = ?").get(id) as { title: string }).title;
    this.indexLine(id, body.text, page);
  }

  private indexEntryText(id: string, text: string): void {
    this.indexRow(id, "entry", indexText(text));
  }

  /** A line's search row, with its page's title, so a search for the subject finds it. */
  private indexLine(id: string, text: string, title: string): void {
    this.indexRow(id, "line", indexText(`${title}: ${text}`));
  }

  /** An item's row in its index, in place of any it had; a vector it had goes, so the embedder makes one from the new text. */
  private indexRow(id: string, kind: Indexed, text: string): void {
    this.unindex([id]);
    const row = this.db.prepare(`INSERT INTO ${FTS[kind]} (id, text) VALUES (?, ?)`).run(id, text).lastInsertRowid;
    this.db.prepare("INSERT INTO search_rows (id, kind, row) VALUES (?, ?, ?)").run(id, kind, row);
    this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
  }

  /** Takes items out of the search indexes, each by its row: a point delete, whose words secure-delete removes at once. */
  private unindex(ids: readonly string[]): void {
    const find = this.db.prepare("SELECT kind, row FROM search_rows WHERE id = ?");
    for (const id of ids) {
      const r = find.get(id) as { kind: Indexed; row: number } | undefined;
      if (!r) continue;
      this.db.prepare(`DELETE FROM ${FTS[r.kind]} WHERE rowid = ?`).run(r.row);
      this.db.prepare("DELETE FROM search_rows WHERE id = ?").run(id);
    }
  }

  /**
   * Before a sleep run first changes a line, a page or WAKE, what it was (null: it didn't exist), so Undo can put it
   * back. Nothing without a run.
   */
  private snapshot(run: string | undefined, id: string, dropped = false): void {
    if (!run) return;
    const row = this.db.prepare("SELECT undo FROM sleep_runs WHERE id = ?").get(run) as { undo: string | null } | undefined;
    if (!row?.undo) return;
    const undo = json<Record<string, { rev: number; revisions?: RevisionRow[] } | null>>(row.undo);
    const had = undo[id];
    if (had === null || (had && (!dropped || had.revisions))) return;
    const history = (upTo: number) => this.db.prepare("SELECT * FROM revisions WHERE item = ? AND id <= ? ORDER BY id").all(id, upTo) as RevisionRow[];
    if (had) {
      // Changed earlier in the night, and dropped now.
      had.revisions = history(had.rev);
      this.db.prepare("UPDATE sleep_runs SET undo = ? WHERE id = ?").run(JSON.stringify(undo), run);
      return;
    }
    const kind = kindOf(id);
    const was = kind === "line" ? this.db.prepare("SELECT * FROM lines WHERE id = ?").get(id) ?? null
      : kind === "page" ? this.db.prepare("SELECT * FROM pages WHERE slug = ?").get(id.slice(2)) ?? null
        : this.db.prepare("SELECT * FROM wake WHERE id = 1").get() ?? null;
    // `rev`: its newest revision then, so the night's own go with the undo. A line the night folds away, or a page it
    // empties, loses its history with it, so that is kept whole.
    const rev = (this.db.prepare("SELECT max(id) AS n FROM revisions WHERE item = ?").get(id) as { n: number | null }).n ?? 0;
    undo[id] = !was ? null : {
      ...(was as object), rev,
      ...(kind !== "wake" ? { sources: this.cameFrom(id) } : {}),
      ...(dropped ? { revisions: history(rev) } : {}),
    };
    this.db.prepare("UPDATE sleep_runs SET undo = ? WHERE id = ?").run(JSON.stringify(undo), run);
  }

  /** The renamed-files step's respelling of one line, as an edit by sleep, so the old text stays a revision. */
  private respell(id: string, text: string, renames: Respelling[][], at: string): void {
    this.db.prepare("UPDATE lines SET text = ?, updated_at = ? WHERE id = ?").run(text, at, id);
    this.written(id, { text, sources: this.cameFrom(id).filter((c) => /^e:/.test(c)) }, "sleep", at, renames);
  }

  // Recall counts (docs/memory.md, "Recall counts")

  /**
   * Counts each line or page in `ids` once more for this hour, by how the agent reached it; other kinds are left out, and
   * rows older than 31 days go. IDs and numbers only: never a query or a memory's text.
   */
  countRecalls(ids: readonly string[], how: RecallHow, at = now()): void {
    const keep = [...new Set(ids)].filter((id) => { const k = kindOf(id.replace(/^(general|private)\//, "")); return k === "line" || k === "page"; });
    if (!keep.length) return;
    const hour = at.slice(0, 13);
    const add = this.db.prepare(`INSERT INTO recalls (id, hour, ${how}) VALUES (?, ?, 1) ON CONFLICT (id, hour) DO UPDATE SET ${how} = ${how} + 1`);
    this.db.transaction(() => {
      for (const id of keep) add.run(id, hour);
      this.db.prepare("DELETE FROM recalls WHERE hour < ?").run(new Date(Date.parse(at) - RECALL_DAYS * 86_400_000).toISOString().slice(0, 13));
    })();
  }

  // Vectors (docs/memory.md, "Recall by meaning")

  /**
   * Indexed items with no vector from `model`: a message by its spoken words (a tool result or a message with none is
   * listed with empty text, to be marked skipped), a line by its indexed text. The entries of `excludeThreads`
   * (local-only threads, when the model is a cloud one), the lines citing them and every line on a page of one that is or
   * was a project are left out, as are sleep's threads, which recall never shows. `seen` and `row` are the index's text and row as read, for putVectors to check
   * the item hasn't changed meanwhile.
   */
  unembedded(model: string, limit: number, excludeThreads: string[] = [], ids?: string[]): { id: string; kind: Kind; text: string; seen: string; row: number }[] {
    // Build the excluded sets once. A cloud index can pass the same local-only rows on every batch.
    // Entry ids are e:<thread>#<n>. Pages kept after deleting a project cite t:<thread>.
    const blocked = excludeThreads.length ? `WITH excluded(id) AS MATERIALIZED (SELECT value FROM json_each(@threads)),
      excluded_pages(slug) AS (
        SELECT slug FROM pages WHERE project IN excluded
        UNION ALL SELECT substr(src, 3) FROM citations WHERE src GLOB 'p:*' AND dst IN (SELECT 't:' || id FROM excluded)
      )` : "";
    const filter = excludeThreads.length ? `
      AND NOT (m.kind = 'entry' AND substr(m.id, 3, instr(m.id, '#') - 3) IN excluded)
      AND NOT (m.kind = 'line' AND (
        EXISTS (SELECT 1 FROM citations c WHERE c.src = m.id AND
          ((c.dst GLOB 'e:*' AND substr(c.dst, 3, instr(c.dst, '#') - 3) IN excluded)
          OR (c.dst GLOB 't:*' AND substr(c.dst, 3) IN excluded)))
        OR EXISTS (SELECT 1 FROM lines l WHERE l.id = m.id AND l.page IN excluded_pages)))` : "";
    // Three ranges use the model index. A retry checks just the original ids, even if the queue moved.
    const rows = this.db.prepare(`${blocked} SELECT m.id, m.kind, m.row FROM search_rows m
      WHERE (m.model IS NULL OR m.model < @model OR m.model > @model)
      ${ids ? "AND m.id IN (SELECT value FROM json_each(@ids))" : ""}${filter} LIMIT @limit`)
      .all({ model, limit, ...(excludeThreads.length ? { threads: JSON.stringify(excludeThreads) } : {}), ...(ids ? { ids: JSON.stringify(ids) } : {}) }) as { id: string; kind: Indexed; row: number }[];
    return rows.map((r) => {
      const seen = (this.db.prepare(`SELECT text FROM ${FTS[r.kind]} WHERE rowid = ?`).get(r.row) as { text: string }).text;
      if (r.kind !== "entry") return { id: r.id, kind: r.kind, text: unspaced(seen).slice(0, EMBED_CHARS), seen, row: r.row };
      const [entry] = this.entryWindow(r.id, 0);
      const said = entry && ENTRY_ORIGIN[entry.role] ? this.saidText(r.id) : "";
      return { id: r.id, kind: r.kind, text: said.trim().slice(0, EMBED_CHARS), seen, row: r.row };
    });
  }

  /** Puts back in `unembedded`'s list each item marked as embedded whose vector isn't there. Reads every row: once per start. */
  requeueLostVectors(): void {
    this.db.prepare("UPDATE search_rows SET model = NULL WHERE model IS NOT NULL AND id NOT IN (SELECT id FROM vectors)").run();
  }

  /**
   * Stores vectors from `model`, dropping any other model's: one model, one index. A row with no vector marks an item
   * the model skips: one with nothing to embed, or, `refused`, one whose text the model refused. A row carrying `seen` and `row` (unembedded's) is stored only if the index still holds that text
   * there: an item deleted or rewritten while the model worked gets no vector, so none outlives its memory or describes
   * old words. The row makes it a point lookup; the id and text keep it right when FTS5 gives a freed row number again.
   */
  putVectors(model: string, rows: { id: string; kind: Kind; vec?: Float32Array; refused?: boolean; seen?: string; row?: number }[]): void {
    const put = this.db.prepare("INSERT OR REPLACE INTO vectors (id, kind, model, vec, refused) VALUES (?, ?, ?, ?, ?)");
    const done = this.db.prepare("UPDATE search_rows SET model = ? WHERE id = ?");
    const current = (r: { id: string; kind: Kind; seen: string; row?: number }) => (r.kind === "line" || r.kind === "entry")
      && !!this.db.prepare(`SELECT 1 FROM search_rows m JOIN ${FTS[r.kind]} s ON s.rowid = m.row WHERE m.id = ? AND m.row = ? AND s.id = m.id AND s.text = ?`).get(r.id, r.row ?? -1, r.seen);
    this.db.transaction(() => {
      // By two ranges, which use the model index, where `!=` reads every vector's pages.
      // Another model's rows go, and `search_rows` stops naming it: were the pool to go back to it, they'd be made again.
      this.db.prepare("DELETE FROM vectors WHERE model < @model OR model > @model").run({ model });
      this.db.prepare("UPDATE search_rows SET model = NULL WHERE model < @model OR model > @model").run({ model });
      for (const r of rows) {
        if (r.seen !== undefined && !current({ ...r, seen: r.seen })) continue;
        put.run(r.id, r.kind, model, r.vec ? Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength) : null, r.refused ? 1 : 0);
        done.run(model, r.id);
      }
    })();
  }

  /**
   * How many indexed items `model` has been through (a vector, or marked skipped), how many it refused of those, and
   * how many are left, over what the embedder embeds: sleep's threads, which recall never shows, don't count. A
   * local-only thread waiting for a local model counts as left.
   */
  vectorCount(model: string): { done: number; refused: number; left: number } {
    const { done, refused } = this.db.prepare("SELECT count(*) AS done, coalesce(sum(refused), 0) AS refused FROM vectors WHERE model = ?").get(model) as { done: number; refused: number };
    const total = (this.db.prepare("SELECT count(*) AS n FROM search_rows").get() as { n: number }).n;
    return { done, refused, left: Math.max(0, total - done) };
  }

  private checkAuthor(author: Author): void {
    const ok = this.c.mode === "owner" ? author === `user:${this.c.owner}` : author === "lyrica" || author === "sleep";
    if (!ok) throw new Error(`${author} can't write through a ${this.c.mode} view`);
  }

  private mustThread(id: string): Thread {
    const thread = this.getThread(id);
    if (!thread) throw new Error(`no such thread: ${id}`);
    return thread;
  }

  /** Runs `fn` in one transaction: all of what it writes here, or none. */
  atomic<T>(fn: () => T): T {
    return this.tx(fn);
  }

  private tx<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : this.db.transaction(fn)();
  }
}

const originOf = (author: Author): Origin => (author.startsWith("user:") ? "user" : (author as Origin));

interface ThreadRow { id: string; interface: Interface; parent: string | null; subagent?: number; child?: number; project?: number; title: string | null; hidden: number; unlogged: number; created_at: string }
interface EntryRow { thread: string; n: number; role: string; text: string; unlogged: number; orig: string | null; created_at: string }
interface LineRow { id: string; page: string; pos: number; text: string; origin: string; author: string; user: number; created_at: string; updated_at: string }
interface PageRow { slug: string; project: string | null; title: string; summary: string; instructions?: string | null; origin: string; author: string; user: number; created_at: string; updated_at: string }
interface SleepRunRow { id: string; reason: string; status: string; skip_reason: string | null; until: string; phases: string; started_at: string; finished_at: string | null }
interface ItemRow { id: string; run: string; kind: string; text: string; source: string | null; thread: string | null; project: string | null; dismissed: number; created_at: string }
interface RevisionRow { id: number; item: string; body: string; author: string; created_at: string }
interface WatchRow { id: number; thread: string; repo: string; kind: ForgeKind; host: string; account: string; number: number; head: string | null; head_since: string; notified_heads: string; seen_reviews: string; webhook_at: string | null; created_at: string }

function toThread(r: ThreadRow): Thread {
  return {
    id: r.id, interface: r.interface, parent: r.parent ?? undefined, subagent: r.subagent === 1, child: r.child === 1,
    project: r.project === 1, title: r.title ?? undefined,
    hidden: r.hidden === 1, unlogged: r.unlogged === 1, createdAt: r.created_at,
  };
}

function toRun(r: SleepRunRow): SleepRunRecord {
  return {
    id: r.id, reason: r.reason as SleepRunRecord["reason"], status: r.status as SleepStatus, ...(r.skip_reason ? { skipReason: r.skip_reason as SkipReason } : {}),
    until: r.until, phases: json(r.phases), startedAt: r.started_at, ...(r.finished_at ? { finishedAt: r.finished_at } : {}),
  };
}

function toItem(r: ItemRow): SleepItem {
  return {
    id: r.id, run: r.run, kind: r.kind as SleepItem["kind"], text: r.text, ...(r.source ? { source: r.source } : {}),
    ...(r.thread ? { thread: r.thread } : {}), ...(r.project ? { project: r.project } : {}), dismissed: r.dismissed === 1, createdAt: r.created_at,
  };
}

function parseReactions(raw: string | null): Reaction[] {
  if (!raw) return [];
  const v = json(raw);
  return Array.isArray(v) ? (v as Reaction[]).filter((r) => typeof r.emoji === "string" && Array.isArray(r.by)).map((r) => ({ emoji: r.emoji, by: [...r.by] })) : [];
}

function toEntry(r: EntryRow): StoredEntry {
  return { id: r.orig ?? entryId(r.thread, r.n), role: r.role, text: r.text, unlogged: r.unlogged === 1, createdAt: r.created_at };
}

function toWatch(r: WatchRow): Watch {
  return {
    id: r.id, thread: r.thread, repo: r.repo, kind: r.kind, host: r.host, account: r.account, number: r.number,
    head: r.head, headSince: r.head_since, notifiedHeads: json<string[]>(r.notified_heads), seenReviews: json<string[]>(r.seen_reviews),
    ...(r.webhook_at ? { webhookAt: r.webhook_at } : {}), createdAt: r.created_at,
  };
}

/** The page about the user: every conversation outside projects reads it whole, so it has a cap of its own (MEMORY_CAPS.about). */
export const ABOUT_USER = "p:about-user";

/** A page's lines as one text, one line each: what a reader sees, and what a page's cap counts. */
export const pageText = (lines: readonly { text: string }[]) => lines.map((l) => `- ${l.text}`).join("\n");

/** A slug from a title: lowercase letters and digits, the rest as '-'. Empty when the title has neither. */
function slugOf(title: string): string {
  let out = "";
  for (const ch of title.toLowerCase().slice(0, 80)) out += /[a-z0-9]/.test(ch) ? ch : out.endsWith("-") || !out ? "" : "-";
  while (out.endsWith("-")) out = out.slice(0, -1);
  return out.slice(0, 48);
}

/** The SQL test for a page's project being in `areas`. */
function areaSql(areas: Areas): { sql: string; params: Record<string, string> } {
  const projects = areas.filter((a): a is string => a !== null);
  return {
    sql: `(${areas.includes(null) ? "project IS NULL OR " : ""}project IN (SELECT value FROM json_each(@areas)))`,
    params: { areas: JSON.stringify(projects) },
  };
}
