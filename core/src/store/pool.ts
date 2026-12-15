import { removeSecrets } from "../secrets.ts";
import { pathRewriter, rewriteStrings, workspacePaths, type Respelling } from "../workspace/renames.ts";
import { SkillLibrary } from "../skills.ts";
import { CommandOutputs } from "./outputs.ts";
import { ArtifactLibrary } from "./artifacts.ts";
import { exactScores, nearestInMemory } from "./vector-cache.ts";
import { randomBytes } from "node:crypto";
import { checkRoutineMetadata, nextRun, parseSchedule, type RoutineMetadata, type RoutineMetadataEdit, type Schedule } from "../routines.ts";
import type { ForgeKind, ForgeWatchState } from "../forge/types.ts";
import type { Db } from "../db.ts";
import { render, toStored, type UserId } from "../mentions.ts";
import type { Profile } from "../profile.ts";
import type { Interface, Pool } from "../types.ts";
import { askOfCall, checkCodeTaskLengths, isQuestionCall, type Ask, FROM_PARENT, ROUTINE, WAKEUP, WATCHING, type ThreadStep } from "../threads.ts";
import { citationsIn, ftsQuery, holdsEnough, indexText, kindOf, queryTerms, queryWords, searchWords, snippet, stripCitations, withoutWords, type Kind } from "./refs.ts";

/** A user-role entry lyricad wrote: a message from another of her threads (a parent's or sibling's), a watch, a wake-up or a routine. Hers, not the person's. */
const isMarked = (text: string) => [FROM_PARENT, WATCHING, WAKEUP, ROUTINE].some((m) => m.test(text));

/** Who made a change. Thread views write as `lyrica` or `sleep`; the owner view as `user:<id>`. */
export type Author = "lyrica" | "sleep" | `user:${string}`;
export type Origin = "lyrica" | "sleep" | "user";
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
  /** A project's goal, in the user's words. */
  goal?: string;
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
export const MEMORY_TOOLS: ReadonlySet<string> = new Set(["remember", "recall", "read_memory", "write_page", "write_journal", "write_wake", "raise", "propose_persona"]);

interface Part { type: string; text?: string; name?: string; toolName?: string }

/** A Pi entry's place in its session's tree. */
interface PiLink { id?: string; parentId?: string | null }

/** A Pi entry with another parent; one without a parent field is left as it is. */
function relink(data: unknown, parentId: string | null): unknown {
  return data && typeof data === "object" && "parentId" in data && (data as PiLink).parentId !== parentId ? { ...data, parentId } : data;
}

/**
 * A Pi entry as the conversation alone, for a share (DESIGN.md, "Share
 * with": none of the sender's memory goes): user messages, her text and her
 * other tools' calls and results. Her per-turn context, memory tool calls
 * and results, and thinking are left out, and citations are stripped from
 * her text. `undefined` when nothing of the entry travels.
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
 * What she said in an assistant entry, without her tool calls (stored as `name({...})` in its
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
/** `source` "forge": a CI or review wake (forge-watch.ts), outside her own wake-up limits; none for hers and routines'. */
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

export interface NoteInput {
  text: string;
  about?: string[];
  /** Notes this one corrects. They stay, but drop out of automatic recall. */
  supersedes?: string[];
  /** The entry it came from; cited inline unless the text already cites it. */
  source?: string;
}

export interface PageInput {
  slug: string;
  title: string;
  summary: string;
  text: string;
  folders?: string[];
}

/** The editable fields of a memory. One version of it is a revision. */
export interface Body {
  text: string;
  title?: string;
  summary?: string;
  folders?: string[];
  about?: string[];
  /** A page's instructions, kept apart from its text. Only the user changes them, and Lyrica through setProjectInstructions. */
  instructions?: string;
}

export interface Item extends Body {
  id: string;
  kind: Kind;
  origin?: Origin;
  author?: string;
  supersededBy?: string;
  archived?: boolean;
  flagged?: boolean;
  createdAt: string;
  updatedAt: string;
}

/** Who wrote an entry: the user or her. Tool results have no speaker. */
const ENTRY_ORIGIN: Record<string, Origin | undefined> = { user: "user", assistant: "lyrica" };

/** How she reached a memory: automatic recall brought it into a turn, a `recall` search found it, or `read_memory` opened it. */
export type RecallHow = "recalled" | "searched" | "opened";
/** One memory's recall counts for one hour (`2026-11-11T06`, UTC). */
export interface RecallCount { id: string; hour: string; recalled: number; searched: number; opened: number }
/** Days of recall counts a pool keeps. */
export const RECALL_DAYS = 31;

export interface Hit {
  id: string;
  kind: Kind;
  snippet: string;
  /** Higher is better (negated BM25). */
  score: number;
  origin?: Origin;
  author?: string;
  supersededBy?: string;
  /** When it was said (an entry) or last changed (a memory). */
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

export interface SearchOptions {
  kinds?: Kind[];
  limit?: number;
  /** Leave out superseded notes (automatic recall does). */
  current?: boolean;
  /** Leave out entries of this thread (already in context). */
  excludeThread?: string;
  /** With `excludeThread`: keep its entries numbered below this, which a compaction took out of context. */
  keepBefore?: number;
  /** The thread searching. In a project, what belongs to it (notes citing its threads, its page, its threads' entries) ranks higher. */
  fromThread?: string;
  /** Keep only project items (fromThread) or notes with this whole about tag. Empty project membership matches nothing. */
  only?: { project?: boolean; about?: string };
  includeArchived?: boolean;
  /** Words left out of the query: automatic recall leaves out her name, which nearly everything mentions. */
  skip?: string[];
  /**
   * A hit holds at least this many of the query's words, when the query has more than this many,
   * and enough of its uncommon ones (`COMMON_SHARE`): a query of only common words finds nothing.
   */
  minWords?: number;
  /** Only what was said: no tool results, and a message matches on its text, not its tool calls (automatic recall). */
  said?: boolean;
  /**
   * Leave out the user's own messages of at most this many characters that aren't questions (automatic recall). A short
   * one ("Continue", "Your job was accidentally killed.") is a direction about its own thread: recalled into another,
   * it reads as one there. What lasts in it reaches memory as sleep's notes; a question opens its own topic.
   */
  shortUser?: number;
  /** The query's vector from `model`: hits by meaning join the keyword hits by rank fusion (docs/memory.md, "Recall by meaning"). */
  vector?: { model: string; values: Float32Array };
  /** Each hit carries its whole text (`Hit.text`), for a reranker to read. */
  text?: boolean;
  /**
   * A note a current page cites comes up as that page, once, at the note's rank, so recall brings her consolidated
   * understanding rather than its pieces (docs/memory.md, "Pages before notes"). Automatic recall and `recall` set it.
   */
  pages?: boolean;
  /** With `pages`: a page the searching thread must not see, which a note doesn't come up as. */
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
/** `undone`: a person took the night back (`undoSleepRun`), so it counts as a skip. */
export type SkipReason = "no-key" | "endpoint-down" | "no-activity" | "plan-limit" | "undone";
export type SleepPhase = "consolidate" | "dream" | "wake";
/** The limit a sleep phase stopped at. */
export type SleepLimit = "turns" | "tokens" | "time";

export interface SleepRunRecord {
  id: string;
  reason: "scheduled" | "manual";
  status: SleepStatus;
  skipReason?: SkipReason;
  /** Entries written before this are what the run covers. */
  until: string;
  /** Each phase's thread, whether it finished, and the limit it stopped at, if one. */
  phases: Partial<Record<SleepPhase, { thread: string; done: boolean; limit?: SleepLimit }>>;
  startedAt: string;
  finishedAt?: string;
}

/** Something she'd like to raise after a night. Never in any thread's context but the one started from it. */
export interface SleepItem {
  id: string;
  run: string;
  kind: "thought" | "question" | "persona";
  text: string;
  /** What it came from: a journal entry, a page, a note, or `proposal:<id>`. */
  source?: string;
  /** The chat started from it. */
  thread?: string;
  dismissed: boolean;
  createdAt: string;
}

/** What a sleep run has to work with: everything after the watermark and before the run started. */
export interface SleepMaterial {
  /** Logged threads with new entries (not sleep's own threads, not exported copies), which of them the user pinned, and the project chat of a project's thread. */
  threads: { id: string; title?: string; entries: number; first: string; last: string; pinned?: string[]; project?: string }[];
  /** Current notes written in conversation or by a user. */
  notes: Item[];
  /** Memories a user changed or added. */
  edited: Edited[];
  /** Pages that cited a note since replaced. */
  flagged: string[];
  /** Pages resting on deleted memory: written again from what they still rest on, their old text never shown. */
  deleted: string[];
  /** Groups of current notes that read much the same, found before consolidation; each holds one of tonight's notes. */
  similar?: string[][];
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
/** A revision's body as a memory's: without the renames a respelling revision keeps for userText. */
const revisionBody = (raw: string): Body => { const { renamed: _, theirs: _t, forgot: _f, ...body } = JSON.parse(raw) as Body & { renamed?: unknown; theirs?: unknown; forgot?: unknown }; return body; };
/** Renames applied in order, oldest first, each as one rewriter. */
const respeller = (renames: Respelling[][]) => { const fs = renames.map(pathRewriter); return (s: string) => fs.reduce((t, f) => f(t), s); };
const TOOL_TEXT_LIMIT = 2000;
const GOAL_LIMIT = 2000;
/** The most a person's line for tonight's dream holds. */
export const SLEEP_FOCUS_LIMIT = 300;
/** Days of sleep runs Sleep History keeps (docs/sleep.md, "History"). */
export const SLEEP_HISTORY_DAYS = 90;
const sleepHistoryCutoff = () => new Date(Date.now() - SLEEP_HISTORY_DAYS * 24 * 3600_000).toISOString();
/** Well under the project section's budget, so the notes and threads after them always fit. */
export const INSTRUCTIONS_LIMIT = 4000;
/** How much more a project's own memories weigh in recall from inside that project. A boost, never a filter. */
export const PROJECT_BOOST = 1.5;
/** The most candidates a filtered search scans per query. */
const ONLY_SCAN = 2000;
/** The most of an item's text that is embedded. */
const EMBED_CHARS = 1500;
/** Rank fusion: a hit scores 1 / (RRF_K + rank) from each list it is in; a hit on both lists outranks one on either. */
export const RRF_K = 60;
/** The least cosine similarity a vector hit needs: below it, a nearest neighbour is only the nearest, not related. */
export const VECTOR_FLOOR = 0.5;
/**
 * A word in more than this share of the index (and in more than COMMON_MIN items) is common:
 * it still finds and ranks hits, but doesn't count toward `minWords` ("create", "one", "another").
 */
const COMMON_SHARE = 0.02;
const COMMON_MIN = 20;

/** The slug of a project's page: thread IDs hold '/', which slugs don't. */
export const projectSlug = (projectId: string) => `project-${projectId.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;

/** Read access to one pool database. A private thread view holds general memory only through this. */
export class PoolReader {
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

  protected render(text: string): string {
    const profiles = this.c.profiles();
    return render(text, (id) => profiles.get(id));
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

  /** The page of the project a thread belongs to, `p:project-<id>`, if there is one yet. */
  pageForProject(threadId: string): Item | undefined {
    const project = this.projectOf(threadId);
    return project ? this.get(`p:${projectSlug(project)}`) : undefined;
  }

  /**
   * Current notes that cite the project chat or one of its threads, oldest
   * first, written at or after `since`. Found by citation: a project's notes
   * are never stored apart.
   */
  projectNotes(threadId: string, since?: string): Item[] {
    const threads = this.projectThreads(threadId);
    if (!threads.length) return [];
    const rows = this.db.prepare(`SELECT n.id FROM notes n WHERE n.superseded_by IS NULL AND n.archived = 0 AND n.created_at >= @since
      AND EXISTS (SELECT 1 FROM citations c, json_each(@threads) t WHERE c.src = n.id AND (c.dst = 't:' || t.value OR c.dst LIKE 'e:' || t.value || '#%'))
      ORDER BY n.created_at, n.rowid`).all({ threads: JSON.stringify(threads), since: since ?? "" }) as { id: string }[];
    return rows.map((r) => this.get(r.id)!);
  }

  /** Current notes that cite one of the threads or its messages, oldest first: what a Lyrica file takes with them. */
  notesFrom(threads: string[]): string[] {
    return (this.db.prepare(`SELECT n.id FROM notes n WHERE n.superseded_by IS NULL AND n.archived = 0
      AND EXISTS (SELECT 1 FROM citations c, json_each(@threads) t WHERE c.src = n.id AND (c.dst = 't:' || t.value OR c.dst LIKE 'e:' || t.value || '#%'))
      ORDER BY n.created_at, n.rowid`).all({ threads: JSON.stringify(threads) }) as { id: string }[]).map((r) => r.id);
  }

  /** With `parent`, only that thread's subagents, or with `children` its other daughters (child threads, branches, copies). */
  listThreads(opts: { includeHidden?: boolean; parent?: string; children?: boolean } = {}): Thread[] {
    const where = [opts.includeHidden ? "" : "hidden = 0", opts.parent === undefined ? "" : `parent = @parent AND subagent = ${opts.children ? 0 : 1}`].filter(Boolean);
    const rows = this.db.prepare(`SELECT * FROM threads ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at`)
      .all(opts.parent === undefined ? {} : { parent: opts.parent }) as ThreadRow[];
    return rows.map(toThread);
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
   * Where the turn now running began: the entry after the last one an earlier turn ended with (her reply or a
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

  questions(thread: string): Question[] {
    return (this.db.prepare("SELECT n, asked, closed, answer FROM questions WHERE thread = ? ORDER BY n").all(thread) as { n: number; asked: string; closed: string | null; answer: string | null }[])
      .map(r => ({ n: r.n, asked: r.asked, ...(r.closed ? { closed: r.closed, answer: /^\d+$/.test(r.answer ?? "") ? Number(r.answer) : r.answer as "words" | "withdrawn" } : {}) }));
  }
  openQuestion(thread: string): Question | undefined {
    return this.db.prepare("SELECT n, asked FROM questions WHERE thread = ? AND closed IS NULL").get(thread) as Question | undefined;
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

  /** The latest code task, encrypted with the thread's pool. */
  codeTask(threadId: string): { task: string; done: string; at: string } | undefined {
    return this.db.prepare("SELECT task, done, at FROM code_tasks WHERE thread = ?").get(threadId) as { task: string; done: string; at: string } | undefined;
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

  /** When the user last spoke in this pool, in any thread. */
  lastUserMessage(): Date | undefined {
    const row = this.db.prepare("SELECT max(created_at) AS at FROM entries WHERE role = 'user' AND unlogged = 0 AND text != '' AND text NOT LIKE '[Watching threads]%' AND text NOT LIKE '[Wake-up, set %' AND text NOT LIKE '[Routine, %'").get() as { at: string | null };
    return row.at ? new Date(row.at) : undefined;
  }

  /**
   * Entries around `e:<thread>#<n>`, for reading a past conversation. Entries
   * written unlogged are never shown outside their own thread.
   */
  entryWindow(id: string, radius = 4, fromThread?: string): StoredEntry[] {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    if (!m) return [];
    const [, thread, n] = m as unknown as [string, string, string];
    const own = thread === fromThread;
    const rows = this.db.prepare(`SELECT * FROM entries WHERE thread = ? AND n BETWEEN ? AND ? ${own ? "" : "AND unlogged = 0"} ORDER BY n`)
      .all(thread, Number(n) - radius, Number(n) + radius) as EntryRow[];
    if (rows.some((r) => r.n === Number(n))) return rows.map(toEntry);
    // Rewound away from its thread, but a branch still holds a copy: read it there, leaving out
    // what the branch wrote unlogged (it may have been made unlogged after the copy).
    const copy = this.db.prepare("SELECT thread, n FROM entries WHERE orig = ? AND unlogged = 0 ORDER BY rowid LIMIT 1").get(id) as { thread: string; n: number } | undefined;
    return copy ? this.entryWindow(entryId(copy.thread, copy.n), radius) : rows.map(toEntry);
  }

  /**
   * The message an entry answered: the last logged message before it in its thread, by the user or her, in its own
   * words. A short reply ("Yes, it is completely clean.") means nothing without it.
   */
  answered(id: string): { id: string; role: "user" | "assistant"; text: string } | undefined {
    const m = /^e:(.+)#(\d+)$/.exec(id);
    if (!m) return undefined;
    const rows = this.db.prepare("SELECT n, role FROM entries WHERE thread = ? AND n < ? AND unlogged = 0 AND role IN ('user', 'assistant') ORDER BY n DESC LIMIT 4")
      .all(m[1]!, Number(m[2])) as { n: number; role: "user" | "assistant" }[];
    for (const r of rows) {
      const at = entryId(m[1]!, r.n);
      const text = this.render(this.saidText(at)).trim();
      if (text) return { id: at, role: r.role, text };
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

  // Memories

  /** A note, page, journal entry or WAKE, with mentions rendered (or raw, for an editor). */
  get(id: string, opts: { raw?: boolean } = {}): Item | undefined {
    const item = this.load(id);
    if (!item || opts.raw) return item;
    return { ...item, text: this.render(item.text), title: item.title && this.render(item.title), summary: item.summary && this.render(item.summary), ...(item.instructions ? { instructions: this.render(item.instructions) } : {}) };
  }

  protected load(id: string): Item | undefined {
    switch (kindOf(id)) {
      case "note": {
        const r = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id) as NoteRow | undefined;
        return r && {
          id, kind: "note", text: r.text, about: r.about ? r.about.split(", ") : [], origin: r.origin as Origin, author: r.author,
          supersededBy: r.superseded_by ?? undefined, archived: r.archived === 1, createdAt: r.created_at, updatedAt: r.updated_at,
        };
      }
      case "page": {
        const r = this.db.prepare("SELECT * FROM pages WHERE slug = ?").get(id.slice(2)) as PageRow | undefined;
        return r && {
          id, kind: "page", text: r.text, title: r.title, summary: r.summary, folders: json(r.folders), ...(r.instructions ? { instructions: r.instructions } : {}), origin: r.origin as Origin,
          author: r.author, archived: r.archived === 1, flagged: r.flagged !== 0, createdAt: r.created_at, updatedAt: r.updated_at,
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
        // A logged message read as a memory of its own: what recall found before sleep consolidated it. Never one written unlogged.
        const [e] = this.entryWindow(id, 0);
        return e && !e.unlogged ? { id, kind: "entry", text: e.text, origin: e.role === "user" && !isMarked(e.text) ? "user" : "lyrica", createdAt: e.createdAt, updatedAt: e.createdAt } : undefined;
      }
      default:
        return undefined;
    }
  }

  getWake(): string | undefined {
    const text = this.load("wake")?.text;
    return text === undefined ? undefined : this.render(text);
  }

  /** Titles and one-line summaries of every page she uses, newest first. */
  pageIndex(): { id: string; title: string; summary: string; updatedAt: string }[] {
    return (this.db.prepare("SELECT slug, title, summary, updated_at FROM pages WHERE archived = 0 ORDER BY updated_at DESC").all() as PageRow[])
      .map((r) => ({ id: `p:${r.slug}`, title: this.render(r.title), summary: this.render(r.summary), updatedAt: r.updated_at }));
  }

  /**
   * Pages resting on deleted memory (`flagged = 2`, docs/memory.md, "A page resting on deleted memory"), archived
   * ones too: sleep is never shown their text, and writes those in use again from what they still rest on.
   */
  restingOnDeleted(opts: { inUse?: boolean } = {}): string[] {
    return (this.db.prepare(`SELECT slug FROM pages WHERE flagged = 2 ${opts.inUse ? "AND archived = 0" : ""} ORDER BY slug`).all() as { slug: string }[]).map((r) => `p:${r.slug}`);
  }

  /** What each dream read from another pool (IDs under `prefix`, such as `general/`), with when its entry was written. */
  dreamReads(prefix: string): { journal: string; id: string; at: string }[] {
    return this.db.prepare("SELECT d.journal, d.id, j.created_at AS at FROM dream_reads d JOIN journal j ON j.id = d.journal WHERE d.id >= ? AND d.id < ? ORDER BY d.journal, d.id")
      .all(prefix, `${prefix}\uffff`) as { journal: string; id: string; at: string }[];
  }

  /** Whether the memory was written again after `at` because it rested on deleted memory. */
  forgotSince(id: string, at: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM revisions WHERE item = ? AND created_at > ? AND json_valid(body) AND json_extract(body, '$.forgot') = 1 LIMIT 1").get(id, at);
  }

  /** Whether a cited ID of this pool still leads somewhere: a memory, a thread, or an entry that wasn't removed. */
  holds(id: string): boolean {
    const kind = kindOf(id);
    if (kind === "thread") return !!this.getThread(id.slice(2));
    if (kind === "entry") return this.entryWindow(id, 0).length > 0;
    return !!this.load(id);
  }

  /**
   * Whether memory was deleted here after `at` (an ISO time): a note or page went (a thread forgotten with its
   * memories kept doesn't count, nor a journal entry, which nothing else reads), or a page resting on deleted memory
   * was written again. A thread or entries forgotten with no note leave no tombstone, so the second half is how a
   * deletion that only flagged a page shows.
   */
  deletedSince(at: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM tombstones WHERE kind NOT IN ('thread', 'journal') AND deleted_at > ? LIMIT 1").get(at)
      || !!this.db.prepare("SELECT 1 FROM revisions WHERE created_at > ? AND json_valid(body) AND json_extract(body, '$.forgot') = 1 LIMIT 1").get(at);
  }

  /** Pages whose folders contain or equal any of the paths. */
  forFolders(paths: string[]): Item[] {
    const norm = (p: string) => p.replace(/\/+$/, "");
    const wanted = paths.map(norm).filter(Boolean);
    if (!wanted.length) return [];
    const rows = this.db.prepare("SELECT slug, folders FROM pages WHERE archived = 0 AND folders != '[]' ORDER BY updated_at DESC").all() as PageRow[];
    return rows
      .filter((r) => json<string[]>(r.folders).map(norm).some((f) => wanted.some((p) => p === f || p.startsWith(`${f}/`))))
      .map((r) => this.get(`p:${r.slug}`)!);
  }

  /**
   * Logged messages sleep hasn't consolidated yet (written after its watermark), newest first or with
   * `oldest` oldest first: the memory browser's Recent layer. `before` (newest first) or `after` (oldest
   * first) is a `createdAt` to page from. Only what a person or she said, never a tool's result, a turn of
   * hers that only calls tools (her calls stay searchable, just not listed here) or one of her looks at
   * other threads; a turn with both shows only her words.
   */
  recentEntries(opts: { limit: number; before?: string; after?: string; oldest?: boolean }): Item[] {
    const limit = Math.max(1, opts.limit);
    const stmt = opts.oldest
      ? this.db.prepare(`SELECT thread, n, role, data, text, created_at FROM entries WHERE unlogged = 0 AND role IN ('user', 'assistant') AND text != ''
        AND created_at > @since AND (@from IS NULL OR created_at > @from) ORDER BY created_at, n LIMIT @limit`)
      : this.db.prepare(`SELECT thread, n, role, data, text, created_at FROM entries WHERE unlogged = 0 AND role IN ('user', 'assistant') AND text != ''
        AND created_at > @since AND (@from IS NULL OR created_at < @from) ORDER BY created_at DESC, n DESC LIMIT @limit`);
    const since = this.watermark() ?? "";
    let from = (opts.oldest ? opts.after : opts.before) ?? null;
    const out: Item[] = [];
    // A message from another thread, a watch, a wake-up or a routine is hers or the daemon's, not a person's: left out.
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

  /**
   * One layer for the memory browser's browse pane, newest change first unless `sort` says otherwise
   * (MEMORY_SORTS; `title` orders pages only). `before` is an `updatedAt` to page from in the default
   * order, `offset` pages any order; `uses` maps an ID to how often she reached it, for `used`. `about`
   * keeps notes with that tag, `origin` those of one origin and `current` leaves out superseded ones.
   * Archived memories are left out.
   */
  listMemories(kind: "note" | "page" | "journal" | "wake", opts: { limit: number; before?: string; offset?: number; sort?: MemorySort; uses?: Record<string, number>; about?: string; origin?: Origin; current?: boolean }): Item[] {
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
      case "note":
        rows = this.db.prepare(`SELECT notes.id AS id FROM notes LEFT JOIN json_each(@uses) u ON u.key = notes.id WHERE archived = 0 AND (@before IS NULL OR updated_at < @before)
          AND (@current = 0 OR superseded_by IS NULL)
          AND (@origin IS NULL OR origin = @origin) AND (@about IS NULL OR (', ' || about || ', ') LIKE ('%, ' || @about || ', %') ESCAPE '\\')
          ORDER BY ${order("notes.id")} LIMIT @limit OFFSET @offset`).all({ uses, before, current: opts.current ? 1 : 0, origin: opts.origin ?? null, about: opts.about?.replace(/[\\%_]/g, "\\$&") ?? null, limit, offset }) as { id: string }[];
        break;
      case "page":
        rows = this.db.prepare(`SELECT 'p:' || slug AS id FROM pages LEFT JOIN json_each(@uses) u ON u.key = 'p:' || pages.slug WHERE archived = 0 AND (@before IS NULL OR updated_at < @before)
          AND (@origin IS NULL OR origin = @origin) ORDER BY ${order("slug", "title")} LIMIT @limit OFFSET @offset`).all({ uses, before, origin: opts.origin ?? null, limit, offset }) as { id: string }[];
        break;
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

  /** The tags (`about` words) of the pool's notes, most used first; `current` counts only notes not superseded. */
  aboutWords(opts: { current?: boolean } = {}): { about: string; count: number }[] {
    const counts = new Map<string, number>();
    for (const r of this.db.prepare(`SELECT about FROM notes WHERE archived = 0 AND about != ''${opts.current ? " AND superseded_by IS NULL" : ""}`).all() as { about: string }[]) {
      for (const a of r.about.split(", ")) if (a) counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    return [...counts].map(([about, count]) => ({ about, count })).sort((a, b) => b.count - a.count || a.about.localeCompare(b.about));
  }

  /**
   * Tags as they will be saved: each spelled as the most used tag already in use when the two differ only in case, spaces,
   * hyphens or underscores ("ui-review" becomes "UI review"), blanks and repeats dropped. Note `except`'s own
   * tags don't count as in use, so its only user can still respell one.
   */
  protected foldAbout(about: string[], except?: string): string[] {
    const counts = new Map<string, number>();
    for (const r of this.db.prepare("SELECT about FROM notes WHERE archived = 0 AND about != '' AND id != ?").all(except ?? "") as { about: string }[]) {
      for (const a of r.about.split(", ")) if (a) counts.set(a, (counts.get(a) ?? 0) + 1);
    }
    const known = new Map<string, string>();
    for (const [a, n] of counts) if (n > (counts.get(known.get(tagKey(a)) ?? "") ?? 0)) known.set(tagKey(a), a);
    const out = new Map<string, string>();
    for (const a of about.map((x) => x.trim())) if (tagKey(a) && !out.has(tagKey(a))) out.set(tagKey(a), known.get(tagKey(a)) ?? a);
    return [...out.values()];
  }

  /** How many pages and notes she uses (archived ones left out). */
  counts(): { pages: number; notes: number } {
    const n = (sql: string) => (this.db.prepare(sql).get() as { n: number }).n;
    return { pages: n("SELECT count(*) AS n FROM pages WHERE archived = 0"), notes: n("SELECT count(*) AS n FROM notes WHERE archived = 0") };
  }

  /** Notes and pages a user added. */
  userIntroduced(): string[] {
    return (this.db.prepare(
      "SELECT id, updated_at FROM notes WHERE origin = 'user' UNION ALL SELECT 'p:' || slug, updated_at FROM pages WHERE origin = 'user' ORDER BY 2 DESC",
    ).all() as { id: string }[]).map((r) => r.id);
  }

  // Sleep

  /** Entries before this time have been slept: the latest run whose consolidate finished. */
  watermark(): string | undefined {
    const rows = this.db.prepare("SELECT until, phases FROM sleep_runs WHERE status != 'skipped' ORDER BY until DESC").all() as { until: string; phases: string }[];
    return rows.find((r) => json<SleepRunRecord["phases"]>(r.phases).consolidate?.done)?.until;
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

  /** Everything after `since` and before `until` that sleep should look at. */
  sleepMaterial(since: string | undefined, until: string): SleepMaterial {
    const from = since ?? "";
    const threads = (this.db.prepare(`SELECT e.thread AS id, t.title, count(*) AS entries, min(e.n) AS first, max(e.n) AS last
      FROM entries e JOIN threads t ON t.id = e.thread
      WHERE e.unlogged = 0 AND e.orig IS NULL AND t.interface != 'sleep' AND e.text != '' AND e.created_at >= ? AND e.created_at < ?
      GROUP BY e.thread ORDER BY min(e.created_at)`).all(from, until) as { id: string; title: string | null; entries: number; first: number; last: number }[])
      .map((r) => {
        const pinned = (this.db.prepare("SELECT n FROM entries WHERE thread = ? AND pinned = 1 AND unlogged = 0 AND n BETWEEN ? AND ? ORDER BY n")
          .all(r.id, r.first, r.last) as { n: number }[]).map((p) => entryId(r.id, p.n));
        // An unlogged project gets no page, so its logged threads are consolidated as ordinary threads.
        const chat = this.projectOf(r.id);
        const project = chat && !this.getThread(chat)!.unlogged ? chat : undefined;
        return {
          id: r.id, ...(r.title ? { title: r.title } : {}), entries: r.entries, first: entryId(r.id, r.first), last: entryId(r.id, r.last),
          ...(pinned.length ? { pinned } : {}), ...(project ? { project } : {}),
        };
      });
    const notes = (this.db.prepare("SELECT id FROM notes WHERE origin != 'sleep' AND archived = 0 AND superseded_by IS NULL AND created_at >= ? AND created_at < ? ORDER BY created_at")
      .all(from, until) as { id: string }[]).map((r) => this.get(r.id)!);
    const edited = this.editedSince(from).filter((e) => e.at < until);
    const flagged = (this.db.prepare("SELECT slug FROM pages WHERE flagged = 1 AND archived = 0").all() as { slug: string }[]).map((r) => `p:${r.slug}`);
    const deleted = (this.db.prepare("SELECT slug FROM pages WHERE flagged = 2 AND archived = 0").all() as { slug: string }[]).map((r) => `p:${r.slug}`);
    return { threads, notes, edited, flagged, deleted };
  }

  /**
   * What sleep wrote between two times, newest version of each: notes it made, notes it edited (as its renamed-files
   * step does), pages (with the version before), journal, WAKE.
   */
  sleepChanges(from: string, to: string): { notes: string[]; edited: string[]; pages: { id: string; before?: Body; after: Body }[]; journal: string[]; wake?: string } {
    const revs = this.db.prepare("SELECT * FROM revisions WHERE author = 'sleep' AND created_at >= ? AND created_at <= ? ORDER BY id")
      .all(from, to) as RevisionRow[];
    const latest = new Map<string, RevisionRow>();
    for (const r of revs) latest.set(r.item, r);
    const firstId = new Map<string, number>();
    for (const r of revs) if (!firstId.has(r.item)) firstId.set(r.item, r.id);
    const ids = [...latest.keys()];
    const pages = ids.filter((id) => kindOf(id) === "page").map((id) => {
      const before = this.db.prepare("SELECT body FROM revisions WHERE item = ? AND id < ? ORDER BY id DESC LIMIT 1").get(id, firstId.get(id)) as { body: string } | undefined;
      return { id, ...(before ? { before: revisionBody(before.body) } : {}), after: revisionBody(latest.get(id)!.body) };
    });
    const created = (id: string) => !this.db.prepare("SELECT 1 FROM revisions WHERE item = ? AND id < ?").get(id, firstId.get(id));
    const wake = latest.get("wake");
    return {
      notes: ids.filter((id) => kindOf(id) === "note" && created(id)),
      edited: ids.filter((id) => kindOf(id) === "note" && !created(id)),
      pages,
      journal: ids.filter((id) => kindOf(id) === "journal"),
      ...(wake ? { wake: json<Body>(wake.body).text } : {}),
    };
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

  search(query: string, opts: SearchOptions = {}): Hit[] {
    if (opts.skip?.length) query = withoutWords(query, opts.skip);
    const fts = ftsQuery(query, this.c.profiles(), !!opts.minWords);
    if (!fts) return [];
    const limit = opts.limit ?? 8;
    if (limit <= 0) return [];
    const threads = opts.fromThread ? this.projectThreads(opts.fromThread) : [];
    type Row = { id: string; kind: Kind; rank: number };
    const queryRows = this.db.prepare("SELECT id, kind, bm25(search) AS rank FROM search WHERE search MATCH ? ORDER BY rank LIMIT ? OFFSET ?");
    const tagged = opts.only?.about === undefined ? undefined : this.db.prepare(`SELECT id FROM notes
      WHERE (', ' || about || ', ') LIKE ('%, ' || ? || ', %') ESCAPE '\\'`);
    const about = opts.only?.about?.replace(/[\\%_]/g, "\\$&");
    const working = new Set(tagged?.all(about).map(r => (r as { id: string }).id));
    const words = queryWords(query);
    const terms = opts.minWords ? queryTerms(query, this.c.profiles()) : [];
    const common = opts.minWords ? this.commonTerms(terms) : undefined;
    // Inside a project its own hits are boosted, so a whole batch is ranked before the cut.
    const want = threads.length ? limit * 4 : limit;
    const hits: Hit[] = [];
    // Filter before the cut: unrelated high-ranked candidates cannot crowd out eligible ones.
    // Batches double, so a deep hit costs about log n queries, and the scan stops at ONLY_SCAN candidates.
    for (let offset = 0, size = limit * 4; ; ) {
      const candidates = queryRows.all(fts, size, offset) as Row[];
      const ours = threads.length ? this.inProject(candidates.map((r) => r.id), threads) : undefined;
      for (const r of candidates) {
        if (opts.only && !((opts.only.project && ours?.has(r.id)) || (r.kind === "note" && working.has(r.id)))) continue;
        if (opts.kinds && !opts.kinds.includes(r.kind)) continue;
        const found = this.hit(r.id, r.kind, words, terms, -r.rank * (ours?.has(r.id) ? PROJECT_BOOST : 1), opts, common);
        const hit = found && this.asPage(found, words, opts);
        if (hit && !hits.some((h) => h.id === hit.id)) hits.push(hit);
        if (hits.length >= want) break;
      }
      offset += candidates.length;
      if (hits.length >= want || candidates.length < size || offset >= ONLY_SCAN) break;
      size = Math.min(size * 2, ONLY_SCAN - offset);
    }
    const byWords = threads.length ? hits.sort((a, b) => b.score - a.score).slice(0, limit) : hits;
    if (!opts.vector) return byWords;
    // Rank fusion: each list's ranks count, so an item found both ways rises, and one found only by meaning still comes up.
    const near = this.nearest(opts.vector.model, opts.vector.values, limit * 4);
    const nearOurs = threads.length ? this.inProject(near.map((n) => n.id), threads) : undefined;
    const byMeaning = near
      .filter((n) => !(opts.only && !((opts.only.project && nearOurs?.has(n.id)) || (n.kind === "note" && working.has(n.id)))) && !(opts.kinds && !opts.kinds.includes(n.kind)))
      .map((n) => { const h = this.hit(n.id, n.kind, words, [], n.score, { ...opts, minWords: undefined }, undefined); return h && this.asPage(h, words, opts); })
      .filter((h, i, all): h is Hit => !!h && all.findIndex((o) => o?.id === h.id) === i).slice(0, limit);
    const fused = new Map<string, Hit>();
    for (const list of [byWords, byMeaning]) {
      list.forEach((h, rank) => {
        const seen = fused.get(h.id);
        fused.set(h.id, { ...(seen ?? h), score: (seen?.score ?? 0) + 1 / (RRF_K + rank + 1) });
      });
    }
    return [...fused.values()].sort((a, b) => b.score - a.score).slice(0, limit);
  }

  /**
   * The `limit` items nearest the vector by cosine, from `model`'s vectors, at or above VECTOR_FLOOR; `score` is the similarity.
   * From memory when the pool's vectors fit the cache (vector-cache.ts), else read whole from disk.
   */
  nearest(model: string, values: Float32Array, limit: number): { id: string; kind: Kind; score: number }[] {
    if (limit <= 0 || !values.length) return [];
    const q = unit(values);
    const held = nearestInMemory(this.db, model, q, limit, VECTOR_FLOOR);
    if (held) return held;
    const rows = this.db.prepare("SELECT id, kind, vec FROM vectors WHERE model = ? AND vec IS NOT NULL").all(model) as { id: string; kind: Kind; vec: Buffer }[];
    return exactScores(rows, q, VECTOR_FLOOR).slice(0, limit);
  }

  /** Which of the query's terms are common in this pool's index (COMMON_SHARE); a user's name never is. */
  private commonTerms(terms: string[][]): boolean[] {
    if (!terms.length) return [];
    this.db.exec("CREATE VIRTUAL TABLE IF NOT EXISTS temp.search_vocab USING fts5vocab(main, search, row)");
    const total = (this.db.prepare("SELECT count(*) AS c FROM search").get() as { c: number }).c;
    const cut = Math.max(COMMON_MIN, total * COMMON_SHARE);
    const doc = this.db.prepare("SELECT doc FROM temp.search_vocab WHERE term = ?");
    return terms.map((t) => t.length === 1 && ((doc.get(t[0]!) as { doc: number } | undefined)?.doc ?? 0) > cut);
  }

  /**
   * The user's messages and her replies holding every word of `query` (each
   * as a word or the start of one), newest first, from the search index:
   * at most `limit`, written before `before`, in `threads` when given. Only
   * logged entries are indexed, so nothing written unlogged is found. An
   * entry a rewind removed while a branch still holds its copy is found at
   * the copy, as `entryWindow` reads it.
   */
  searchMessages(query: string, opts: { limit: number; before?: string; threads?: string[] }): MessageHit[] {
    const words = searchWords(query);
    if (!words.length) return [];
    const ids = (this.db.prepare("SELECT id FROM search WHERE search MATCH ? AND kind = 'entry'")
      .all(words.map((w) => `"${w}"*`).join(" ")) as { id: string }[]).map((r) => r.id);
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

  /** Which of `ids` belong to the project made of `threads`: its page, its threads' entries, and memories citing them. */
  private inProject(ids: string[], threads: string[]): Set<string> {
    const page = `p:${projectSlug(threads[0]!)}`;
    const ours = new Set(ids.filter((id) => id === page || threads.some((t) => id.startsWith(`e:${t}#`))));
    const citing = this.db.prepare(`SELECT DISTINCT c.src FROM citations c, json_each(@ids) i, json_each(@threads) t
      WHERE c.src = i.value AND (c.dst = 't:' || t.value OR c.dst LIKE 'e:' || t.value || '#%')`)
      .all({ ids: JSON.stringify(ids), threads: JSON.stringify(threads) }) as { src: string }[];
    for (const r of citing) ours.add(r.src);
    return ours;
  }

  /**
   * With `pages`, a note hit as the current page that cites it (the latest written, when several do), with the note's
   * score. A note changed since that page was written stays itself: the page may not say what it says now.
   */
  private asPage(hit: Hit, words: string[], opts: SearchOptions): Hit {
    // Code mode's narrowed search (`only`) keeps its own notes: a page citing one may be outside it.
    if (!opts.pages || opts.only || hit.kind !== "note") return hit;
    const note = hit.at ?? "";
    const page = (this.db.prepare(`SELECT 'p:' || p.slug AS id FROM citations c JOIN pages p ON 'p:' || p.slug = c.src
      WHERE c.dst = ? AND p.archived = 0 AND p.updated_at >= ? ORDER BY p.updated_at DESC`).all(hit.id, note) as { id: string }[])
      .find((p) => !opts.hide?.(p.id));
    const shown = page && this.hit(page.id, "page", words, [], hit.score, { ...opts, minWords: undefined });
    return shown ?? hit;
  }

  private hit(id: string, kind: Kind, words: string[], terms: string[][], score: number, opts: SearchOptions, common?: boolean[]): Hit | undefined {
    if (kind === "entry") {
      if (opts.excludeThread && id.startsWith(`e:${opts.excludeThread}#`) && !(Number(id.slice(opts.excludeThread.length + 3)) < (opts.keepBefore ?? 0))) return undefined;
      // Indexed before sleep's threads weren't.
      if (id.startsWith("e:sleep/")) return undefined;
      const [entry] = this.entryWindow(id, 0);
      if (!entry || (opts.said && !ENTRY_ORIGIN[entry.role])) return undefined;
      const text = opts.said ? this.saidText(id) : entry.text;
      const origin = entry.role === "user" && isMarked(entry.text) ? "lyrica" : ENTRY_ORIGIN[entry.role];
      const said = text.trim();
      if (!said || (opts.shortUser && origin === "user" && said.length <= opts.shortUser && !/[?？]$/.test(said))) return undefined;
      if (!holdsEnough(text, terms, opts.minWords, common)) return undefined;
      return { id, kind, score, snippet: snippet(text, words), origin, at: entry.createdAt, ...(opts.text ? { text } : {}) };
    }
    const item = this.get(id);
    if (!item || (item.archived && !opts.includeArchived) || (item.supersededBy && opts.current)) return undefined;
    const text = item.kind === "page" ? `${item.title}: ${item.summary}\n${item.text}` : item.text;
    if (!holdsEnough(text, terms, opts.minWords, common)) return undefined;
    return { id, kind, score, snippet: snippet(text, words), origin: item.origin, author: item.author, supersededBy: item.supersededBy, at: item.updatedAt, ...(opts.text ? { text } : {}) };
  }

  // Lineage

  /** Journal entries as a history, newest update first; versions use revisionHistory. */
  journalHistory({ limit, offset, q }: { limit: number; offset: number; q: string }) {
    const where = q ? "instr(lower(text || ' ' || updated_at), lower(@q)) > 0" : "@q = ''";
    const total = (this.db.prepare(`SELECT count(*) AS n FROM journal WHERE ${where}`).get({ q }) as { n: number }).n;
    const rows = this.db.prepare(`SELECT id FROM journal WHERE ${where} ORDER BY updated_at DESC, id DESC LIMIT @limit OFFSET @offset`).all({ q, limit, offset }) as { id: string }[];
    return { total, entries: rows.map((r) => this.get(r.id)!) };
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
   * How often she reached each note and page per hour from `since` (an ISO time) on, oldest first (docs/memory.md,
   * "Recall counts"). Another pool's memory keeps its prefix (`general/n:…`). Numbers and IDs only.
   */
  recallCounts(since: string): RecallCount[] {
    return this.db.prepare("SELECT id, hour, recalled, searched, opened FROM recalls WHERE hour >= ? ORDER BY hour, id").all(since.slice(0, 13)) as RecallCount[];
  }

  /** How many notes, pages and journal entries cite each note or page (`general/…` from a private store), most first. */
  citationCounts(): { id: string; n: number }[] {
    return this.db.prepare(`SELECT dst AS id, count(*) AS n FROM citations
      WHERE dst GLOB 'n:*' OR dst GLOB 'p:*' OR dst GLOB '*/n:*' OR dst GLOB '*/p:*' GROUP BY dst ORDER BY n DESC, dst`).all() as { id: string; n: number }[];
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

  /** Whether a deleted memory came from this entry (or its whole thread), so sleep mustn't extract it again. */
  isTombstoned(entry: string): boolean {
    const thread = /^e:(.+)#\d+$/.exec(entry)?.[1];
    return !!this.db.prepare("SELECT 1 FROM tombstones, json_each(tombstones.sources) WHERE value = ? OR value = ? LIMIT 1")
      .get(entry, thread ? `t:${thread}` : entry);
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
  // Threads and entries

  /** A daughter of an unlogged thread is always unlogged. Only a top-level thread can be a project. */
  createThread(opts: { interface: Interface; parent?: string; subagent?: boolean; child?: boolean; unlogged?: boolean; title?: string; project?: boolean; goal?: string }): Thread {
    const parent = opts.parent === undefined ? undefined : this.getThread(opts.parent);
    if (opts.parent !== undefined && !parent) throw new Error(`no such thread: ${opts.parent}`);
    if ((opts.subagent || opts.child) && !parent) throw new Error("a subagent's or child thread needs its parent");
    if (opts.child && (opts.subagent || parent!.child || parent!.subagent)) throw new Error("a child thread can't start child threads of its own");
    if (opts.project && (opts.subagent || opts.child)) throw new Error("only a top-level thread can be a project");
    if (opts.goal !== undefined && !opts.project) throw new Error("only a project has a goal");
    const goal = opts.goal === undefined ? null : cleanGoal(opts.goal);
    let id: string;
    do id = `${opts.interface}/${randomBytes(4).toString("hex")}`; while (this.getThread(id));
    const unlogged = !!opts.unlogged || !!parent?.unlogged;
    this.db.prepare("INSERT INTO threads (id, interface, parent, subagent, child, project, goal, title, unlogged, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(id, opts.interface, parent?.id ?? null, opts.subagent ? 1 : 0, opts.child ? 1 : 0, opts.project ? 1 : 0, goal, opts.title ?? null, unlogged ? 1 : 0, now());
    return this.getThread(id)!;
  }

  /** Makes a top-level thread a project. There is no way back; its child threads become the project's threads. */
  setProject(id: string): void {
    const thread = this.mustThread(id);
    if (thread.child || thread.subagent) throw new Error("only a top-level thread can be a project");
    this.db.prepare("UPDATE threads SET project = 1 WHERE id = ?").run(id);
  }

  /** Moves existing work under a project, keeping entries, checklists and wake-ups.
   * Its child threads become siblings, so project depth stays one; subagents stay put.
   */
  foldThread(projectId: string, threadId: string, childrenOnly = false): string[] {
    const project = this.mustThread(projectId), thread = this.mustThread(threadId);
    if (!project.project || projectId === threadId) throw new Error("fold needs a different project chat");
    if (thread.project || thread.child || thread.subagent) throw new Error("only a top-level non-project thread can be folded");
    const ids = [...(childrenOnly ? [] : [threadId]), ...this.listThreads({ includeHidden: true, parent: threadId, children: true }).map(t => t.id)];
    this.tx(() => {
      for (const id of ids) this.db.prepare("UPDATE threads SET parent = ?, child = 1 WHERE id = ?").run(projectId, id);
      if (project.unlogged) for (const id of ids) this.setUnlogged(id, true);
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

  /** A project's goal, in the user's words; empty clears it. */
  setGoal(id: string, goal: string): void {
    if (!this.mustThread(id).project) throw new Error("only a project has a goal");
    this.db.prepare("UPDATE threads SET goal = ? WHERE id = ?").run(goal.trim() ? cleanGoal(goal) : null, id);
  }

  /**
   * A project's instructions, kept on its page apart from what sleep writes.
   * The user sets them, and so may Lyrica (her `threads instructions`, which the
   * daemon turns into a draft while the project's Ask first is on); never sleep.
   * The page is made, empty, if it isn't there yet.
   */
  setProjectInstructions(id: string, instructions: string, author: Author): void {
    const thread = this.mustThread(id);
    if (!thread.project) throw new Error("only a project has instructions");
    if (author === "sleep") throw new Error("a project's instructions can't be changed by sleep");
    if (instructions.length > INSTRUCTIONS_LIMIT) throw new Error(`instructions have at most ${INSTRUCTIONS_LIMIT} characters`);
    const page = `p:${projectSlug(id)}`;
    this.tx(() => {
      if (!this.load(page)) this.putPage({ slug: projectSlug(id), title: thread.title ?? "Project", summary: "", text: "" }, author);
      this.instructionsBy = author;
      try { this.edit(page, { instructions }, author); } finally { this.instructionsBy = undefined; }
    });
  }

  /** Set only inside setProjectInstructions: the one path on which Lyrica may change a page's instructions. */
  private instructionsBy: Author | undefined;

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
    if (!unlogged && iface !== "sleep" && text.trim() && !WATCHING.test(text)) this.index(id, "entry", role === "toolResult" ? text.slice(0, TOOL_TEXT_LIMIT) : text);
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
      this.db.prepare("INSERT INTO threads (id, interface, parent, subagent, child, project, goal, title, hidden, unlogged, cut, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
        .run(t.id, t.interface, parent?.id ?? null, t.subagent ? 1 : 0, t.child ? 1 : 0, t.project ? 1 : 0, t.project && t.goal ? cleanGoal(t.goal) : null,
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
   * The paths under /workspace and /shared that the thread's entries (but her reasoning and image bytes) and draft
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
   * entries holding one of `needles` (its text, its tool calls and their results, but not her reasoning or an
   * image's bytes) and its draft go through `rewrite`, in one transaction. A changed entry's search row is made
   * again, and its vector goes so the embedder makes a new one. Returns the entries that changed and whether the draft did.
   */
  rewriteMentions(threadId: string, needles: string[], rewrite: (s: string) => string): { entries: number[]; draft: boolean } {
    this.mustThread(threadId);
    if (!needles.length) return { entries: [], draft: false };
    const words = JSON.stringify([...new Set(needles.flatMap((w) => [w, JSON.stringify(w).slice(1, -1)]))]);
    return this.tx(() => {
      const rows = this.db.prepare(`SELECT n, role, data, text FROM entries e WHERE thread = ? AND EXISTS (SELECT 1 FROM json_each(?) w WHERE instr(e.data, w.value) > 0 OR instr(e.text, w.value) > 0)`)
        .all(threadId, words) as { n: number; role: string; data: string; text: string }[];
      const changed: number[] = [];
      const update = this.db.prepare("UPDATE entries SET data = ?, text = ? WHERE thread = ? AND n = ?");
      for (const r of rows) {
        const data = JSON.stringify(rewriteStrings(JSON.parse(r.data), rewrite));
        const text = rewrite(r.text);
        if (data === r.data && text === r.text) continue;
        update.run(data, text, threadId, r.n);
        changed.push(r.n);
        const id = entryId(threadId, r.n);
        if (text !== r.text && this.db.prepare("SELECT 1 FROM search WHERE id = ?").get(id)) {
          this.db.prepare("DELETE FROM search WHERE id = ?").run(id);
          this.index(id, "entry", r.role === "toolResult" ? text.slice(0, TOOL_TEXT_LIMIT) : text);
        }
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
   * Sleep's first step (docs/sleep.md, "Renamed files"): the notes and pages that cite a thread with
   * a waiting rename (by one of its messages or the thread itself, or through a note that does) get its new paths,
   * oldest rename first, as an edit by sleep, so the old text stays a revision. A grant's rename reaches every one.
   * A user's own notes, words and instructions follow too: the user renamed the file, or approved it (decided
   * 2026-11-01). The renames are cleared. Returns the memories changed.
   */
  applyRenames(): string[] {
    const rows = this.db.prepare("SELECT id, thread, swaps FROM renames ORDER BY id").all() as { id: number; thread: string | null; swaps: string }[];
    if (!rows.length) return [];
    const threadOf = (dst: string): string | undefined => {
      if (dst.startsWith("t:")) return dst.slice(2);
      if (dst.startsWith("e:") && dst.includes("#")) return dst.slice(2, dst.lastIndexOf("#"));
      return undefined;
    };
    // Each memory's threads: what it cites, and what the notes it cites cite.
    const cites = new Map<string, Set<string>>();
    for (const c of this.db.prepare("SELECT src, dst FROM citations").all() as { src: string; dst: string }[]) {
      const set = cites.get(c.src) ?? new Set<string>();
      set.add(c.dst);
      cites.set(c.src, set);
    }
    const threads = (id: string): Set<string> => {
      const out = new Set<string>();
      for (const dst of cites.get(id) ?? []) {
        const t = threadOf(dst);
        if (t) out.add(t);
        else if (dst.startsWith("n:")) for (const d of cites.get(dst) ?? []) { const tt = threadOf(d); if (tt) out.add(tt); }
      }
      return out;
    };
    const ids = [
      ...(this.db.prepare("SELECT id FROM notes WHERE superseded_by IS NULL").all() as { id: string }[]).map((r) => r.id),
      ...(this.db.prepare("SELECT 'p:' || slug AS id FROM pages").all() as { id: string }[]).map((r) => r.id),
    ];
    const changed: string[] = [];
    for (const id of ids) {
      const mine = threads(id);
      const renames = rows.filter((r) => r.thread === null || mine.has(r.thread)).map((r) => JSON.parse(r.swaps) as Respelling[]);
      if (!renames.length) continue;
      const item = this.load(id);
      if (!item) continue;
      const respell = respeller(renames);
      const change: Partial<Body> = { text: respell(item.text) };
      if (item.summary !== undefined) change.summary = respell(item.summary);
      if (item.instructions !== undefined) change.instructions = respell(item.instructions);
      if (change.text === item.text && change.summary === item.summary && change.instructions === item.instructions) continue;
      this.edit(id, change, "sleep", renames);
      changed.push(id);
    }
    this.db.prepare("DELETE FROM renames WHERE id <= ?").run(rows.at(-1)!.id);
    return changed;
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

  /** Pins or unpins entry `n`: a pinned entry stays in her context word for word. Throws if there's no such entry. */
  pinEntry(threadId: string, n: number, pinned: boolean): void {
    this.mustThread(threadId);
    const changed = this.db.prepare("UPDATE entries SET pinned = ? WHERE thread = ? AND n = ?").run(pinned ? 1 : 0, threadId, n).changes;
    if (!changed) throw new Error(`no entry ${n} in ${threadId}`);
  }

  /**
   * Puts `by`'s reaction `emoji` on entry `n`, or takes it off, and answers the
   * entry's reactions as they stand. Reactions are kept with the entry (a branch
   * copies them) and never reach her context by themselves: lyricad tells her
   * of a user's in her next turn. Throws if there's no such entry.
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

  /** Replaces the code task. Forgetting the thread removes it too. */
  setCodeTask(threadId: string, task: string, done = ""): void {
    this.mustThread(threadId);
    checkCodeTaskLengths(task, done);
    this.db.prepare(`INSERT INTO code_tasks (thread, task, done, at) VALUES (?, ?, ?, ?)
      ON CONFLICT (thread) DO UPDATE SET task = excluded.task, done = excluded.done, at = excluded.at`)
      .run(threadId, removeSecrets(task), removeSecrets(done), now());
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

  /**
   * Rewinds a thread: removes entry `fromN` and everything after it, as
   * forgetting does. Their index rows go; notes whose only sources were in
   * them are deleted (each leaves a tombstone, and pages citing them are
   * flagged), as are pages citing the entries directly; subagent threads
   * started in them are forgotten. Entry numbers are never reused. An entry a
   * branch still holds a copy of keeps its notes and search row, and reading
   * it opens the copy. Returns how many entries went, how many of them were
   * pinned, and the subagent threads.
   */
  truncateThread(threadId: string, fromN: number, author: Author): { removed: number; pins: number; subagents: string[] } {
    this.checkAuthor(author);
    this.mustThread(threadId);
    return this.questionChange(threadId, () => this.deletingHistory(() => {
      const subagents = this.subagentsSince(threadId, fromN);
      const rows = this.db.prepare("SELECT n, pinned, created_at, unlogged, orig FROM entries WHERE thread = ? AND n >= ? ORDER BY n").all(threadId, fromN) as { n: number; pinned: number; created_at: string; unlogged: number; orig: string | null }[];
      // An entry a branch still holds a copy of keeps its notes and search row: the copy still says it.
      const removed = rows.map((r) => entryId(threadId, r.n));
      const copied = new Set((this.db.prepare("SELECT DISTINCT orig FROM entries WHERE orig IN (SELECT value FROM json_each(?))")
        .all(JSON.stringify(removed)) as { orig: string }[]).map((r) => r.orig));
      const gone = JSON.stringify(removed.filter((id) => !copied.has(id)));
      const candidates = this.db.prepare("SELECT DISTINCT src FROM citations WHERE src LIKE 'n:%' AND dst IN (SELECT value FROM json_each(?))").all(gone) as { src: string }[];
      // The subagents and the removed entries are weighed together: a note from both goes.
      this.forgetSet(subagents, author, {}, new Set(JSON.parse(gone) as string[]), new Set(candidates.map((c) => c.src)));
      if (!rows.length) { this.optimize(); return { removed: 0, pins: 0, subagents }; }
      // Dreams written since the first logged message that really went (no branch holds a copy) may hold what it said.
      this.forgotten(JSON.parse(gone) as string[], [], rows.find((r) => !r.unlogged && !r.orig && !copied.has(entryId(threadId, r.n)))?.created_at, author);
      this.db.prepare("DELETE FROM search WHERE kind = 'entry' AND id IN (SELECT value FROM json_each(?))").run(gone);
      this.db.prepare("DELETE FROM vectors WHERE id IN (SELECT value FROM json_each(?))").run(gone);
      this.db.prepare("DELETE FROM questions WHERE thread = ? AND n >= ?").run(threadId, fromN);
      this.rewindCodeTask(threadId, fromN);
      // What the removed turns' commands printed and the artifact versions they published go with them.
      const since = (this.db.prepare("SELECT created_at FROM entries WHERE thread = ? AND n = ?").get(threadId, rows[0]!.n) as { created_at: string }).created_at;
      this.outputs.forgetCalls(threadId, this.callsSince(threadId, fromN), since);
      this.artifacts.forgetSince(threadId, since);
      this.db.prepare("DELETE FROM entries WHERE thread = ? AND n >= ?").run(threadId, fromN);
      this.db.prepare("UPDATE threads SET cut = max(cut, ?) WHERE id = ?").run(rows.at(-1)!.n, threadId);
      this.optimize();
      return { removed: rows.length, pins: rows.filter((r) => r.pinned).length, subagents };
    }));
  }

  /** The tool call IDs of the thread's assistant entries from `fromN` on. */
  private callsSince(threadId: string, fromN: number): string[] {
    const rows = this.db.prepare("SELECT data FROM entries WHERE thread = ? AND n >= ? AND role = 'assistant'").all(threadId, fromN) as { data: string }[];
    return rows.flatMap((r) => {
      const parts = (json(r.data) as { message?: { content?: unknown } }).message?.content;
      return Array.isArray(parts) ? (parts as { type?: string; id?: unknown }[]).filter((p) => p.type === "toolCall" && typeof p.id === "string").map((p) => p.id as string) : [];
    });
  }

  /**
   * Within a rewind from entry `fromN`: a Code task her `threads code` calls
   * set in the removed turns goes back to what the last call left before
   * them set, or, with none, goes, so her prompt never carries progress from
   * turns the person removed. A task no removed call set (the person's own,
   * or a child's from its start) stays.
   */
  private rewindCodeTask(threadId: string, fromN: number): void {
    // Her calls first: only when one in the removed turns set the task are the tool results, which can hold images, read.
    const calls = this.db.prepare("SELECT n, role, data FROM entries WHERE thread = ? AND role = 'assistant' ORDER BY n").all(threadId) as { n: number; role: string; data: string }[];
    const setsTask = (r: { n: number; data: string }) => r.n >= fromN && r.data.includes('"threads"') && r.data.includes('"code"');
    if (!calls.some(setsTask)) return;
    const rows = this.db.prepare("SELECT n, role, data FROM entries WHERE thread = ? AND role IN ('assistant', 'toolResult') ORDER BY n").all(threadId) as { n: number; role: string; data: string }[];
    // A call counts once its result came back without an error: only then did it set the task.
    const ok = new Set<string>();
    for (const r of rows) {
      const m = (json(r.data) as { message?: { toolCallId?: string; isError?: boolean } }).message;
      if (r.role === "toolResult" && m?.toolCallId && !m.isError) ok.add(m.toolCallId);
    }
    const sets: { n: number; task: string; done: string }[] = [];
    for (const r of rows) {
      if (r.role !== "assistant") continue;
      const parts = (json(r.data) as { message?: { content?: unknown } }).message?.content;
      if (!Array.isArray(parts)) continue;
      for (const p of parts as { type?: string; id?: string; name?: string; arguments?: { action?: unknown; task?: unknown; done?: unknown } }[]) {
        const a = p.arguments;
        if (p.type !== "toolCall" || p.name !== "threads" || a?.action !== "code" || !p.id || !ok.has(p.id)) continue;
        if (a.task === undefined && a.done === undefined) continue;
        sets.push({ n: r.n, task: typeof a.task === "string" ? a.task : "", done: typeof a.done === "string" ? a.done : "" });
      }
    }
    if (!sets.some((s) => s.n >= fromN)) return;
    const before = sets.filter((s) => s.n < fromN).at(-1);
    if (before) this.setCodeTask(threadId, before.task, before.done);
    else this.db.prepare("DELETE FROM code_tasks WHERE thread = ?").run(threadId);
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

  /** Removes a thread's pending wake-ups: one, or all of hers (not CI and review wakes). Returns how many. */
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

  /**
   * Deletes the thread and its entries, and the notes whose only sources were
   * in it (each leaves a tombstone, and pages citing them, or the thread
   * directly, are flagged). Its
   * subagents' threads hold its tasks and results, so they go first. Its
   * other daughters (child threads, branches, copies) go too with `children`;
   * otherwise they are kept as threads of their own, with the settings they
   * have (a kept child thread is no longer a child). A project forgotten with
   * `children` also takes its page and the notes that came only from it.
   * The search index is merged once at the end (`optimize`). A caller
   * forgetting several threads uses forgetThreads, since each merge and each
   * pass over the search rows reads the whole index.
   */
  forgetThread(threadId: string, author: Author, opts: { children?: boolean; keepMemories?: boolean; optimize?: boolean } = {}): void {
    this.forgetThreads([threadId], author, opts);
  }

  /**
   * forgetThread for several threads, deepest first, in one transaction. Their
   * search rows go in one pass at the end: the index can't look rows up by
   * ID, so each pass reads all of it, and forgetting a thread with many
   * subagents one pass each took seconds. A thread already gone is skipped.
   */
  forgetThreads(threadIds: string[], author: Author, opts: { children?: boolean; keepMemories?: boolean; optimize?: boolean } = {}): void {
    this.checkAuthor(author);
    this.tx(() => this.deletingHistory(() => {
      this.forgetSet(threadIds, author, opts);
      if (opts.optimize !== false) this.optimize();
    }));
  }

  /**
   * forgetThreads without the merge: forgets the threads, drops their search
   * rows, and, unless memories are kept, the notes whose every source was in
   * what went (`also` adds entries going with them, as a rewind's are). A note
   * is weighed against the whole set, not one thread at a time, so a note
   * from a thread and its subagent, or from two threads deleted together,
   * goes too. `candidates` starts with notes citing what `also` holds.
   */
  private forgetSet(threadIds: string[], author: Author, opts: { children?: boolean; keepMemories?: boolean }, also = new Set<string>(), candidates = new Set<string>()): void {
    const gone: string[] = [];
    for (const id of threadIds) if (this.getThread(id)) this.forgetOne(id, author, opts, gone, candidates);
    if (gone.length) this.db.prepare("DELETE FROM search WHERE kind = 'entry' AND substr(id, 3, instr(id, '#') - 3) IN (SELECT value FROM json_each(?))").run(JSON.stringify(gone));
    if (!opts.keepMemories) {
      const threads = new Set(gone);
      const went = (dst: string) => also.has(dst) || (dst.startsWith("t:") && threads.has(dst.slice(2)))
        || (dst.startsWith("e:") && threads.has(dst.slice(2, dst.lastIndexOf("#"))));
      for (const src of candidates) if (this.load(src) && this.cameFrom(src).every(went)) this.remove(src, author, true);
    }
  }

  /** One thread of forgetSet; its search rows and notes are left to the caller, which `gone` names it to and `candidates` collects the notes citing it in. */
  private forgetOne(threadId: string, author: Author, opts: { children?: boolean; keepMemories?: boolean }, gone: string[], candidates: Set<string>): void {
    const thread = this.mustThread(threadId);
    const keep = !!opts.keepMemories;
    if (thread.project && opts.children && !keep) this.forgetProjectMemory(threadId, author);
    for (const sub of this.listThreads({ includeHidden: true, parent: threadId })) this.forgetOne(sub.id, author, { keepMemories: keep }, gone, candidates);
    if (opts.children) for (const child of this.listThreads({ includeHidden: true, parent: threadId, children: true })) this.forgetOne(child.id, author, opts, gone, candidates);
    // A kept daughter is a thread of its own: a kept child thread is no longer a child, so it may start its own.
    this.db.prepare("UPDATE threads SET parent = NULL, child = 0 WHERE parent = ? AND subagent = 0").run(threadId);
    if (!keep) for (const { src } of this.db.prepare("SELECT DISTINCT src FROM citations WHERE src LIKE 'n:%' AND (dst = ? OR (dst >= ? AND dst < ?))")
      .all(`t:${threadId}`, `e:${threadId}#`, `e:${threadId}$`) as { src: string }[]) candidates.add(src);
    // Pages citing the thread or its entries directly are flagged, as a rewind flags them, so the next sleep rewrites them without it.
    // Dreams written since its first logged message of its own (not a branch's copy) may hold what it said.
    if (!keep) this.forgotten([], [threadId], (this.db.prepare("SELECT min(created_at) AS at FROM entries WHERE thread = ? AND unlogged = 0 AND orig IS NULL").get(threadId) as { at: string | null }).at ?? undefined, author);
    // A thread deleted with its memories kept leaves a text-free tombstone: its ID and deletion time, so a citation of it still leads somewhere.
    if (keep) {
      this.db.prepare("INSERT OR REPLACE INTO tombstones (id, kind, sources, deleted_by, deleted_at) VALUES (?, 'thread', '[]', ?, ?)")
        .run(`t:${threadId}`, author, now());
    }
    // Entry IDs are `e:<thread>#<n>`, and '$' sorts right after '#': a range the primary key finds, where LIKE reads every row.
    this.db.prepare("DELETE FROM vectors WHERE id >= ? AND id < ?").run(`e:${threadId}#`, `e:${threadId}$`);
    this.db.prepare("DELETE FROM entries WHERE thread = ?").run(threadId);
    this.db.prepare("DELETE FROM wakeups WHERE thread = ?").run(threadId);
    // Its artifacts go with it, as its files do.
    this.artifacts.forgetThread(threadId);
    this.db.prepare("DELETE FROM threads WHERE id = ?").run(threadId);
    gone.push(threadId);
  }

  /** What a thread deleted with its memories kept leaves behind: when it went. No text. */
  getThreadTombstone(threadId: string): { deletedAt: string } | undefined {
    const row = this.db.prepare("SELECT deleted_at FROM tombstones WHERE id = ? AND kind = 'thread'").get(`t:${threadId}`) as { deleted_at: string } | undefined;
    return row ? { deletedAt: row.deleted_at } : undefined;
  }

  /** Notes and pages citing a thread or one of its entries, including after it was deleted. */
  citingThread(threadId: string): string[] {
    return (this.db.prepare("SELECT DISTINCT src FROM citations WHERE dst = ? OR dst LIKE ? ORDER BY src").all(`t:${threadId}`, `e:${threadId}#%`) as { src: string }[]).map((r) => r.src);
  }

  /** A project's page, and the notes whose every source is in the project chat or its threads. */
  forgetProjectMemory(projectId: string, author: Author): void {
    this.checkAuthor(author);
    const threads = this.projectThreads(projectId);
    const inProject = (dst: string) => threads.some((t) => dst === `t:${t}` || dst.startsWith(`e:${t}#`));
    this.tx(() => this.deletingHistory(() => {
      for (const note of this.projectNotesAll(threads)) if (this.cameFrom(note).every(inProject)) this.remove(note, author, true);
      const page = `p:${projectSlug(projectId)}`;
      if (this.load(page)) this.remove(page, author, true);
    }));
  }

  /** Every note citing one of the threads, superseded and archived ones too. */
  private projectNotesAll(threads: string[]): string[] {
    return (this.db.prepare(`SELECT DISTINCT c.src AS id FROM citations c, json_each(?) t
      WHERE c.src LIKE 'n:%' AND (c.dst = 't:' || t.value OR c.dst LIKE 'e:' || t.value || '#%')`).all(JSON.stringify(threads)) as { id: string }[]).map((r) => r.id);
  }

  // Notes

  /**
   * Saves notes. `{user}` mentions become tokens. From a thread view the
   * thread must be logged, and each note cites its source entry.
   */
  /** `run`: the sleep run saving them, which records the notes they replace, so the night can be undone. */
  addNotes(notes: NoteInput[], opts: { author: Author; thread?: string; run?: string }): string[] {
    this.checkAuthor(opts.author);
    if (opts.thread !== undefined && this.mustThread(opts.thread).unlogged) {
      throw new Error("this thread isn't logged in memory, so notes can't be written from it");
    }
    return this.tx(() => notes.map((note) => {
      let text = toStored(removeSecrets(note.text.trim()), this.c.owner);
      if (!text) throw new Error("a note needs text");
      if (note.source && !citationsIn(text, this.pool).includes(note.source)) text = `${text} [${note.source}]`;
      text = removeSecrets(text);
      const id = this.newId("n", "notes");
      const at = now();
      const about = this.foldAbout((note.about ?? []).map((a) => removeSecrets(a.trim())));
      this.db.prepare("INSERT INTO notes (id, text, about, origin, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run(id, text, about.join(", "), originOf(opts.author), opts.author, at, at);
      this.written(id, { text, about }, opts.author, at);
      for (const old of note.supersedes ?? []) {
        const was = this.load(old);
        if (!was || was.kind !== "note") throw new Error(`no such note to supersede: ${old}`);
        if (opts.run) this.recordSuperseded(opts.run, old, was.supersededBy);
        this.db.prepare("UPDATE notes SET superseded_by = ? WHERE id = ?").run(id, old);
      }
      return id;
    }));
  }

  /**
   * Marks older notes as replaced by a newer one that is already saved. They
   * stay readable and citable; pages citing them are flagged for a rewrite.
   * Only a user replaces a note a user added.
   */
  supersede(old: string[], by: string, author: Author, run?: string): void {
    this.checkAuthor(author);
    const newer = this.load(by);
    if (!newer || newer.kind !== "note" || newer.supersededBy) throw new Error(`no current note ${by} to replace them with`);
    this.tx(() => {
      for (const id of old) {
        const note = this.load(id);
        if (!note || note.kind !== "note") throw new Error(`no such note to supersede: ${id}`);
        if (id === by) throw new Error("a note can't replace itself");
        if (note.origin === "user" && !author.startsWith("user:")) throw new Error(`${id} was added by a user: raise a question instead`);
        if (run) this.recordSuperseded(run, id, note.supersededBy);
        this.db.prepare("UPDATE notes SET superseded_by = ? WHERE id = ?").run(by, id);
        this.db.prepare("UPDATE pages SET flagged = max(flagged, 1) WHERE 'p:' || slug IN (SELECT src FROM citations WHERE dst = ?)").run(id);
      }
    });
  }

  /**
   * Sleep archives notes that `page` cites and fully states, so recall finds the page rather than each note. They
   * stay readable by ID, and come back if no current page cites them any more (`releaseAbsorbed`) or the night is undone.
   * Only notes she wrote, still current.
   */
  archiveAbsorbed(notes: string[], page: string, run: string): void {
    this.checkAuthor("sleep");
    const p = this.load(page);
    if (!p || p.kind !== "page" || p.archived) throw new Error(`no current page ${page}`);
    this.tx(() => {
      for (const id of notes) {
        const note = this.load(id);
        if (!note || note.kind !== "note" || note.archived) throw new Error(`no current note ${id}`);
        if (note.origin === "user") throw new Error(`${id} was added by a user: leave it`);
        if (note.supersededBy) throw new Error(`${id} is already superseded`);
        if (!this.db.prepare("SELECT 1 FROM citations WHERE src = ? AND dst = ?").get(page, id)) throw new Error(`${page} doesn't cite ${id}: cite it there first`);
        this.db.prepare("UPDATE sleep_runs SET superseded = json_insert(superseded, '$[#]', json(?)) WHERE id = ? AND superseded IS NOT NULL").run(JSON.stringify({ note: id, was: null, archived: true }), run);
        this.db.prepare("UPDATE notes SET archived = 1, absorbed = 1 WHERE id = ?").run(id);
      }
    });
  }

  /** Notes sleep archived as absorbed by a page that no current page cites any more: in use again. */
  private releaseAbsorbed(ids: string[]): void {
    for (const id of ids) {
      if (kindOf(id) !== "note") continue;
      const absorbed = this.db.prepare(`SELECT 1 FROM notes n WHERE n.id = ? AND n.archived = 1 AND n.absorbed = 1
        AND NOT EXISTS (SELECT 1 FROM citations c JOIN pages p ON 'p:' || p.slug = c.src WHERE c.dst = n.id AND p.archived = 0)`).get(id);
      if (absorbed) this.db.prepare("UPDATE notes SET archived = 0, absorbed = 0 WHERE id = ?").run(id);
    }
  }

  /**
   * Removes notes superseded before `before` (by when the replacing note was
   * written) that nothing cites but that note: no page or other note points
   * at them, so what they said lives on in the note that replaced them. No
   * tombstone, since nothing was forgotten on purpose. A user's own notes,
   * and notes a user edited or archived, stay. Returns how many went.
   */
  pruneSuperseded(before: string): number {
    this.checkAuthor("sleep");
    const ids = (this.db.prepare(`SELECT n.id, n.superseded_by AS by FROM notes n JOIN notes r ON r.id = n.superseded_by
      WHERE r.created_at < ? AND n.origin != 'user' AND n.archived = 0
      AND NOT EXISTS (SELECT 1 FROM citations c WHERE (c.dst = n.id OR c.dst = ?||n.id) AND c.src != n.superseded_by)
      AND NOT EXISTS (SELECT 1 FROM revisions v WHERE v.item = n.id AND v.author LIKE 'user:%')`).all(before, `${this.pool}/`) as { id: string; by: string }[]);
    this.tx(() => {
      for (const { id, by } of ids) {
        // A note this one had replaced now points at what replaced it.
        this.db.prepare("UPDATE notes SET superseded_by = ? WHERE superseded_by = ?").run(by, id);
        this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
        this.db.prepare("DELETE FROM revisions WHERE item = ?").run(id);
        this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
        this.db.prepare("DELETE FROM search WHERE id = ?").run(id);
        this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
      }
    });
    return ids.length;
  }

  /** Current notes (not superseded or archived) written at or after `since`, oldest first. */
  notesSince(since: string): Item[] {
    return (this.db.prepare("SELECT id FROM notes WHERE superseded_by IS NULL AND archived = 0 AND created_at >= ? ORDER BY created_at, rowid").all(since) as { id: string }[])
      .map((r) => this.get(r.id)!);
  }

  // Pages, WAKE and journal

  /** Creates or rewrites a page. Sleep may add to a user's page; only the user may change who it belongs to. */
  putPage(page: PageInput, author: Author): string {
    this.checkAuthor(author);
    if (!/^[a-z0-9][a-z0-9-]*$/.test(page.slug)) throw new Error("page slugs use lowercase letters, digits and '-'");
    const id = `p:${page.slug}`;
    const body: Body = { text: page.text, title: page.title, summary: page.summary, folders: page.folders ?? [] };
    if (this.load(id)) {
      this.edit(id, body, author);
      return id;
    }
    const at = now();
    return this.tx(() => {
      const stored = this.stored(body);
      this.db.prepare(`INSERT INTO pages (slug, title, summary, text, folders, origin, author, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(page.slug, stored.title, stored.summary, stored.text, JSON.stringify(stored.folders), originOf(author), author, at, at);
      this.written(id, stored, author, at);
      return id;
    });
  }

  /** Whether `id` can name a new note or page here: nothing holds it, and no note was deleted under it. */
  isFree(id: string): boolean {
    if (this.load(id)) return false;
    return kindOf(id) !== "note" || !this.db.prepare("SELECT 1 FROM tombstones WHERE id = ?").get(id);
  }

  /** An unused note ID, as `addNotes` makes them. */
  unusedNoteId(): string {
    return this.newId("n", "notes");
  }

  /** The note whose stored text is exactly what `text` would be stored as, if there is one: an import's duplicate. */
  noteWithText(text: string): string | undefined {
    const stored = removeSecrets(toStored(removeSecrets(text.trim()), this.c.owner));
    return (this.db.prepare("SELECT id FROM notes WHERE text = ?").get(stored) as { id: string } | undefined)?.id;
  }

  /** Whether page `slug` already holds `text`, as it would be stored. */
  pageHolds(slug: string, text: string): boolean {
    const r = this.db.prepare("SELECT text FROM pages WHERE slug = ?").get(slug) as { text: string } | undefined;
    return !!r && r.text === toStored(removeSecrets(text), this.c.owner);
  }

  /**
   * Writes an imported note or page under `id`, which must be free, as a
   * memory the user added, keeping its original creation time. `origin`
   * keeps one that came with a thread's or project's file as hers or
   * sleep's, so sleep goes on keeping it.
   */
  importMemory(id: string, body: Body, author: Author, createdAt?: string, origin: Origin = "user"): void {
    this.checkAuthor(author);
    if (this.c.mode !== "owner") throw new Error("only the memory browser imports memories");
    if (!this.isFree(id)) throw new Error(`${id} is already taken`);
    const at = now();
    const created = createdAt && !Number.isNaN(Date.parse(createdAt)) && createdAt < at ? new Date(createdAt).toISOString() : at;
    this.tx(() => {
      const stored = this.stored(body);
      if (!stored.text.trim()) throw new Error("an imported memory needs text");
      if (kindOf(id) === "note") {
        const about = this.foldAbout(stored.about ?? []);
        this.db.prepare("INSERT INTO notes (id, text, about, origin, author, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run(id, stored.text, about.join(", "), origin, author, created, at);
        this.written(id, { text: stored.text, about }, author, at);
      } else if (kindOf(id) === "page") {
        const slug = id.slice(2);
        if (!/^[a-z0-9][a-z0-9-]*$/.test(slug)) throw new Error("page slugs use lowercase letters, digits and '-'");
        const page = { ...stored, title: stored.title || slug, summary: stored.summary ?? "", folders: stored.folders ?? [] };
        this.db.prepare(`INSERT INTO pages (slug, title, summary, text, folders, origin, author, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
          .run(slug, page.title, page.summary, page.text, JSON.stringify(page.folders), origin, author, created, at);
        this.written(id, { text: page.text, title: page.title, summary: page.summary, folders: page.folders }, author, at);
      } else {
        throw new Error("only notes and pages can be imported");
      }
    });
  }

  putWake(text: string, author: Author): void {
    text = toStored(removeSecrets(text), this.c.owner);
    this.checkAuthor(author);
    if (this.load("wake")) return this.edit("wake", { text }, author);
    const at = now();
    this.tx(() => {
      this.db.prepare("INSERT INTO wake (id, text, updated_at) VALUES (1, ?, ?)").run(text, at);
      this.written("wake", { text }, author, at);
    });
  }

  /** `read`: the memories and conversations the dream was shown (IDs only, `dream_reads`), so it goes when one of them is deleted. */
  addJournal(text: string, author: Author, read: Iterable<string> = []): string {
    text = toStored(removeSecrets(text), this.c.owner);
    this.checkAuthor(author);
    return this.tx(() => {
      const id = this.newId("j", "journal");
      const at = now();
      this.db.prepare("INSERT INTO journal (id, text, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, text, at, at);
      const reads = new Set<string>();
      for (const raw of read) {
        // Her own pool's memories by their bare ID; a message as its thread.
        const own = raw.trim().startsWith(`${this.pool}/`) ? raw.trim().slice(this.pool.length + 1) : raw.trim();
        const prefix = /^(?:general|private)\//.exec(own)?.[0] ?? "";
        const bare = own.slice(prefix.length);
        if (kindOf(bare)) reads.add(prefix + (kindOf(bare) === "entry" ? `t:${bare.slice(2, bare.lastIndexOf("#"))}` : bare));
      }
      for (const r of reads) this.db.prepare("INSERT OR IGNORE INTO dream_reads (journal, id) VALUES (?, ?)").run(id, r);
      this.written(id, { text }, author, at);
      return id;
    });
  }

  // Sleep runs and items

  /** `startedAt`: when the run began, before its renamed-files step, so the night's changes include those edits. */
  startSleepRun(reason: SleepRunRecord["reason"], until: string, startedAt = now()): string {
    const id = this.newSleepId("s", "sleep_runs");
    this.db.prepare("INSERT INTO sleep_runs (id, reason, status, until, started_at, superseded) VALUES (?, ?, 'running', ?, ?, '[]')").run(id, reason, until, startedAt);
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
   * consolidate finished and that began before `before` (the watermark, also
   * after the newer ones are undone). Returns how many runs went.
   */
  pruneSleepRuns(before = sleepHistoryCutoff()): number {
    const id = (sql: string, ...args: string[]) => (this.db.prepare(sql).get(...args) as { id: string } | undefined)?.id;
    const floor = (this.db.prepare("SELECT id, phases FROM sleep_runs WHERE status != 'skipped' AND started_at < ? ORDER BY until DESC").all(before) as { id: string; phases: string }[])
      .find((r) => json<SleepRunRecord["phases"]>(r.phases).consolidate?.done)?.id;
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
    this.db.prepare("INSERT INTO sleep_runs (id, reason, status, skip_reason, until, started_at, finished_at, superseded) VALUES (?, ?, 'skipped', ?, ?, ?, ?, '[]')")
      .run(id, reason, skipReason, at, startedAt, at);
    return id;
  }

  addItem(run: string, item: { kind: SleepItem["kind"]; text: string; source?: string }): string {
    const text = toStored(removeSecrets(item.text.trim()), this.c.owner);
    if (!text) throw new Error("an item needs text");
    const id = this.newSleepId("i", "sleep_items");
    this.db.prepare("INSERT INTO sleep_items (id, run, kind, text, source, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, run, item.kind, text, item.source ?? null, now());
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
   * Takes a night back: every revision sleep wrote in the run but its
   * renamed-files respellings goes, a memory with none left goes without a
   * tombstone, the rest get their newest remaining revision back as their
   * text; the notes it marked replaced get back what replaced them before; its
   * items are dismissed. The run becomes skipped as `undone`, so the next sleep
   * covers its time again. Throws with the reason when it can't.
   */
  undoSleepRun(runId: string, author: Author): { removed: string[]; restored: string[] } {
    this.checkAuthor(author);
    if (!author.startsWith("user:")) throw new Error("only a person undoes a night");
    const plan = this.undoPlan(runId);
    if (plan.block) throw new Error(plan.block);
    const removed: string[] = [];
    const restored: string[] = [];
    this.tx(() => {
      const drop = this.db.prepare("DELETE FROM revisions WHERE id = ?");
      for (const [id, revs] of plan.items) {
        for (const r of revs) drop.run(r);
        const left = this.db.prepare("SELECT * FROM revisions WHERE item = ? ORDER BY id DESC LIMIT 1").get(id) as RevisionRow | undefined;
        if (left) {
          this.putBack(id, revisionBody(left.body), left.created_at);
          restored.push(id);
        } else {
          this.drop(id);
          removed.push(id);
        }
      }
      // What the night replaced gets back what replaced it before, newest change first; a note replaced by one that went is current again.
      for (const s of [...plan.superseded].reverse()) {
        if (s.archived) { this.db.prepare("UPDATE notes SET archived = 0, absorbed = 0 WHERE id = ?").run(s.note); continue; }
        const by = s.was && this.load(s.was) ? s.was : null;
        this.db.prepare("UPDATE notes SET superseded_by = ? WHERE id = ?").run(by, s.note);
      }
      for (const id of removed) if (kindOf(id) === "note") this.db.prepare("UPDATE notes SET superseded_by = NULL WHERE superseded_by = ?").run(id);
      // A page back at a version citing something since deleted or replaced comes up for a rewrite.
      for (const id of restored) {
        if (kindOf(id) !== "page") continue;
        // Citing something deleted is 2, as a deletion flags it, so the rewrite drops this version; only replaced, 1.
        const cites = (this.db.prepare("SELECT dst FROM citations WHERE src = ?").all(id) as { dst: string }[]).map((r) => r.dst);
        const flag = cites.some((dst) => this.db.prepare("SELECT 1 FROM tombstones WHERE id = ?").get(dst)) ? 2
          : cites.some((dst) => this.db.prepare("SELECT 1 FROM notes WHERE id = ? AND superseded_by IS NOT NULL").get(dst)) ? 1 : 0;
        this.db.prepare("UPDATE pages SET flagged = ? WHERE slug = ?").run(flag, id.slice(2));
      }
      this.db.prepare("UPDATE sleep_items SET dismissed = 1 WHERE run = ?").run(runId);
      this.db.prepare("UPDATE sleep_runs SET status = 'skipped', skip_reason = 'undone', superseded = '[]' WHERE id = ?").run(runId);
      this.optimize();
    });
    return { removed, restored };
  }

  /** What undoing `runId` would take back, per memory, and why it can't be, if it can't. */
  private undoPlan(runId: string): { block?: string; items: Map<string, number[]>; superseded: { note: string; was: string | null; archived?: boolean }[] } {
    const items = new Map<string, number[]>();
    const run = this.db.prepare("SELECT * FROM sleep_runs WHERE id = ?").get(runId) as (SleepRunRow & { superseded: string | null }) | undefined;
    if (!run) return { block: "There's no such night.", items, superseded: [] };
    if (this.undoableRun()?.id !== runId) {
      return { block: run.status === "running" ? "She's still asleep." : "Only the newest night can be undone.", items, superseded: [] };
    }
    // A run from before pool step 14, or made under a rollback, never recorded what it replaced.
    if (run.superseded === null) return { block: "That night was before nights could be undone.", items, superseded: [] };
    // The runs before it may be pruned, so undoing it could leave no watermark and the next sleep would cover everything.
    if (run.started_at < sleepHistoryCutoff()) return { block: `That night is more than ${SLEEP_HISTORY_DAYS} days old.`, items, superseded: [] };
    const superseded = json<{ note: string; was: string | null; archived?: boolean }[]>(run.superseded);
    const revs = this.db.prepare("SELECT * FROM revisions WHERE author = 'sleep' AND created_at >= ? AND created_at <= ? ORDER BY id")
      .all(run.started_at, run.finished_at) as RevisionRow[];
    // The renamed-files step's respellings record files the person renamed: they stay.
    // So does a rewrite that left deleted memory out: the version before it is gone, and held what was deleted.
    for (const r of revs) {
      const body = json<{ renamed?: unknown; forgot?: unknown }>(r.body);
      if (!body.renamed && !body.forgot) items.set(r.item, [...(items.get(r.item) ?? []), r.id]);
    }
    for (const [id, ids] of items) {
      if (this.db.prepare("SELECT 1 FROM revisions WHERE item = ? AND id > ?").get(id, ids[ids.length - 1])) {
        return { block: `${id} changed after that night: restore it from its History instead.`, items, superseded };
      }
    }
    // A memory the night made that something else cites can't go quietly.
    for (const [id, ids] of items) {
      const total = (this.db.prepare("SELECT count(*) AS n FROM revisions WHERE item = ?").get(id) as { n: number }).n;
      if (total > ids.length) continue;
      const by = (this.db.prepare("SELECT src FROM citations WHERE dst = ? OR dst = ?").all(id, `${this.pool}/${id}`) as { src: string }[]).find((c) => !items.has(c.src));
      if (by) return { block: `${by.src} cites ${id}, which that night wrote.`, items, superseded };
    }
    return { items, superseded };
  }

  private recordSuperseded(run: string, note: string, was: string | undefined): void {
    // A run that began before pool step 14 stays unrecorded (NULL), so a resumed one can't look complete.
    this.db.prepare("UPDATE sleep_runs SET superseded = json_insert(superseded, '$[#]', json(?)) WHERE id = ? AND superseded IS NOT NULL").run(JSON.stringify({ note, was: was ?? null }), run);
  }

  // Editing

  /**
   * Changes a memory. The new version is a revision; mention tokens are kept
   * and `{user}` is accepted; citations and the search index update with it.
   * Only the user may change what a user wrote.
   */
  /**
   * `renamed`: sleep respelling renamed files (applyRenames), which may change a user's words, since the user renamed
   * the file; the revision keeps the renames, so a user's words are known in their new spelling after it.
   */
  edit(id: string, change: Partial<Body>, author: Author, renamed?: Respelling[][]): void {
    this.checkAuthor(author);
    const item = this.load(id);
    if (!item) throw new Error(`no such memory: ${id}`);
    if (item.origin === "user" && item.kind === "note" && !author.startsWith("user:") && !renamed) {
      throw new Error("a memory a user added can only be changed by the user");
    }
    const body = this.stored({ ...bodyOf(item), ...change, ...(item.kind === "note" && change.about ? { about: this.foldAbout(change.about, id) } : {}) });
    // The renamed-files exception holds only for sleep, and only for exactly the respelling: no other word changes.
    if (renamed) {
      const respell = respeller(renamed);
      const old = bodyOf(item);
      const expected = this.stored({ ...old, text: respell(old.text), ...(old.summary !== undefined ? { summary: respell(old.summary) } : {}), ...(old.instructions !== undefined ? { instructions: respell(old.instructions) } : {}) });
      if (author !== "sleep" || JSON.stringify(body) !== JSON.stringify(expected)) throw new Error(`a renamed-files edit of ${id} may only respell its paths`);
    }
    if (item.kind === "page" && !author.startsWith("user:") && !renamed && this.instructionsBy !== author && (body.instructions ?? "") !== (item.instructions ?? "")) {
      throw new Error("a page's instructions can only be changed by the user");
    }
    // A page a user wrote or edited keeps their words: sleep may only add around them.
    const theirs = item.kind === "page" && !author.startsWith("user:") && !renamed ? this.userText(id) : undefined;
    if (theirs && !body.text.includes(theirs)) {
      throw new Error(`${id} has text a user wrote; keep it word for word and add around it, or ask about it instead`);
    }
    const at = now();
    const flag = item.kind === "page" ? (this.db.prepare("SELECT flagged FROM pages WHERE slug = ?").get(id.slice(2)) as { flagged: number }).flagged : 0;
    const forgot = flag === 2 && !renamed;
    this.tx(() => {
      switch (item.kind) {
        case "note":
          this.db.prepare("UPDATE notes SET text = ?, about = ?, updated_at = ? WHERE id = ?").run(body.text, (body.about ?? []).join(", "), at, id);
          break;
        case "page":
          // A respelling isn't a rewrite: a flagged page stays flagged.
          this.db.prepare("UPDATE pages SET text = ?, title = ?, summary = ?, folders = ?, instructions = ?, flagged = ?, updated_at = ? WHERE slug = ?")
            .run(body.text, body.title, body.summary, JSON.stringify(body.folders ?? []), body.instructions || null, renamed ? flag : 0, at, id.slice(2));
          break;
        case "journal":
          this.db.prepare("UPDATE journal SET text = ?, updated_at = ? WHERE id = ?").run(body.text, at, id);
          break;
        case "wake":
          this.db.prepare("UPDATE wake SET text = ?, updated_at = ? WHERE id = 1").run(body.text, at);
          break;
      }
      this.written(id, body, author, at, renamed);
      // The first version after a deletion flag replaces the one that held what was deleted: that one goes.
      if (forgot) this.keepOnlyNewest(id, true);
    });
  }

  /** Brings back an earlier version, as a new revision. */
  restore(id: string, revisionId: number, author: Author): void {
    const rev = this.revisions(id).find((r) => r.id === revisionId);
    if (!rev) throw new Error(`no revision ${revisionId} of ${id}`);
    // A page's version from before it had instructions has none: restoring it clears them, as the History showed.
    this.edit(id, kindOf(id) === "page" ? { ...rev.body, instructions: rev.body.instructions ?? "" } : rev.body, author);
  }

  /** She stops using it; it is kept, and can be brought back. */
  archive(id: string, archived: boolean, author: Author): void {
    this.checkAuthor(author);
    const table = { note: "notes", page: "pages" }[kindOf(id) as "note"];
    if (!table || !this.load(id)) throw new Error(`no such note or page: ${id}`);
    // A note archived or brought back by hand is no longer one sleep archived as absorbed.
    this.db.prepare(`UPDATE ${table} SET archived = ?${table === "notes" ? ", absorbed = 0" : ""} WHERE ${table === "pages" ? "slug" : "id"} = ?`)
      .run(archived ? 1 : 0, table === "pages" ? id.slice(2) : id);
    if (archived && table === "pages") this.releaseAbsorbed(this.cameFrom(id));
  }

  /** Removes the text and every revision, leaves a text-free tombstone, and flags pages that cited it. */
  delete(id: string, author: Author): void {
    this.checkAuthor(author);
    if (!this.load(id)) throw new Error(`no such memory: ${id}`);
    this.tx(() => this.deletingHistory(() => {
      this.remove(id, author, false);
      this.optimize();
    }));
  }

  /** Forgetting a topic: delete every memory the user picked from a search, at once. */
  deleteMany(ids: string[], author: Author): void {
    this.checkAuthor(author);
    this.tx(() => this.deletingHistory(() => {
      for (const id of ids) if (this.load(id)) this.remove(id, author, false);
      this.optimize();
    }));
  }

  // Internals

  /** The words a user wrote on a page, which sleep keeps word for word; undefined when no user wrote on it. */
  userWords(id: string): string | undefined {
    const theirs = this.userText(id);
    return theirs === undefined ? undefined : this.render(theirs);
  }

  /** The text of the latest version in which a user changed the text, if any. */
  private userText(id: string): string | undefined {
    const revs = this.db.prepare("SELECT body, author FROM revisions WHERE item = ? ORDER BY id").all(id) as { body: string; author: string }[];
    let theirs: string | undefined;
    let before: string | undefined;
    for (const r of revs) {
      const body = json<Body & { renamed?: Respelling[][]; theirs?: string }>(r.body);
      const text = body.text.trim();
      // A version whose older ones went for a deletion carries the user's words they protected.
      if (body.theirs !== undefined) theirs = body.theirs;
      if (r.author.startsWith("user:") && text !== before) theirs = text;
      // A renamed file respelled their words too: they stand in the new spelling from then on.
      else if (body.renamed && theirs !== undefined) theirs = respeller(body.renamed)(theirs).trim();
      before = text;
    }
    return theirs;
  }

  private newSleepId(prefix: "s" | "i", table: "sleep_runs" | "sleep_items"): string {
    let id: string;
    do id = `${prefix}:${new Date().toISOString().slice(0, 10).replaceAll("-", "")}-${randomBytes(4).toString("hex")}`;
    while (this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id));
    return id;
  }

  /**
   * What goes when memories (`ids`) or whole threads (`threads`, with their
   * entries) are deleted. A page whose current version cites one rests on
   * deleted memory: it is flagged for sleep to rewrite (2, which a supersede
   * never lowers), and its earlier versions go now; its current version stays
   * in use until the rewrite, which drops it (edit). Any other memory with an
   * earlier version citing one keeps only its newest version, unflagged, so no
   * History holds what was deleted.
   */
  private forgotten(ids: string[], threads: string[], since: string | undefined, author: Author): void {
    const flagged = new Set<string>();
    if (ids.length) for (const r of this.db.prepare("SELECT DISTINCT src FROM citations WHERE src LIKE 'p:%' AND dst IN (SELECT value FROM json_each(?))").all(JSON.stringify(ids)) as { src: string }[]) flagged.add(r.src);
    for (const t of threads) {
      for (const r of this.db.prepare("SELECT DISTINCT src FROM citations WHERE src LIKE 'p:%' AND (dst = ? OR (dst >= ? AND dst < ?))").all(`t:${t}`, `e:${t}#`, `e:${t}$`) as { src: string }[]) flagged.add(r.src);
    }
    for (const src of flagged) {
      if (!this.db.prepare("UPDATE pages SET flagged = 2 WHERE slug = ?").run(src.slice(2)).changes) continue;
      this.keepOnlyNewest(src, false);
    }
    // What a dream may have read of it, from `since` on (nothing, when nothing logged went). A dream is kept by thread, not
    // by entry: one that read any of a thread counts as having read what went from it. A page that rested on it counts too.
    if (since !== undefined && this.reached) {
      this.reached.author = author;
      for (const id of [...ids.map((i) => (kindOf(i) === "entry" ? `t:${i.slice(2, i.lastIndexOf("#"))}` : i)), ...threads.map((t) => `t:${t}`), ...flagged]) {
        const had = this.reached.ids.get(id);
        if (had === undefined || since < had) this.reached.ids.set(id, since);
      }
    }
    if (this.history) { this.history.ids.push(...ids); this.history.threads.push(...threads); }
    else this.dropHistory(ids, threads);
  }

  /** What a deletion in progress (`deletingHistory`) has removed so far, for one pass over the revisions at its end. */
  private history: { ids: string[]; threads: string[] } | undefined;
  /** How many passes over the revisions deletions have made: a test's count. */
  private historyScans = 0;

  /** Runs `fn`, a deletion, reading the stored revisions once at its end for every memory and thread it removed. */
  private deletingHistory<T>(fn: () => T): T {
    if (this.history) return fn();
    this.history = { ids: [], threads: [] };
    this.reached = { ids: new Map() };
    try {
      const out = fn();
      // The dreams that read what went go too. Each is a deleted memory in turn, with its own older versions and the
      // dreams that read it, so this repeats until none is found: every round deletes at least one journal entry.
      for (;;) {
        this.dropHistory(this.history.ids, this.history.threads);
        const dreams = this.dreamsThatRead(this.reached);
        if (!dreams.length) break;
        const author = this.reached.author!;
        this.history = { ids: [], threads: [] };
        this.reached = { ids: new Map() };
        for (const id of dreams) this.remove(id, author, true);
      }
      return out;
    } finally {
      this.history = undefined;
      this.reached = undefined;
    }
  }

  /**
   * What a deletion in progress takes from a dream's point of view: each memory and thread that went, and each page
   * that rested on one (now or in an earlier version), with the time from which a dream may have read it there
   * ("" for any time), and who deletes it.
   */
  private reached: { ids: Map<string, string>; author?: Author } | undefined;

  /**
   * The journal entries whose dream read any of what a deletion took (`dream_reads`), written since it first
   * existed: a dream cites nothing and can't be written again from what is left, so it goes with what it read.
   */
  private dreamsThatRead(r: { ids: Map<string, string>; author?: Author }): string[] {
    if (!r.ids.size || !r.author) return [];
    return (this.db.prepare(`SELECT DISTINCT d.journal AS id FROM dream_reads d JOIN journal j ON j.id = d.journal
      JOIN json_each(?) took ON took.key = d.id WHERE j.created_at >= took.value`).all(JSON.stringify(Object.fromEntries(r.ids))) as { id: string }[]).map((x) => x.id);
  }

  /** Deletes journal entries by plain code: a private pool's dreams that read general memory since deleted. Returns how many went. */
  forgetDreams(ids: string[], author: Author): number {
    this.checkAuthor(author);
    const there = ids.filter((id) => kindOf(id) === "journal" && this.load(id));
    if (there.length) this.tx(() => this.deletingHistory(() => { for (const id of there) this.remove(id, author, true); this.optimize(); }));
    return there.length;
  }

  /** Older versions citing what went: the citations table holds only current ones, so the stored bodies are read, narrowed by text first. */
  private dropHistory(ids: string[], threads: string[]): void {
    const gone = new Set(ids), inThreads = new Set(threads);
    const went = (dst: string) => gone.has(dst) || (dst.startsWith("t:") && inThreads.has(dst.slice(2)))
      || (dst.startsWith("e:") && inThreads.has(dst.slice(2, dst.lastIndexOf("#"))));
    if (!ids.length && !threads.length) return;
    this.historyScans++;
    // One pass over every body that cites anything, each read once for its citations: linear in their size, however many went.
    const items = new Set<string>();
    for (const r of this.db.prepare("SELECT item, body FROM revisions WHERE instr(body, '[') > 0").iterate() as Iterable<{ item: string; body: string }>) {
      if (!items.has(r.item) && citationsIn(revisionBody(r.body).text, this.pool).some(went)) items.add(r.item);
    }
    // A dream that read one of these read a version that rested on what went: from the earliest time any of it existed.
    const since = this.reached?.ids.size ? [...this.reached.ids.values()].sort()[0]! : undefined;
    for (const item of items) {
      this.keepOnlyNewest(item, false);
      if (since !== undefined && this.reached && (this.reached.ids.get(item) ?? "\uffff") > since) this.reached.ids.set(item, since);
    }
  }

  /**
   * Drops every revision of `id` but its newest, which carries the user's
   * protected words forward (`theirs`, read by userText) and, after a rewrite
   * that left deleted memory out, `forgot`, so undoing the night keeps it.
   */
  private keepOnlyNewest(id: string, forgot: boolean): void {
    const theirs = this.userText(id);
    const newest = this.db.prepare("SELECT id, body FROM revisions WHERE item = ? ORDER BY id DESC LIMIT 1").get(id) as { id: number; body: string } | undefined;
    if (!newest) return;
    this.db.prepare("DELETE FROM revisions WHERE item = ? AND id < ?").run(id, newest.id);
    const body = { ...json<Record<string, unknown>>(newest.body), ...(theirs !== undefined ? { theirs } : {}), ...(forgot ? { forgot: true } : {}) };
    this.db.prepare("UPDATE revisions SET body = ? WHERE id = ?").run(JSON.stringify(body), newest.id);
  }

  private remove(id: string, author: Author, forgettingThread: boolean): void {
    const item = this.load(id)!;
    if (item.origin === "user" && !author.startsWith("user:") && !forgettingThread) {
      throw new Error("a memory a user added can only be deleted by the user");
    }
    // Every source any version cited, so an edit that dropped a citation can't let the fact back in.
    const sources = [...new Set([...this.cameFrom(id), ...this.revisions(id).flatMap((r) => citationsIn(r.body.text, this.pool))])].sort();
    this.db.prepare("INSERT OR REPLACE INTO tombstones (id, kind, sources, deleted_by, deleted_at) VALUES (?, ?, ?, ?, ?)")
      .run(id, item.kind, JSON.stringify(sources), author, now());
    // A note or a dream said what it says from when it was written; a page or WAKE may have said it at any time.
    this.forgotten([id], [], item.kind === "note" || item.kind === "journal" ? item.createdAt : "", author);
    if (item.kind === "note") this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    if (item.kind === "page") this.db.prepare("DELETE FROM pages WHERE slug = ?").run(id.slice(2));
    if (item.kind === "journal") { this.db.prepare("DELETE FROM journal WHERE id = ?").run(id); this.db.prepare("DELETE FROM dream_reads WHERE journal = ?").run(id); }
    if (item.kind === "wake") this.db.prepare("DELETE FROM wake").run();
    this.db.prepare("DELETE FROM revisions WHERE item = ?").run(id);
    const cited = this.cameFrom(id);
    this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
    if (item.kind === "page") this.releaseAbsorbed(cited);
    this.db.prepare("DELETE FROM search WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM recalls WHERE id = ?").run(id);
  }

  /** An undone night: the memory holds `body` again, as of `at`, with no new revision. */
  private putBack(id: string, body: Body, at: string): void {
    switch (kindOf(id)) {
      case "note":
        this.db.prepare("UPDATE notes SET text = ?, about = ?, updated_at = ? WHERE id = ?").run(body.text, (body.about ?? []).join(", "), at, id);
        break;
      case "page":
        this.db.prepare("UPDATE pages SET text = ?, title = ?, summary = ?, folders = ?, instructions = ?, updated_at = ? WHERE slug = ?")
          .run(body.text, body.title, body.summary, JSON.stringify(body.folders ?? []), body.instructions || null, at, id.slice(2));
        break;
      case "journal":
        this.db.prepare("UPDATE journal SET text = ?, updated_at = ? WHERE id = ?").run(body.text, at, id);
        break;
      case "wake":
        this.db.prepare("UPDATE wake SET text = ?, updated_at = ? WHERE id = 1").run(body.text, at);
        break;
    }
    this.reindexed(id, body);
  }

  /** An undone night's own memory goes without a tombstone: nothing was forgotten on purpose. */
  private drop(id: string): void {
    if (kindOf(id) === "note") this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
    if (kindOf(id) === "page") this.db.prepare("DELETE FROM pages WHERE slug = ?").run(id.slice(2));
    if (kindOf(id) === "journal") { this.db.prepare("DELETE FROM journal WHERE id = ?").run(id); this.db.prepare("DELETE FROM dream_reads WHERE journal = ?").run(id); }
    if (kindOf(id) === "wake") this.db.prepare("DELETE FROM wake").run();
    this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
    this.db.prepare("DELETE FROM search WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
    this.db.prepare("DELETE FROM recalls WHERE id = ?").run(id);
  }

  /** Records a new version: a revision, its citations and its search row. */
  private written(id: string, body: Body, author: Author, at: string, renamed?: Respelling[][]): void {
    this.db.prepare("INSERT INTO revisions (item, body, author, created_at) VALUES (?, ?, ?, ?)").run(id, JSON.stringify(renamed ? { ...body, renamed } : body), author, at);
    this.reindexed(id, body);
  }

  /**
   * A memory's citations and search row, from its current text. A journal entry gets neither: the dream is for the
   * user to read on the Sleep page, and no search, recall or project filter reaches it (docs/sleep.md, "Dream").
   */
  private reindexed(id: string, body: Body): void {
    if (kindOf(id) === "journal") return;
    const before = (this.db.prepare("SELECT dst FROM citations WHERE src = ?").all(id) as { dst: string }[]).map((r) => r.dst);
    this.db.prepare("DELETE FROM citations WHERE src = ?").run(id);
    const cite = this.db.prepare("INSERT OR IGNORE INTO citations (src, dst) VALUES (?, ?)");
    for (const dst of citationsIn(body.text, this.pool)) if (dst !== id) cite.run(id, dst);
    const kind = kindOf(id)!;
    if (kind === "page") this.releaseAbsorbed(before);
    if (kind === "wake") return;
    const text = [body.title, body.summary, body.text, body.about?.join(" ")].filter(Boolean).join("\n");
    this.db.prepare("DELETE FROM search WHERE id = ?").run(id);
    this.index(id, kind, text);
  }

  /** A search row; a vector it had goes, so the embedder makes one from the new text. */
  private index(id: string, kind: Kind, text: string): void {
    this.db.prepare("INSERT INTO search (id, kind, text) VALUES (?, ?, ?)").run(id, kind, indexText(text));
    this.db.prepare("DELETE FROM vectors WHERE id = ?").run(id);
  }

  // Recall counts (docs/memory.md, "Recall counts")

  /**
   * Counts each note or page in `ids` once more for this hour, by how she reached it; other kinds are left out, and
   * rows older than 31 days go. IDs and numbers only: never a query or a memory's text.
   */
  countRecalls(ids: readonly string[], how: RecallHow, at = now()): void {
    const keep = [...new Set(ids)].filter((id) => { const k = kindOf(id.replace(/^(general|private)\//, "")); return k === "note" || k === "page"; });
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
   * Indexed items with no vector from `model`: a message by its spoken words
   * (a tool result or a message with none is listed with empty text, to be
   * marked skipped), a note, page or journal entry by its indexed text. The
   * entries of `excludeThreads` (local-only threads, when the model is a
   * cloud one) and the notes citing them are left out, as are sleep's
   * threads, which recall never shows.
   * `seen` and `row` are the index's text and row as read, for putVectors to check the item hasn't changed meanwhile.
   */
  unembedded(model: string, limit: number, excludeThreads: string[] = []): { id: string; kind: Kind; text: string; seen: string; row: number }[] {
    // json_each has an `id` column of its own, so the index's is named.
    const rows = this.db.prepare(`SELECT s.rowid AS row, s.id, s.kind, s.text FROM search s WHERE s.id NOT IN (SELECT id FROM vectors WHERE model = @model)
      AND s.id NOT LIKE 'e:sleep/%' AND NOT EXISTS (SELECT 1 FROM json_each(@threads) t WHERE s.id LIKE 'e:' || t.value || '#%')
      AND NOT (s.kind = 'note' AND EXISTS (SELECT 1 FROM citations c, json_each(@threads) t WHERE c.src = s.id AND (c.dst LIKE 'e:' || t.value || '#%' OR c.dst = 't:' || t.value))) LIMIT @limit`)
      .all({ model, threads: JSON.stringify(excludeThreads), limit }) as { row: number; id: string; kind: Kind; text: string }[];
    return rows.map((r) => {
      if (r.kind !== "entry") return { id: r.id, kind: r.kind, text: r.text.slice(0, EMBED_CHARS), seen: r.text, row: r.row };
      const [entry] = this.entryWindow(r.id, 0);
      const said = entry && ENTRY_ORIGIN[entry.role] ? this.saidText(r.id) : "";
      return { id: r.id, kind: r.kind, text: said.trim().slice(0, EMBED_CHARS), seen: r.text, row: r.row };
    });
  }

  /**
   * Stores vectors from `model`, dropping any other model's: one model, one index. A row with no vector marks an item
   * the model skips: one with nothing to embed, or, `refused`, one whose text the model refused. A row carrying `seen` and `row` (unembedded's) is stored only if the index still holds that text
   * there: an item deleted or rewritten while the model worked gets no vector, so none outlives its memory or describes
   * old words. The row makes it a point lookup; the id and text keep it right when FTS5 gives a freed row number again.
   */
  putVectors(model: string, rows: { id: string; kind: Kind; vec?: Float32Array; refused?: boolean; seen?: string; row?: number }[]): void {
    const put = this.db.prepare("INSERT OR REPLACE INTO vectors (id, kind, model, vec, refused) VALUES (?, ?, ?, ?, ?)");
    const current = this.db.prepare("SELECT 1 FROM search WHERE rowid = ? AND id = ? AND text = ?");
    this.db.transaction(() => {
      this.db.prepare("DELETE FROM vectors WHERE model != ?").run(model);
      for (const r of rows) {
        if (r.seen !== undefined && !current.get(r.row ?? -1, r.id, r.seen)) continue;
        put.run(r.id, r.kind, model, r.vec ? Buffer.from(r.vec.buffer, r.vec.byteOffset, r.vec.byteLength) : null, r.refused ? 1 : 0);
      }
    })();
  }

  /**
   * How many indexed items `model` has been through (a vector, or marked skipped), how many it refused of those, and
   * how many are left, over what the embedder embeds: sleep's threads, which recall never shows, don't count. A
   * local-only thread waiting for a local model counts as left.
   */
  vectorCount(model: string): { done: number; refused: number; left: number } {
    const { done, refused } = this.db.prepare("SELECT count(*) AS done, coalesce(sum(refused), 0) AS refused FROM vectors WHERE model = ? AND id NOT LIKE 'e:sleep/%'").get(model) as { done: number; refused: number };
    const total = (this.db.prepare("SELECT count(*) AS n FROM search WHERE id NOT LIKE 'e:sleep/%'").get() as { n: number }).n;
    return { done, refused, left: Math.max(0, total - done) };
  }

  /** Stored form: `{user}` becomes a token; existing tokens are kept as they are. */
  private stored(body: Body): Body {
    const s = (t: string | undefined) => (t === undefined ? undefined : toStored(removeSecrets(t), this.c.owner));
    citationsIn(body.text, this.pool); // general refuses to cite private
    return { ...body, text: s(body.text)!, title: s(body.title), summary: s(body.summary), about: body.about?.map(removeSecrets), folders: body.folders?.map(removeSecrets), ...(body.instructions ? { instructions: s(body.instructions.trim()) } : { instructions: undefined }) };
  }

  /** Merges old segments so deleted text doesn't linger in the index. */
  private optimize(): void {
    this.db.prepare("INSERT INTO search (search) VALUES ('optimize')").run();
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

  private newId(prefix: "n" | "j", table: "notes" | "journal"): string {
    const day = new Date().toISOString().slice(0, 10).replaceAll("-", "");
    let id: string;
    do id = `${prefix}:${day}-${randomBytes(4).toString("hex")}`;
    while (this.db.prepare(`SELECT 1 FROM ${table} WHERE id = ?`).get(id) || this.db.prepare("SELECT 1 FROM tombstones WHERE id = ?").get(id));
    return id;
  }

  /** Runs `fn` in one transaction: all of what it writes here, or none. */
  atomic<T>(fn: () => T): T {
    return this.tx(fn);
  }

  private tx<T>(fn: () => T): T {
    return this.db.inTransaction ? fn() : this.db.transaction(fn)();
  }
}

function cleanGoal(goal: string): string {
  const clean = goal.trim();
  if (clean.length > GOAL_LIMIT) throw new Error(`a goal has at most ${GOAL_LIMIT} characters`);
  return clean;
}

const originOf = (author: Author): Origin => (author.startsWith("user:") ? "user" : (author as Origin));

function bodyOf(item: Item): Body {
  const body: Body = { text: item.text };
  if (item.kind === "page") Object.assign(body, { title: item.title, summary: item.summary, folders: item.folders, ...(item.instructions ? { instructions: item.instructions } : {}) });
  if (item.kind === "note") body.about = item.about;
  return body;
}

interface ThreadRow { id: string; interface: Interface; parent: string | null; subagent?: number; child?: number; project?: number; goal?: string | null; title: string | null; hidden: number; unlogged: number; created_at: string }
interface EntryRow { thread: string; n: number; role: string; text: string; unlogged: number; orig: string | null; created_at: string }
interface NoteRow { text: string; about: string; origin: string; author: string; superseded_by: string | null; archived: number; created_at: string; updated_at: string }
interface PageRow { slug: string; title: string; summary: string; text: string; folders: string; instructions?: string | null; origin: string; author: string; archived: number; flagged: number; created_at: string; updated_at: string }
interface SleepRunRow { id: string; reason: string; status: string; skip_reason: string | null; until: string; phases: string; started_at: string; finished_at: string | null }
interface ItemRow { id: string; run: string; kind: string; text: string; source: string | null; thread: string | null; dismissed: number; created_at: string }
interface RevisionRow { id: number; item: string; body: string; author: string; created_at: string }
interface WatchRow { id: number; thread: string; repo: string; kind: ForgeKind; host: string; account: string; number: number; head: string | null; head_since: string; notified_heads: string; seen_reviews: string; webhook_at: string | null; created_at: string }

function toThread(r: ThreadRow): Thread {
  return {
    id: r.id, interface: r.interface, parent: r.parent ?? undefined, subagent: r.subagent === 1, child: r.child === 1,
    project: r.project === 1, ...(r.goal ? { goal: r.goal } : {}), title: r.title ?? undefined,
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
    ...(r.thread ? { thread: r.thread } : {}), dismissed: r.dismissed === 1, createdAt: r.created_at,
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

/** A tag with case, spaces, hyphens and underscores folded away: "UI review" and "ui-review" are one tag. */
export const tagKey = (tag: string) => tag.toLowerCase().replace(/[\s_-]+/g, "");
