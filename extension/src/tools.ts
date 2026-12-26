import { StringEnum } from "./string-enum.ts";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { ABOUT_USER, kindOf, MEMORY_TOOLS, projectSlug, wordsOnlyPools, type Author, type PoolView, type Scope } from "@lyrica/core";
import { Type } from "typebox";
import { countRecalls, scopeFor, formatHit, inContext, keptFrom, readMemory, nearCopy, sameLine, sameText, search, wordsOnlyNote, type MemoryContext, queryVectors } from "./memory.ts";
import { syncEntries } from "./record.ts";

// The Memory component's model-facing tools: remember, recall, read_memory.

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }], details: undefined });

/** The recall tool's guidelines, in every thread's prompt. */
export const RECALL_GUIDELINES = [
  "Memory about a thread's first message comes up by itself in <recall>, and again after a compaction; after that, nothing is looked up for you. Use recall whenever the conversation turns to something you may know about, and before saying you don't remember.",
  "A line marked \"added by\" a user is theirs: treat it as authoritative, and ask rather than contradict it.",
  "A memory that something doesn't work may be out of date: try it once before treating it as still broken, and correct the line if it works now.",
  "<recall> and WAKE are background: what the person asks in this conversation outranks what memory brings up. Answer what they said, and bring up other work or an earlier conversation only when their message is about it or they ask what's open. When they ask to drop a topic, agree in a few words that don't name it or anything from it, such as \"Sure, let's leave it there.\", and leave it, without reading memory about it, until they bring it back. A hit's date is when it was said or changed: don't guess a different one.",
];

/** The entry a remembered fact came from: the newest user message or non-memory tool result, never a memory tool's own result. */
function rememberSource(own: PoolView["own"], threadId: string): string | undefined {
  const page = own.entryPage(threadId, { limit: 30 }).entries;
  for (let i = page.length - 1; i >= 0; i--) {
    const e = page[i]!;
    const msg = (e.data as { type?: string; message?: { role?: string; toolName?: string } } | undefined)?.message;
    if (msg?.role === "user") return `e:${threadId}#${e.n}`;
    if (msg?.role === "toolResult" && !MEMORY_TOOLS.has(msg.toolName ?? "")) return `e:${threadId}#${e.n}`;
  }
  return own.lastEntry(threadId, ["user"])?.id;
}

/** One line to save: the `remember` tool's, and sleep's. */
export interface LineToSave { page: string; summary?: string; text: string; replaces?: string }

/**
 * Saves one line where `at` writes: on a page of its project, or outside projects. `page` is a page's ID there, or a
 * title: the page of that title, or a new one (which needs `summary`). A line the page already holds word for word is
 * not saved again; a correction (`replaces`) is, unless that line already reads exactly so. Returns what to tell the model; a refusal (a cap, a user's line) is thrown.
 */
export function saveLine(view: PoolView, at: Scope, line: LineToSave, by: { author: Author; thread?: string; source?: string; run?: string; hide?: (id: string) => boolean }): { id?: string; said: string } {
  const own = view.own;
  const area = at.project ?? null;
  const named = line.page.trim();
  let page: string | undefined;
  // An ID of another pool is never a title: a thread writes only its own pool.
  if (/^(?:general|private)\//.test(named)) throw new Error(`there is no page ${named} here: use a page from your page index, or give a title to make one`);
  if (at.project && named === `p:${projectSlug(at.project)}`) {
    // A project's main page is there to write on from the start.
    page = own.mainPage(at.project, by.author, by.run);
  } else if (!at.project && named === ABOUT_USER) {
    // So is the page about the user, outside a project.
    page = own.aboutPage(by.author, by.run);
  } else if (kindOf(named) === "page") {
    // A page outside where this thread writes is, to it, not there.
    const there = own.get(named, { raw: true });
    if (!there || (there.project ?? null) !== area) throw new Error(`there is no page ${named} here: use a page from your page index, or give a title to make one`);
    page = named;
  } else {
    // A page kept from this writer isn't in its index either: its title makes a page of its own.
    page = own.pageIndex([area]).find((p) => !by.hide?.(p.id) && p.title.trim().toLowerCase() === named.toLowerCase())?.id;
  }
  if (line.replaces) {
    // A line outside where this thread writes is, to it, not there: it can't be replaced from here.
    const old = own.get(line.replaces, { raw: true });
    const home = old?.kind === "line" && old.page ? own.get(old.page, { raw: true }) : undefined;
    if (!home || (home.project ?? null) !== area) throw new Error(`there is no line ${line.replaces} here to replace: save the line without replaces`);
    page ??= old!.page;
  }
  // As stored: a mention is its token, which reads the same as a written {user}.
  const lines = page ? own.get(page, { raw: true })?.lines ?? [] : [];
  // A correction may change only a symbol, a number's sign or a capital, which the looser match passes over.
  const same = line.replaces ? lines.find((l) => l.id === line.replaces && sameLine(l.text, line.text)) : lines.find((l) => sameText(l.text, line.text));
  if (same) return { said: `Already on [${page}] as [${same.id}], so not saved again.` };
  const near = line.replaces ? undefined : lines.find((l) => nearCopy(l.text, line.text));
  const id = own.atomic(() => {
    if (!page) {
      if (!named) throw new Error("say which page the line belongs on");
      if (!line.summary?.trim()) throw new Error(`there is no page "${named}" yet: to make it, give its summary too (one line saying what the page is about)`);
      page = own.createPage({ title: named, summary: line.summary, ...(at.project ? { project: at.project } : {}) }, by.author, by.run);
    }
    return own.addLine(page, line.text, { author: by.author, ...(by.thread ? { thread: by.thread } : {}), sources: by.source ? [by.source] : [], ...(line.replaces ? { replaces: line.replaces } : {}), ...(by.run ? { run: by.run } : {}) });
  });
  return { id, said: `Saved [${id}] on [${page}].${near ? ` It reads much like [${near.id}]: if it changes that line, save it again with replaces set to it.` : ""}` };
}

/** With `readOnly` (subagents), only recall and read_memory. `skill` reads a library skill's body for s:<name>. */
export function registerMemoryTools(pi: ExtensionAPI, view: PoolView, ctx: () => MemoryContext, opts: { readOnly?: boolean; skill?: (name: string) => string | undefined } = {}): void {
  if (!opts.readOnly) pi.registerTool({
    name: "remember",
    label: "Remember",
    description:
      "Save lines to memory. Memory is pages, one subject each, made of short lines; each line is one fact, preference or decision, on the page it belongs to. " +
      "Write {user} for the person you're talking with, and {user:obj}, {user:poss}, {user:poss-pro} or {user:refl} for their pronouns.",
    promptSnippet: "save lines to memory, several at once",
    promptGuidelines: [
      "Save with remember, without asking, what the person would otherwise have to tell you again: a preference, a decision and its reason, what was settled, a fact about them or their world. Before saving, look at your page index for the page it belongs on.",
      "Don't save what a repository already records (its code, its history, its docs, a fix that is committed), or what only matters in this conversation. Progress on work in flight stays in the thread: save what it settled.",
      `What the person is like, prefers, dislikes or cares about goes on ${ABOUT_USER}, the page about them, which every conversation outside a project starts with whole.`,
      "Credentials never go in memory.",
      "One fact per line, in a sentence or two. A line, a page and the page index each have a size: a save past one is refused and says what to merge or shorten, so do that rather than dropping the fact.",
      "To correct a line, save the corrected fact with replaces set to the old line's ID: it takes that line's place, and the old words stay in its history.",
      "A line that something doesn't work (a tool, a token, an access) says what failed and why, so a later fix can be told apart.",
      "When the user states how they want work done, write it as a fact about them ({user} prefers small pull requests), not as an order: an order reads later as a command that outranks what they ask then.",
      "Lines are Markdown: put paths, commands, settings and their values in backticks (`backup.sh` runs at `03:00`), with a space before and after each.",
      "In lines, write {user} for the person you're talking with, never their name, and {user:obj}, {user:poss}, {user:poss-pro}, {user:refl} for their pronouns. There is no subject pronoun form: write {user} where \"she\" or \"they\" would go.",
      "In lines, mention another conversation as [t:<id>] and a message in one as [e:<id>#<n>], never by its title: titles change, and the ID always shows the current one.",
    ],
    parameters: Type.Object({
      lines: Type.Array(Type.Object({
        page: Type.String({ description: "The page it belongs on: an ID from your page index (p:…), or a title for a new page." }),
        summary: Type.Optional(Type.String({ description: "For a new page only: one line saying what the page is about." })),
        text: Type.String({ description: "One fact, with {user} for the person you're talking with." }),
        replaces: Type.Optional(Type.String({ description: "The ID of the line (l:…) this one corrects." })),
      }), { minItems: 1 }),
    }),
    async execute(_id, params, _signal, _update, toolCtx) {
      const { threadId } = ctx();
      // The message that led here is in Pi's session but may not be stored yet.
      syncEntries(toolCtx.sessionManager, view.own, threadId);
      const source = rememberSource(view.own, threadId);
      const at = scopeFor(view, ctx());
      // Each line is saved or refused by itself: one over its size doesn't lose the others.
      return text(params.lines.map((line) => {
        try {
          return saveLine(view, at, line, { author: "lyrica", thread: threadId, source, hide: ctx().hide }).said;
        } catch (err) {
          return `Not saved (${line.text.slice(0, 40)}${line.text.length > 40 ? "…" : ""}): ${(err as Error).message}.`;
        }
      }).join("\n"));
    },
  });

  pi.registerTool({
    name: "recall",
    label: "Recall",
    description: "Search memory: the lines of your pages, and past conversations.",
    promptSnippet: "search memory",
    promptGuidelines: RECALL_GUIDELINES,
    parameters: Type.Object({
      query: Type.String({ description: "What to look for: words, or a question. Matches by words and by meaning." }),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 20 })),
    }),
    async execute(_id, params, _signal, _update, toolCtx) {
      const c = ctx();
      // This thread's entries that a compaction took out of context are found like any other conversation's.
      const keepBefore = toolCtx?.sessionManager ? keptFrom(view, toolCtx.sessionManager.getBranch(), c.threadId) : undefined;
      const at = scopeFor(view, c);
      const vectors = await queryVectors(c, params.query, at);
      const hits = search(at, params.query, { limit: params.limit ?? 8, excludeThread: c.threadId, keepBefore, vectors }, c.hide);
      countRecalls(view, hits.map((h) => h.id), "searched", c);
      c.reached?.(hits.map((h) => h.id));
      return text([hits.length ? inContext(at, hits, c.hide).map((h) => formatHit(h, c.user)).join("\n") : "Nothing found.", wordsOnlyNote(wordsOnlyPools(at, vectors), at.stores.map((s) => s.store.pool))].filter(Boolean).join("\n\n"));
    },
  });

  pi.registerTool({
    name: "read_memory",
    label: "Read memory",
    description: "Open a page or a line by ID, a skill (s:…), or read the conversation around an entry (e:…) or the start of a thread (t:…); page reads the messages just before or after an entry.",
    promptSnippet: "open a memory, or a past conversation, by its ID",
    promptGuidelines: ["Use read_memory with an ID from your page index, a citation or a recall hit to see the whole page, or what was said around a message."],
    parameters: Type.Object({
      id: Type.String({ description: "For example p:homelab, l:a1b2c3d4 or e:web/3f7a2c#41." }),
      page: Type.Optional(StringEnum(["back", "on"] as const, { description: "With an entry (e:…): the nine messages just before it, or just after it." })),
    }),
    async execute(_id, params) {
      if (opts.skill && params.id.startsWith("s:")) return text(opts.skill(params.id.slice(2)) ?? `No skill ${params.id.slice(2)}.`);
      const c = ctx(), read = readMemory(view, params.id, c, params.page);
      if (!params.page && read.id) countRecalls(view, [read.id], "opened", c);
      if (read.id) c.reached?.([read.id, ...(read.lines ?? [])]);
      return text(read.text);
    },
  });
}
