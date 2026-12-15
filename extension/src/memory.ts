import type { PinnedText } from "./assemble.ts";
import { ABOUT_USER, kindOf, lookPointer, pageText, projectSection, readView, resolve, scopeOf, searchView, type Hit, type RecallHow, type SearchOptions, type PoolView, type Profile, type Scope, type StoredEntry, type Item } from "@lyrica/core";

/** What memory contributes to the prompt. Every field is optional. */
export interface MemorySections {
  /** Said when the thread isn't logged, so the agent doesn't promise to remember. */
  notice?: string;
  /** Outside projects only: a project's thread has no WAKE. */
  wake?: string;
  /** The page about the person, whole: private first, then general. In a project only with its Outside memory on. */
  about?: string;
  /** The titles and one-line summaries of the pages this thread's scope reads. */
  pageIndex?: string;
  /** The thread's pinned messages, oldest first. */
  pinned?: PinnedText[];
  /** In a project chat or one of its threads: the user's instructions, (in the chat) its threads, and its main page. */
  project?: string;
  /** Page sections about the message: only on a thread's first message and the first after a compaction. */
  recall?: string;
  /** The item from sleep this thread was started from: the agent opens with it. No other thread sees items. */
  opening?: string;
  lastTalk?: Date;
}

export interface MemoryContext {
  threadId: string;
  /** The person the agent is talking with, for "added by" labels. */
  user: { id: string; profile: Profile };
  /** Memories this thread must not see (a local-only thread's words, for a thread that may call a cloud model). */
  hide?: (id: string) => boolean;
  /** In a project chat: its threads, one line each, from lyricad. */
  projectThreads?: () => string | undefined;
  /**
   * The user's message or a recall query as a vector from the Embeddings model. Undefined (or a throw) means there is
   * none now: the search is by words alone, and its result says so.
   */
  embed?: (text: string) => Promise<{ model: string; values: Float32Array } | undefined>;
  /**
   * For automatic recall: how much each text is about the message, 0 to 1 in order, from the Reranking model. Absent,
   * undefined or a throw means no reranker now, and recall shows its hits as found.
   */
  rerank?: (message: string, texts: string[]) => Promise<number[] | undefined>;
  /** Sleep's sessions only: the scope a Tidy works in, in place of the thread's own. */
  scope?: () => Scope;
  /** Count the lines and pages the agent reaches, for Status's Memory use card. Off for sleep's threads. */
  countRecalls?: boolean;
  /** Told the IDs of every memory and message this thread is shown (recall, read_memory, its own page about the user): a dream keeps them. */
  reached?: (ids: string[]) => void;
}

/** Where the thread reads: its own scope, or the one sleep gave its session. */
export const scopeFor = (view: PoolView, ctx: Pick<MemoryContext, "threadId" | "scope">): Scope => ctx.scope?.() ?? scopeOf(view, ctx.threadId);

/**
 * Counts the lines and pages the agent reached (docs/memory.md, "Recall counts"): IDs and numbers only, never in an
 * unlogged thread, and a failed count never holds up a turn.
 */
export function countRecalls(view: PoolView, ids: readonly string[], how: RecallHow, ctx: Pick<MemoryContext, "threadId" | "countRecalls">): void {
  if (!ctx.countRecalls || !ids.length) return;
  try {
    if (view.own.getThread(ctx.threadId)?.unlogged) return;
    // Its own pool's memories are counted by their bare ID.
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

/**
 * Said with a search made without the Embeddings model: memory needs it, and a search by words alone misses what is
 * worded differently, so the agent is told rather than left to think nothing is there (docs/memory.md, "Search").
 */
export const WORDS_ONLY = "(Searched by words only: the Embeddings model isn't answering, so a memory worded differently may be missed. Try other words before saying you don't remember.)";

export const UNLOGGED_NOTICE =
  "This thread isn't being remembered: nothing said here goes into memory, and you can't save to it. " +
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

/** Whether two lines are the same words, ignoring case, citations and spacing. */
export function sameText(a: string, b: string): boolean {
  // A stored mention token and a written {user} are the same person.
  const norm = (t: string) => t.toLowerCase().replace(/\[\[u:[^[\]]*\]\]|\{user[^{}]*\}/g, " user ").replace(/\[[^[\]]*\]/g, " ").replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return norm(a) === norm(b);
}

const words = (t: string) => new Set(t.toLowerCase().replace(/\[[^[\]]*\]/g, " ").replace(/\{user[^{}]*\}/g, " user ").match(/[\p{L}\p{N}]+/gu) ?? []);

/** Two texts say much the same thing: most of their words are shared. */
export function nearCopy(a: string, b: string): boolean {
  const x = words(a), y = words(b);
  if (!x.size || !y.size) return false;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both) >= 0.6;
}

/** How many lines each way of a recalled line come with it. */
const SECTION_RADIUS = 1;

/**
 * What memory gives a turn, from the thread's scope (docs/memory.md, "What a conversation is given"): outside projects
 * WAKE, the page about the user and the page index; in a project its instructions, main page and page index, and what
 * a thread outside projects reads only with the project's Outside memory on. With `recall` (the thread's first message,
 * or the first after a compaction), the page sections about `prompt`.
 */
export async function memorySections(view: PoolView, prompt: string, ctx: MemoryContext & { recall: boolean }): Promise<MemorySections> {
  const { own } = view;
  const at = scopeFor(view, ctx);
  const shown = (id: string) => !ctx.hide?.(id);
  const outside = at.stores.filter((s) => s.areas.includes(null));
  const mainPage = at.project && own.mainPageOf(at.project)?.id;
  const index = at.stores.flatMap(({ prefix, store, areas }) => [
    // A project's main page is in its project section, whole.
    ...store.pageIndex(areas).filter((p) => !(prefix === "" && p.id === mainPage) && shown(prefix + p.id)).map((p) => `- [${prefix}${p.id}] ${p.title}: ${p.summary}`),
    ...(areas.includes(null) ? store.projectsIndex().filter((p) => !(prefix === "" && p.project === at.project)).map((p) => `- Project "${p.title}"${p.summary ? `: ${p.summary}` : ""}`) : []),
  ]).join("\n");
  const about = outside.filter(({ prefix }) => shown(prefix + ABOUT_USER)).flatMap(({ prefix, store }) => {
    const text = pageText((store.get(ABOUT_USER)?.lines ?? []).filter((l) => shown(prefix + l.id)));
    return text ? [{ id: prefix + ABOUT_USER, text }] : [];
  });
  const recalled = ctx.recall && prompt.trim() ? await recallSections(view, at, prompt, ctx) : undefined;
  ctx.reached?.([...(recalled?.ids ?? []), ...about.map((p) => p.id)]);
  const item = own.itemForThread(ctx.threadId);
  return {
    notice: own.getThread(ctx.threadId)?.unlogged ? UNLOGGED_NOTICE : undefined,
    wake: at.project || !shown("wake") ? undefined : own.getWake(),
    about: about.map((p) => p.text).join("\n\n") || undefined,
    pageIndex: index || undefined,
    pinned: pinnedOf(own, ctx.threadId),
    project: projectSection(own, ctx.threadId, ctx.projectThreads, ctx.hide),
    recall: recalled?.text,
    opening: item ? `You're starting this conversation. Bring this up, in your own words: ${item.text}${item.source ? ` [${item.source}]` : ""}` : undefined,
    lastTalk: own.lastUserMessage(),
  };
}

/**
 * Automatic recall: the lines nearest the message, each shown as its section of its page (the lines around it), so a
 * fact comes with its subject. Lines of one page come as one section. Never a past message: `recall` finds those.
 */
async function recallSections(view: PoolView, at: Scope, prompt: string, ctx: MemoryContext): Promise<{ text?: string; ids: string[] }> {
  const vector = await queryVector(ctx, prompt);
  const found = search(at, prompt, { kinds: ["line"], limit: ctx.rerank ? RERANK_FROM : RECALL_HITS, text: !!ctx.rerank, ...(vector ? { vector } : {}) }, ctx.hide);
  const hits = await aboutMessage(ctx, prompt, found);
  countRecalls(view, hits.map((h) => h.id), "recalled", ctx);
  const pages = new Map<string, { title: string; lines: Map<string, string> }>();
  for (const h of hits) {
    const found = resolve(at, h.id);
    const section = found?.store.pageSection(found.id, SECTION_RADIUS);
    if (!found || !section) continue;
    const key = found.prefix + section.page;
    const page = pages.get(key) ?? { title: section.title, lines: new Map<string, string>() };
    for (const l of section.lines) if (!ctx.hide?.(found.prefix + l.id)) page.lines.set(found.prefix + l.id, l.text);
    pages.set(key, page);
  }
  const text = [...pages].map(([id, p]) => `[${id}] "${p.title}"\n${[...p.lines].map(([line, words]) => `- [${line}] ${words}`).join("\n")}`).join("\n\n");
  return { text: [text, text && !vector ? WORDS_ONLY : ""].filter(Boolean).join("\n\n") || undefined, ids: hits.map((h) => h.id) };
}

/** A thread's pinned messages, for the pinned section: only the user's messages and the agent's replies. */
export function pinnedOf(store: Pick<PoolView["own"], "pins">, threadId: string): PinnedText[] | undefined {
  const pins = store.pins(threadId).filter((p) => (p.role === "user" || p.role === "assistant") && p.text.trim())
    .map((p) => ({ id: p.id, role: p.role, text: p.text }));
  return pins.length ? pins : undefined;
}

/**
 * The words of the user's local-only threads, for a General thread or sleep that may call a cloud model: their
 * entries, the threads themselves, lines citing them (a line saved in one cites its message), and a page that holds
 * only such lines. Undefined when
 * nothing is kept out. Private memory needs none: its threads never call a cloud model.
 */
export function localOnlyWords(view: PoolView, threads: readonly string[]): ((id: string) => boolean) | undefined {
  if (view.pool !== "general" || !threads.length) return undefined;
  const local = new Set(threads);
  const inLocal = (ref: string) => {
    const kind = kindOf(ref);
    return kind === "entry" ? local.has(ref.slice(2, ref.lastIndexOf("#"))) : kind === "thread" && local.has(ref.slice(2));
  };
  const line = (id: string) => view.own.cameFrom(id).some(inLocal);
  return (id) => {
    const bare = id.trim().replace(/^general\//, "");
    if (inLocal(bare)) return true;
    if (kindOf(bare) === "line") return line(bare);
    if (kindOf(bare) !== "page") return false;
    // A page all of whose lines are kept out was made in such a thread: its title and summary are its words too.
    const lines = view.own.get(bare, { raw: true })?.lines ?? [];
    return lines.length > 0 && lines.every((l) => line(l.id));
  };
}

/** Hidden by any of them. */
export function hiddenBy(...hides: (((id: string) => boolean) | undefined)[]): ((id: string) => boolean) | undefined {
  const all = hides.filter((h): h is (id: string) => boolean => !!h);
  return all.length > 1 ? (id) => all.some((h) => h(id)) : all[0];
}

/** searchView, minus what the thread must not see. */
export function search(at: Scope, query: string, opts: Omit<SearchOptions, "areas">, hide?: (id: string) => boolean): Hit[] {
  if (!hide) return searchView(at, query, opts);
  const limit = opts.limit ?? 8;
  return searchView(at, query, { ...opts, hide, limit: limit * 4 }).filter((h) => !hide(h.id)).slice(0, limit);
}

/** A hit with where a past message was said: its thread's title and, for a short one, the message it answered. */
export interface Recalled extends Hit {
  thread?: string;
  answered?: { role: "user" | "assistant"; text: string };
}

/** A message this short, not a question, is a reply ("Yes, it is completely clean.") that means nothing without what it answered. */
const SHORT_SAID = 120;
/** How much of the answered message comes along: its end, where a question usually is. */
const ANSWERED_CHARS = 200;

/**
 * Past messages among the hits, given their thread's title and, when short, what they answered, so a reply from
 * another conversation isn't read as being about this one. A thread the scope doesn't hold adds nothing.
 */
export function inContext(at: Scope, hits: Hit[], hide?: (id: string) => boolean): Recalled[] {
  return hits.map((h) => {
    if (h.kind !== "entry") return h;
    const found = resolve(at, h.id);
    const thread = found && /^e:(.+)#\d+$/.exec(found.id)?.[1];
    if (!found || !thread) return h;
    const title = found.store.getThread(thread)?.title?.replace(/\s+/g, " ").trim();
    // A question opens its own topic; a short answer needs what it answered.
    const reply = h.snippet.length <= SHORT_SAID && !h.snippet.startsWith("…") && !h.snippet.endsWith("…") && !h.snippet.endsWith("?");
    const before = reply ? found.store.answered(found.id) : undefined;
    const answered = before && !hide?.(found.prefix + before.id) ? { role: before.role, text: tail(before.text, ANSWERED_CHARS) } : undefined;
    return { ...h, ...(title ? { thread: title } : {}), ...(answered ? { answered } : {}) };
  });
}

function tail(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `…${flat.slice(flat.length - max).trimStart()}`;
}

/**
 * One hit of the `recall` tool: `[l:…] (line on [p:bike] "The bike", 2026-10-12, added by Sam) snippet`, or
 * `[e:…] (entry by Ada, 2026-10-12, thread "Fixing the bike") snippet (replying to you: "…")`. A message says who
 * said it, so hits from different speakers don't blend.
 */
export function formatHit(h: Recalled, user: MemoryContext["user"]): string {
  const kind = h.kind === "entry" ? (h.origin === "user" ? `entry by ${user.profile.displayName}` : h.origin === "lyrica" ? "entry by you" : "tool result")
    : h.kind === "line" && h.page ? `line on [${h.page}] "${h.title ?? ""}"` : h.kind;
  const labels = [kind, h.at?.slice(0, 10), h.thread && `thread "${h.thread}"`, authorLabel(h.author, user)].filter(Boolean);
  const answered = h.answered && ` (replying to ${h.answered.role === "assistant" ? "you" : user.profile.displayName}: "${h.answered.text}")`;
  return `[${h.id}] (${labels.join(", ")}) ${h.snippet}${answered ?? ""}`;
}

function authorLabel(author: string | undefined, user: MemoryContext["user"]): string | undefined {
  if (!author?.startsWith("user:")) return undefined;
  return `added by ${author === `user:${user.id}` ? user.profile.displayName : "a user"}`;
}

/**
 * A memory or a stretch of a past thread, as `read_memory` shows it, with the ID it was found under (`general/…` when
 * the thread's own pool didn't hold the bare ID); no ID when nothing was found, or it is outside the thread's scope.
 */
export function readMemory(view: PoolView, asked: string, ctx: Pick<MemoryContext, "threadId" | "user" | "hide" | "scope">, page?: "back" | "on"): { id?: string; text: string } {
  const at = scopeFor(view, ctx);
  const { id, found } = readAnywhere(at, asked.trim(), ctx.threadId, page);
  const text = found && !ctx.hide?.(id) ? shown(at, id, found, ctx) : undefined;
  return text ? { id, text } : { text: `Nothing found for ${asked}.` };
}

function shown(at: Scope, id: string, found: NonNullable<ReturnType<typeof readView>>, ctx: Pick<MemoryContext, "user" | "hide">): string | undefined {
  // What is read from another pool keeps its prefix, so an ID copied from it opens again.
  const prefix = /^(?:general|private)\//.exec(id)?.[0] ?? "";
  if (found.entries) return found.entries.filter((e) => !ctx.hide?.(prefix + e.id)).map((e) => formatEntry({ ...e, id: prefix + e.id })).join("\n\n") || undefined;
  const item = found.item as Item;
  const line = (l: { id: string; text: string; author: string }) => `- [${prefix}${l.id}]${authorLabel(l.author, ctx.user) ? ` (${authorLabel(l.author, ctx.user)})` : ""} ${l.text}`;
  if (item.kind === "page") {
    const head = ["page", item.title, item.summary, `updated ${item.updatedAt.slice(0, 10)}`].filter(Boolean).join(", ");
    return [`[${id}] (${head})`, ...(item.lines ?? []).filter((l) => !ctx.hide?.(prefix + l.id)).map(line)].join("\n");
  }
  if (item.kind === "line") {
    // A line is read on its page, with the lines around it and where it came from.
    const { store } = resolve(at, id)!;
    const section = store.pageSection(item.id, 2);
    const from = (item.sources ?? []).filter((c) => !ctx.hide?.(prefix + c)).map((c) => prefix + c);
    return [
      `[${id}] (line on [${prefix}${item.page}] "${section?.title ?? ""}", ${[authorLabel(item.author, ctx.user), `updated ${item.updatedAt.slice(0, 10)}`].filter(Boolean).join(", ")})`,
      ...(section?.lines ?? []).filter((l) => !ctx.hide?.(prefix + l.id)).map(line),
      from.length ? `Came from: ${from.join(", ")}` : "",
    ].filter(Boolean).join("\n");
  }
  return `[${id}] (${item.kind}, updated ${item.updatedAt.slice(0, 10)})\n${item.text}`;
}

/**
 * `readView`, and for a bare ID the thread's own pool doesn't hold, the other pools its scope reads: recall shows a
 * general memory in a private thread as `general/…`, and a model often drops the prefix when it opens one. Only the
 * scope's own stores are tried, so this reaches nothing recall couldn't. The ID it was found under is returned.
 */
function readAnywhere(at: Scope, id: string, fromThread: string, page?: "back" | "on"): { id: string; found: ReturnType<typeof readView> } {
  const found = readView(at, id, fromThread, page);
  if (found || /^(?:general|private)\//.test(id)) return { id, found };
  for (const { prefix } of at.stores) {
    if (!prefix) continue;
    const there = readView(at, prefix + id, fromThread, page);
    if (there) return { id: prefix + id, found: there };
  }
  return { id, found };
}

/** One entry of a past thread, cut as `read_memory` cuts it. */
export function formatEntry(e: StoredEntry): string {
  const text = lookPointer(e.text) ?? (e.text.length > 1500 ? `${e.text.slice(0, 1500)}…` : e.text);
  return `[${e.id}] ${e.role} (${e.createdAt.slice(0, 16).replace("T", " ")}): ${text || "(no text)"}`;
}

/**
 * The first of this thread's stored entries still in the agent's context: entries
 * before it went into a compaction's summary. Undefined before any compaction.
 */
export function keptFrom(view: PoolView, branch: { type: string; firstKeptEntryId?: string }[], threadId: string): number | undefined {
  const compaction = branch.findLast((e) => e.type === "compaction");
  return compaction?.firstKeptEntryId ? view.own.entryNumber(threadId, compaction.firstKeptEntryId) : undefined;
}

/** The agent's pointer to what a compaction took out of context, in its prompt until the next one. */
export const earlierText = (threadId: string, kept: number) =>
  `This thread's messages before the summary are stored as e:${threadId}#1 to e:${threadId}#${kept - 1}. recall searches them; read_memory opens one with what was said around it, and pages back or on from it.`;
