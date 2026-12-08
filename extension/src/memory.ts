import type { PinnedText } from "./assemble.ts";
import { kindOf, lookPointer, projectSection, readView, resolve, searchView, type Hit, type RecallHow, type SearchOptions, type PoolView, type Profile, type StoredEntry, type Item } from "@lyrica/core";

/** What memory contributes to the prompt. Every field is optional. */
export interface MemorySections {
  /** Said when the thread isn't logged, so she doesn't promise to remember. */
  notice?: string;
  wake?: string;
  /** The person's own page, `p:about-user`: private first, then general. */
  about?: string;
  pageIndex?: string;
  /** Pages about the thread's granted folders. */
  folders?: string;
  /** The thread's pinned messages, oldest first. */
  pinned?: PinnedText[];
  /** In a project chat or one of its threads: the goal, the project page, notes since the last sleep, and (in the chat) its threads. */
  project?: string;
  recall?: string;
  /** The item from sleep this thread was started from: she opens with it. No other thread sees items. */
  opening?: string;
  lastTalk?: Date;
}

export interface MemoryContext {
  threadId: string;
  code?: boolean;
  /** The person she's talking with, for "added by" labels. */
  user: { id: string; profile: Profile };
  folders: string[];
  /** Memories this thread must not see (sleep's wake phase never sees dreams). */
  hide?: (id: string) => boolean;
  /** In a project chat: its threads, one line each, from lyricad. */
  projectThreads?: () => string | undefined;
  /** Her name, left out of automatic recall: nearly everything mentions it. */
  name?: string;
  /** The user's message or a recall query as a vector, for hits by meaning; undefined (or a throw) means keywords alone. */
  embed?: (text: string) => Promise<{ model: string; values: Float32Array } | undefined>;
  /**
   * For automatic recall: how much each text is about the message, 0 to 1 in order, from the Reranking model. Absent,
   * undefined or a throw means no reranker now, and recall shows its hits as found.
   */
  rerank?: (message: string, texts: string[]) => Promise<number[] | undefined>;
  /** Count the notes and pages she reaches, for Status's Memory use card. Off for sleep's threads. */
  countRecalls?: boolean;
  /** Told the IDs of every memory and message this thread is shown (recall, read_memory, its own page about the user): a dream keeps them. */
  reached?: (ids: string[]) => void;
}

/**
 * Counts the notes and pages she reached (docs/memory.md, "Recall counts"): IDs and numbers only, never in an unlogged
 * thread, and a failed count never holds up a turn.
 */
export function countRecalls(view: PoolView, ids: readonly string[], how: RecallHow, ctx: Pick<MemoryContext, "threadId" | "countRecalls">): void {
  if (!ctx.countRecalls || !ids.length) return;
  try {
    if (view.own.getThread(ctx.threadId)?.unlogged) return;
    // Her own pool's memories are counted by their bare ID.
    view.own.countRecalls(ids.map((id) => { const t = id.trim(); return t.startsWith(`${view.pool}/`) ? t.slice(view.pool.length + 1) : t; }), how);
  } catch {
    // A count is telemetry: the turn goes on without it.
  }
}

/** The query's vector, or nothing: an embedding model that is away or slow never holds up a turn. */
export async function queryVector(ctx: Pick<MemoryContext, "embed">, text: string): Promise<{ model: string; values: Float32Array } | undefined> {
  if (!ctx.embed || !text.trim()) return undefined;
  try {
    return await ctx.embed(text);
  } catch {
    return undefined;
  }
}

export const UNLOGGED_NOTICE =
  "This thread isn't being remembered: nothing said here goes into memory, and you can't save notes. " +
  "You can still read what you already remember. Don't promise to remember anything from it.";

const RECALL_HITS = 5;
/** With a reranker, the hits it reads to choose those from. */
const RERANK_FROM = 10;
/**
 * A hit the reranker scores below this isn't about the message and isn't shown. Measured on a real memory of 1,937
 * items against a larger model's verdicts (docs/briefs/recall-rerank.md): from 0.7 to 0.9 the bar keeps the same
 * memories, so it sits in the middle of that stretch. At 0.98, where it was first set, a memory plainly about its
 * message scored 0.885 and 0.956 on a deployment and was dropped.
 */
const RERANK_BAR = 0.8;

/**
 * Automatic recall's last step: of the hits found, those the reranker says are about the message, the surest first,
 * so fewer than five come up, or none. Without a reranker, or when it is away or slow, the first five as found.
 */
export async function aboutMessage<H extends Hit>(ctx: Pick<MemoryContext, "rerank">, message: string, found: H[]): Promise<Omit<H, "text">[]> {
  const plain = (hits: H[]) => hits.slice(0, RECALL_HITS).map(({ text: _text, ...h }) => h);
  if (!ctx.rerank || !found.length) return plain(found);
  let scores: number[] | undefined;
  try {
    scores = await ctx.rerank(message, found.map((h) => h.text ?? h.snippet));
  } catch {
    return plain(found);
  }
  if (scores?.length !== found.length) return plain(found);
  const sure = scores;
  return plain(found.map((h, i) => ({ h, score: sure[i]! })).filter((x) => x.score >= RERANK_BAR).sort((a, b) => b.score - a.score).map((x) => x.h));
}
/** In a message of three words or more, an automatic recall hit holds two of them, and words common in her memory don't count, so filler doesn't bring up an unrelated conversation. */
const RECALL_WORDS = 2;

const words = (t: string) => new Set(t.toLowerCase().replace(/\[[^[\]]*\]/g, " ").replace(/\{user[^{}]*\}/g, " user ").match(/[\p{L}\p{N}]+/gu) ?? []);
/** Two notes are the same words, ignoring case, citations and spacing. */
export function sameText(a: string, b: string): boolean {
  // A stored mention token and a written {user} are the same person.
  const norm = (t: string) => t.toLowerCase().replace(/\[\[u:[^[\]]*\]\]|\{user[^{}]*\}/g, " user ").replace(/\[[^[\]]*\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return norm(a) === norm(b);
}

/** Two notes say the same thing: most of their words are shared. */
export function nearCopy(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

/** The page about the person she's talking with. A user can write it; sleep keeps it up. */
export const ABOUT_USER_PAGE = "p:about-user";

/** Reads WAKE, the about-user page, the page index, folder pages and this message's recall hits from the view. */
export async function memorySections(view: PoolView, prompt: string, ctx: MemoryContext): Promise<MemorySections> {
  const { own } = view;
  const index = own.pageIndex().filter((p) => !ctx.hide?.(p.id)).map((p) => `- [${p.id}] ${p.title}: ${p.summary}`).join("\n");
  const stores = [{ prefix: "", store: own }, ...view.reads.map((store) => ({ prefix: `${store.pool}/`, store }))];
  const folderPages = stores.flatMap(({ prefix, store }) => store.forFolders(ctx.folders).map((p) => ({ ...p, id: prefix + p.id }))).filter((p) => !ctx.hide?.(p.id));
  const vector = await queryVector(ctx, prompt);
  const found = prompt.trim() ? search(view, prompt, { current: true, said: true, pages: true, limit: ctx.rerank ? RERANK_FROM : RECALL_HITS, text: !!ctx.rerank, minWords: RECALL_WORDS, shortUser: SHORT_SAID, skip: ctx.name ? [ctx.name] : undefined, excludeThread: ctx.threadId, fromThread: ctx.code ? codeMemoryThread(view, ctx.threadId) : ctx.threadId, ...(ctx.code ? { only: { project: true, about: "working" } } : {}), ...(vector ? { vector } : {}) }, ctx.hide) : [];
  // The reranker reads a past message with its thread and what it answered, as she will.
  const hits = await aboutMessage(ctx, prompt, inContext(view, found, ctx.hide).map((h) => ({ ...h, ...(h.text !== undefined ? { text: contextText(h) } : {}) })));
  countRecalls(view, hits.map((h) => h.id), "recalled", ctx);
  const aboutPages = ctx.code ? [] : stores.filter(({ prefix, store }) => !ctx.hide?.(prefix + ABOUT_USER_PAGE) && store.get(ABOUT_USER_PAGE)?.archived === false).map(({ prefix }) => prefix + ABOUT_USER_PAGE);
  ctx.reached?.([...hits.map((h) => h.id), ...folderPages.map((p) => p.id), ...aboutPages]);
  const item = own.itemForThread(ctx.threadId);
  return {
    notice: own.getThread(ctx.threadId)?.unlogged ? UNLOGGED_NOTICE : undefined,
    wake: ctx.code || ctx.hide?.("wake") ? undefined : own.getWake(),
    // The thread's own pool comes first; the about section's budget cuts whatever doesn't fit.
    about: ctx.code ? undefined : stores.filter(({ prefix }) => !ctx.hide?.(prefix + ABOUT_USER_PAGE)).map(({ store }) => store.get(ABOUT_USER_PAGE)).filter((p) => p && !p.archived)
      .map((p) => p!.text.trim()).filter(Boolean).join("\n\n") || undefined,
    pageIndex: ctx.code ? undefined : index || undefined,
    folders: folderPages.map((p) => `<page id="${p.id}" title="${p.title}">\n${p.text}\n</page>`).join("\n\n") || undefined,
    pinned: pinnedOf(own, ctx.threadId),
    project: projectSection(own, ctx.code ? codeMemoryThread(view, ctx.threadId) : ctx.threadId, ctx.projectThreads),
    recall: hits.map((h) => formatHit(h, ctx.user)).join("\n") || undefined,
    opening: !ctx.code && item ? `You're starting this conversation. Bring this up, in your own words: ${item.text}${item.source ? ` [${item.source}]` : ""}` : undefined,
    lastTalk: own.lastUserMessage(),
  };
}

/** A thread's pinned messages, for the pinned section: only the user's messages and her replies. */
export function pinnedOf(store: Pick<PoolView["own"], "pins">, threadId: string): PinnedText[] | undefined {
  const pins = store.pins(threadId).filter((p) => (p.role === "user" || p.role === "assistant") && p.text.trim())
    .map((p) => ({ id: p.id, role: p.role, text: p.text }));
  return pins.length ? pins : undefined;
}

/**
 * The words of the user's local-only threads, for a General thread or sleep that may call a cloud model: their
 * entries, the threads themselves, and notes citing them (a note saved in one cites its message). Undefined when
 * nothing is kept out. Private memory needs none: its threads never call a cloud model.
 */
export function localOnlyWords(view: PoolView, threads: readonly string[]): ((id: string) => boolean) | undefined {
  if (view.pool !== "general" || !threads.length) return undefined;
  const local = new Set(threads);
  const inLocal = (ref: string) => {
    const kind = kindOf(ref);
    return kind === "entry" ? local.has(ref.slice(2, ref.lastIndexOf("#"))) : kind === "thread" && local.has(ref.slice(2));
  };
  return (id) => {
    const bare = id.trim().replace(/^general\//, "");
    return inLocal(bare) || (kindOf(bare) === "note" && view.own.cameFrom(bare).some(inLocal));
  };
}

/** Hidden by any of them. */
export function hiddenBy(...hides: (((id: string) => boolean) | undefined)[]): ((id: string) => boolean) | undefined {
  const all = hides.filter((h): h is (id: string) => boolean => !!h);
  return all.length > 1 ? (id) => all.some((h) => h(id)) : all[0];
}

/** searchView, minus what the thread must not see. */
export function search(view: PoolView, query: string, opts: SearchOptions, hide?: (id: string) => boolean): Hit[] {
  if (!hide) return searchView(view, query, opts);
  const limit = opts.limit ?? 8;
  return searchView(view, query, { ...opts, hide, limit: limit * 4 }).filter((h) => !hide(h.id)).slice(0, limit);
}

/** A hit with where a past message was said: its thread's title and, for a short one, the message it answered. */
export interface Recalled extends Hit {
  thread?: string;
  answered?: { role: "user" | "assistant"; text: string };
}

/**
 * A message this short, not a question, is a reply ("Yes, it is completely clean.") that means nothing without what it
 * answered. The user's own such messages are left out of automatic recall (`shortUser`): they direct their own thread.
 */
const SHORT_SAID = 120;
/** How much of the answered message comes along: its end, where a question usually is. */
const ANSWERED_CHARS = 200;

/**
 * Past messages among the hits, given their thread's title and, when short, what they answered, so a reply from
 * another conversation isn't read as being about this one. A thread the view must not see adds nothing.
 */
export function inContext(view: PoolView, hits: Hit[], hide?: (id: string) => boolean): Recalled[] {
  return hits.map((h) => {
    if (h.kind !== "entry") return h;
    const found = resolve(view, h.id);
    const thread = found && /^e:(.+)#\d+$/.exec(found.id)?.[1];
    if (!found || !thread) return h;
    const prefix = h.id.slice(0, h.id.length - found.id.length);
    const title = found.store.getThread(thread)?.title?.replace(/\s+/g, " ").trim();
    // A question opens its own topic; a short answer needs what it answered.
    const reply = h.snippet.length <= SHORT_SAID && !h.snippet.startsWith("…") && !h.snippet.endsWith("…") && !h.snippet.endsWith("?");
    const before = reply ? found.store.answered(found.id) : undefined;
    const answered = before && !hide?.(prefix + before.id) ? { role: before.role, text: tail(before.text, ANSWERED_CHARS) } : undefined;
    return { ...h, ...(title ? { thread: title } : {}), ...(answered ? { answered } : {}) };
  });
}

function tail(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `…${flat.slice(flat.length - max).trimStart()}`;
}

/** What the reranker reads for a hit: the thread and the answered message before the hit's own words. */
function contextText(h: Recalled): string {
  return [h.thread && `Thread: ${h.thread}`, h.answered && `Replying to: ${h.answered.text}`, h.text ?? h.snippet].filter(Boolean).join("\n");
}

/**
 * One recall hit: `[id] (entry by Ada, 2026-10-12, thread "Fixing the bike") snippet (replying to you: "…")`,
 * `(your journal, …)`, `(note, …, added by Sam)`.
 */
export function formatHit(h: Recalled, user: MemoryContext["user"]): string {
  const labels = [kindLabel(h, user), h.at?.slice(0, 10), h.thread && `thread "${h.thread}"`, authorLabel(h.author, user), h.supersededBy && `superseded by ${h.supersededBy}`].filter(Boolean);
  const answered = h.answered && ` (replying to ${h.answered.role === "assistant" ? "you" : user.profile.displayName}: "${h.answered.text}")`;
  return `[${h.id}] (${labels.join(", ")}) ${h.snippet}${answered ?? ""}`;
}

/** Who said a recalled message, and that a journal entry is her own, so hits from different speakers don't blend. */
function kindLabel(h: Hit, user: MemoryContext["user"]): string {
  if (h.kind === "entry") return h.origin === "user" ? `entry by ${user.profile.displayName}` : h.origin === "lyrica" ? "entry by you" : "tool result";
  return h.kind === "journal" ? "your journal" : h.kind;
}

function authorLabel(author: string | undefined, user: MemoryContext["user"]): string | undefined {
  if (!author?.startsWith("user:")) return undefined;
  return `added by ${author === `user:${user.id}` ? user.profile.displayName : "a user"}`;
}

/**
 * A memory or a stretch of a past thread, as `read_memory` shows it, with the ID it was found under
 * (`general/…` when her own pool didn't hold the bare ID); no ID when nothing was found.
 */
export function readMemory(view: PoolView, asked: string, ctx: Pick<MemoryContext, "threadId" | "user" | "hide">, page?: "back" | "on"): { id?: string; text: string } {
  const { id, found } = readAnywhere(view, asked.trim(), ctx.threadId, page);
  const text = found && !ctx.hide?.(id) ? shown(view, id, found, ctx) : undefined;
  return text ? { id, text } : { text: `Nothing found for ${asked}.` };
}

function shown(view: PoolView, id: string, found: NonNullable<ReturnType<typeof readView>>, ctx: Pick<MemoryContext, "user" | "hide">): string | undefined {
  // Entries read from another pool keep its prefix, so an ID she copies from them opens again.
  const prefix = /^(?:general|private)\//.exec(id)?.[0] ?? "";
  if (found.entries) return found.entries.filter((e) => !ctx.hide?.(prefix + e.id)).map((e) => formatEntry({ ...e, id: prefix + e.id })).join("\n\n") || undefined;
  const item = found.item as Item;
  const { store } = resolve(view, id)!;
  const head = [item.kind, item.title, authorLabel(item.author, ctx.user), item.supersededBy && `superseded by ${item.supersededBy}`,
    item.archived && "archived", `updated ${item.updatedAt.slice(0, 10)}`].filter(Boolean).join(", ");
  const lines = [`[${id}] (${head})`, item.text];
  const from = store.cameFrom(item.id);
  // Private memory that cites general memory lives in the private store.
  const usedIn = [...store.usedIn(item.id), ...(store === view.own ? [] : view.own.usedIn(`${store.pool}/${item.id}`))];
  if (from.length) lines.push(`Came from: ${from.join(", ")}`);
  if (usedIn.length) lines.push(`Used in: ${usedIn.join(", ")}`);
  return lines.join("\n");
}

/**
 * `readView`, and for a bare ID her own pool doesn't hold, the pools her view also reads: recall shows
 * a general memory in a private thread as `general/…`, and a model often drops the prefix when it opens one.
 * Only the view's own reads are tried, so this reaches nothing recall couldn't. The ID it was found under is returned.
 */
function readAnywhere(view: PoolView, id: string, fromThread: string, page?: "back" | "on"): { id: string; found: ReturnType<typeof readView> } {
  const found = readView(view, id, fromThread, page);
  if (found || /^(?:general|private)\//.test(id)) return { id, found };
  for (const store of view.reads) {
    const there = readView(view, `${store.pool}/${id}`, fromThread, page);
    if (there) return { id: `${store.pool}/${id}`, found: there };
  }
  return { id, found };
}

/** One entry of a past thread, cut as `read_memory` cuts it. */
export function formatEntry(e: StoredEntry): string {
  const text = lookPointer(e.text) ?? (e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text);
  return `[${e.id}] ${e.role} (${e.createdAt.slice(0, 16).replace("T", " ")}): ${text || "(no text)"}`;
}

/** Subagents use their nearest ordinary ancestor’s project through their existing thread view. */
export function codeMemoryThread(view: PoolView, threadId: string): string {
  let thread = view.own.getThread(threadId);
  while (thread?.subagent && thread.parent) thread = view.own.getThread(thread.parent);
  return thread?.id ?? threadId;
}

/**
 * The first of this thread's stored entries still in her context: entries
 * before it went into a compaction's summary. Undefined before any compaction.
 */
export function keptFrom(view: PoolView, branch: { type: string; firstKeptEntryId?: string }[], threadId: string): number | undefined {
  const compaction = branch.findLast((e) => e.type === "compaction");
  return compaction?.firstKeptEntryId ? view.own.entryNumber(threadId, compaction.firstKeptEntryId) : undefined;
}

/** Her pointer to what a compaction took out of context, in her prompt until the next one. */
export const earlierText = (threadId: string, kept: number) =>
  `This thread's messages before the summary are stored as e:${threadId}#1 to e:${threadId}#${kept - 1}. recall searches them; read_memory opens one with what was said around it, and pages back or on from it.`;
