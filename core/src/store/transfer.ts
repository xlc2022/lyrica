import type { Pool } from "../types/index.ts";
import type { OwnerView } from "./memory.ts";
import type { Author, Origin, PoolStore } from "./pool.ts";
import { citationsIn, firstLine, kindOf, splitId, type Kind } from "./refs.ts";

// Memory export and import (docs/memory.md, "Export and import"). An export
// is Markdown the browser downloads: each page under a header with its pool,
// ID, title and summary, then its lines, one per row, each with the messages
// it came from. Nothing here touches the disk. An import adds each page's
// lines to the page of that ID, or makes the page; a line already there
// word for word is not written again. Lines are written as the user's own,
// citing nothing, unless the same import brings their threads (a Lyrica file).

/** The first line of each page's header, with the format's version. */
const MARK = "lyrica: memory 2";
const BLOCK = /^---\r?\nlyrica: memory 2\r?\n/m;
/** A header of any version: one that is not this release's is refused, never read as plain rows. */
const ANY_BLOCK = /^---\r?\nlyrica: memory (\d+)/gm;
/** The most pages one import takes. */
export const IMPORT_LIMIT = 5000;

export interface MemoryRef { pool: Pool; id: string }

export interface Exported {
  /** A file name for the download. */
  name: string;
  markdown: string;
  /** Lines written. */
  count: number;
  /** Pages written. */
  pages: number;
  /** Selected memories that aren't pages or lines, or are gone. */
  skipped: number;
}

export interface ImportSource { name?: string; text: string }

export interface ImportResult {
  /** The pages that gained lines, or were made. */
  imported: MemoryRef[];
  /** Lines written. */
  lines: number;
  /** Lines already there, word for word, and not written again. */
  duplicates: number;
  /** Pages imported under another ID because theirs was taken by a page of another project. */
  renamed: number;
  /** Links that still resolve, kept as links. */
  linksKept: number;
  /** Links to memories that aren't there, or that the pool can't cite, written as words. */
  linksWorded: number;
  /** Blocks that aren't pages, have no lines, or belong to a project that isn't here. */
  skipped: number;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const day = (iso: string) => { const d = new Date(iso); return Number.isNaN(d.getTime()) ? "" : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`; };
const quoted = (s: string) => `“${s}”`;
const KIND_WORD: Record<Kind, string> = { line: "memory", page: "page", journal: "journal entry", wake: "WAKE", thread: "conversation", entry: "message" };

/** What a link points at, in words, from what the exporting install still has. */
function describe(store: PoolStore, id: string): string {
  const kind = kindOf(id);
  if (kind === "thread" || kind === "entry") {
    const thread = store.getThread(id.slice(2).replace(/#\d+$/, ""));
    if (!thread) return "a forgotten conversation";
    const at = kind === "entry" ? store.get(id)?.createdAt ?? thread.createdAt : thread.createdAt;
    const where = thread.title ? `the conversation ${quoted(store.portable(thread.title))}` : "a conversation";
    return `${kind === "entry" ? `a message in ${where}` : where}, ${day(at)}`;
  }
  const item = store.get(id, { raw: true });
  if (!item) return `a deleted ${KIND_WORD[kind ?? "line"]}`;
  if (kind === "page") return `the page ${quoted(store.portable(item.title || id.slice(2)))}`;
  if (kind === "wake") return "WAKE";
  if (kind === "journal") return `journal, ${day(item.createdAt)}`;
  return `a memory, ${day(item.createdAt)}: ${quoted(firstLine(store.portable(item.text), 80))}`;
}

/** Fields written as they are; the rest are JSON, so any title or summary reads back exactly. */
const BARE = new Set(["kind", "pool", "id", "origin", "created", "updated", "exported"]);
const header = (fields: [string, unknown][]) => ["---", MARK, ...fields.filter(([, v]) => v !== undefined && !(Array.isArray(v) && !v.length) && v !== "")
  .map(([k, v]) => (k === "cites" ? `cites:\n${Object.entries(v as Record<string, string>).map(([id, w]) => `  ${id}: ${JSON.stringify(w)}`).join("\n")}` : `${k}: ${BARE.has(k) ? String(v) : JSON.stringify(v)}`)), "---"].join("\n");

/** The end of a line's row: the messages it came from. Empty when it has none and its own words end as sources do. */
const SOURCES = / \[((?:e:[^\][,;\s]+#\d+)(?:, e:[^\][,;\s]+#\d+)*)?\]$/;

/** The selected pages (whole) and lines (each under its page's header) as one Markdown file. Other kinds are counted, not written. */
export function exportMemories(o: OwnerView, refs: MemoryRef[], at = new Date()): Exported {
  // Page → the lines picked from it; undefined for the whole page.
  const picked = new Map<string, { pool: Pool; page: string; lines?: Set<string> }>();
  let skipped = 0;
  for (const { pool, id } of refs) {
    const kind = kindOf(id);
    const item = kind === "page" || kind === "line" ? o[pool].get(id, { raw: true }) : undefined;
    if (!item) { skipped++; continue; }
    const page = kind === "page" ? id : item.page!;
    const key = `${pool}/${page}`;
    const had = picked.get(key);
    if (kind === "page") picked.set(key, { pool, page });
    else if (!had) picked.set(key, { pool, page, lines: new Set([id]) });
    else had.lines?.add(id);
  }
  const blocks: string[] = [];
  let count = 0, single = "";
  for (const { pool, page, lines } of picked.values()) {
    const store = o[pool];
    const item = store.get(page, { raw: true })!;
    const rows = (item.lines ?? []).filter((l) => !lines || lines.has(l.id));
    if (!rows.length) { skipped++; continue; }
    const cites: Record<string, string> = {};
    for (const l of rows) for (const ref of citationsIn(l.text, pool)) {
      const s = splitId(ref)!;
      cites[ref] = describe(o[s.pool ?? pool], s.id);
    }
    const title = store.portable(item.title ?? page.slice(2));
    blocks.push(`${header([
      ["kind", "page"], ["pool", pool], ["id", page], ["project", item.project], ["title", title], ["summary", item.summary && store.portable(item.summary)],
      ["origin", item.origin], ["user", !!item.user], ["created", item.createdAt], ["updated", item.updatedAt], ["exported", at.toISOString()], ["cites", Object.keys(cites).length ? cites : undefined],
    ])}\n\n${rows.map((l) => {
      const from = l.sources.filter((c) => /^e:/.test(c));
      const text = store.portable(l.text);
      return `- ${text}${from.length || SOURCES.test(text) ? ` [${from.join(", ")}]` : ""}${l.origin !== "user" && !l.user ? ` <${l.origin}>` : ""}`;
    }).join("\n")}\n`);
    count += rows.length;
    single = title;
  }
  const date = at.toISOString().slice(0, 10);
  const slug = single.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-+|-+$/g, "").slice(0, 60);
  const name = blocks.length === 1 && slug ? `${slug}.md` : `lyrica-memories-${date}.md`;
  return { name, markdown: blocks.join("\n"), count, pages: blocks.length, skipped };
}

interface ParsedLine { text: string; sources: string[]; origin?: Origin }
interface Parsed {
  pool?: Pool;
  id?: string;
  project?: string;
  title?: string;
  summary?: string;
  origin?: Origin;
  /** A user wrote or edited its title or summary. */
  user?: boolean;
  cites: Record<string, string>;
  lines: ParsedLine[];
}

const value = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return raw; } };
const str = (v: unknown) => (typeof v === "string" ? v : undefined);

/** One row of a page's body as a line: a leading "- " goes, trailing sources and who wrote it are read. */
function parseLine(row: string): ParsedLine | undefined {
  let text = row.trim();
  if (text.startsWith("- ") || text.startsWith("* ")) text = text.slice(2).trim();
  if (!text) return undefined;
  let origin: Origin | undefined;
  for (const o of ["lyrica", "sleep"] as const) if (text.endsWith(` <${o}>`)) { origin = o; text = text.slice(0, -o.length - 3); }
  const from = SOURCES.exec(text);
  if (from) text = text.slice(0, from.index);
  return { text, sources: from?.[1]?.split(", ") ?? [], ...(origin ? { origin } : {}) };
}

/** The pages in one file: each header block, or the whole file as one page (its rows the lines) when it has none. */
export function parseMemories(text: string, name?: string): Parsed[] {
  const clean = text.replace(/^\uFEFF/, "");
  for (const m of clean.matchAll(ANY_BLOCK)) if (m[1] !== "2") throw new Error(Number(m[1]) < 2 ? "File from an older release." : "File from a newer release.");
  const parts = clean.split(BLOCK);
  const rows = (body: string) => body.split(/\r?\n/).flatMap((r) => parseLine(r) ?? []);
  if (parts.length === 1) {
    const lines = rows(clean).map((l) => ({ text: l.text, sources: [] }));
    const title = name?.replace(/\.[a-z0-9]+$/i, "").trim();
    return lines.length ? [{ ...(title ? { title } : {}), cites: {}, lines }] : [];
  }
  const out: Parsed[] = [];
  for (const part of parts.slice(1)) {
    const end = /^---[ \t]*$/m.exec(part);
    if (!end) continue;
    const fields: Record<string, unknown> = {};
    const cites: Record<string, string> = {};
    let inCites = false;
    for (const line of part.slice(0, end.index).split(/\r?\n/)) {
      const cite = /^\s+(\S+):\s(.*)$/.exec(line);
      if (inCites && cite) { const w = str(value(cite[2]!)); if (w && splitId(cite[1]!)) cites[cite[1]!] = w; continue; }
      const m = /^([a-z]+):\s?(.*)$/.exec(line);
      if (!m) continue;
      inCites = m[1] === "cites";
      if (!inCites) fields[m[1]!] = value(m[2]!.trim());
    }
    if (fields.kind !== "page") { out.push({ cites: {}, lines: [] }); continue; }
    const origin = (["user", "lyrica", "sleep"] as const).find((o) => o === fields.origin);
    const pool = fields.pool === "general" || fields.pool === "private" ? fields.pool : undefined;
    out.push({
      ...(pool ? { pool } : {}), id: str(fields.id), project: str(fields.project), title: str(fields.title), summary: str(fields.summary), ...(origin ? { origin } : {}), user: fields.user !== false, cites,
      lines: rows(part.slice(end.index + end[0].length)),
    });
  }
  return out;
}

/** Whether `id` names something in `store`: a memory, a thread, or a logged message. */
function exists(store: PoolStore, id: string): boolean {
  return store.holds(id);
}

/**
 * Imports the pages in `sources` into the user's own pools: each to `pool`,
 * or the pool it was exported from (a file without headers goes to private,
 * as one page named after the file). A page's lines join the page of its ID
 * when that page is in the same project (or both outside projects), else a
 * new page; a project's page whose project isn't here is skipped, so nothing
 * of a project lands outside it. Every line is written as one the user
 * added, citing nothing, unless `keepOrigin`: a Lyrica file's pages and lines stay
 * the agent's, sleep's or the user's, and keep the messages they came from when
 * `arriving` says the same import brings those threads into the target pool
 * (`rename` respells the IDs of threads that arrive under another ID). The
 * caps hold: an import that would pass one is refused whole, saying which page.
 */
export function importMemories(o: OwnerView, sources: ImportSource[], opts: { pool?: Pool; author: Author; keepOrigin?: boolean; arriving?: (threadId: string) => boolean; rename?: (text: string) => string }): ImportResult {
  const items = sources.flatMap((s) => parseMemories(s.text, s.name));
  if (items.length > IMPORT_LIMIT) throw new Error(`an import takes at most ${IMPORT_LIMIT} pages`);
  const result: ImportResult = { imported: [], lines: 0, duplicates: 0, renamed: 0, linksKept: 0, linksWorded: 0, skipped: 0 };
  const rename = opts.rename ?? ((t: string) => t);
  const run = () => {
    // Every page is here before any line is written, so a link to one the file brings leads to it, under the ID it has now.
    const pages: { filed: Parsed; from: Pool; to: Pool; page: string; there: boolean }[] = [];
    const arrived = new Map<string, MemoryRef>();
    for (const filed of items) {
      if (!filed.lines.length) { result.skipped++; continue; }
      const to = opts.pool ?? filed.pool ?? "private";
      // Private memory goes only into Private, as a private thread does.
      if (filed.pool === "private" && to !== "private") throw new Error("A private page is imported only into Private.");
      const from = filed.pool ?? to;
      const store = o[to];
      // A project's page goes to that project, or the project its thread is in now; never outside one.
      let project: string | undefined;
      if (filed.project) {
        const thread = store.getThread(rename(filed.project));
        project = thread?.project ? thread.id : thread && store.projectFor(thread.id);
        if (!project) { result.skipped++; continue; }
      }
      // An ID edited by hand by someone who doesn't know the shape gets a fresh one.
      const was = filed.id && /^p:[a-z0-9][a-z0-9-]*$/.test(rename(filed.id)) ? rename(filed.id) : undefined;
      const there = was ? store.get(was, { raw: true }) : undefined;
      // The page with this ID in the same project, or else the one with the same title: it gets the lines it lacks.
      const titled = () => store.pageIndex([project ?? null]).map((p) => store.get(p.id, { raw: true })!).find((p) => filed.title !== undefined && store.portable(p.title ?? "") === filed.title);
      const same = (there && (there.project ?? undefined) === project ? there : undefined) ?? titled();
      const made = () => ({ title: filed.title ?? was?.slice(2) ?? "Imported", summary: filed.summary ?? "", ...(project ? { project } : {}), ...(was && !there ? { slug: was.slice(2) } : {}) });
      const page = same?.id ?? (opts.keepOrigin ? store.importPage(made(), opts.author, { origin: filed.origin, user: filed.user !== false }) : store.createPage(made(), opts.author));
      if (was && page !== was) result.renamed++;
      if (filed.id) arrived.set(`${from}/${rename(filed.id)}`, { pool: to, id: page });
      pages.push({ filed, from, to, page, there: !!same });
    }
    for (const { filed, from, to, page, there } of pages) {
      const store = o[to];
      const find = (ref: string): MemoryRef | undefined => {
        const s = splitId(ref);
        if (!s) return undefined;
        const pool = s.pool ?? from;
        const kind = kindOf(s.id);
        if (opts.arriving && (kind === "thread" || kind === "entry") && opts.arriving(s.id.slice(2).replace(/#\d+$/, ""))) return { pool: opts.pool ?? pool, id: s.id };
        return arrived.get(`${pool}/${s.id}`) ?? (exists(o[pool], s.id) ? { pool, id: s.id } : undefined);
      };
      const held = new Set((store.get(page, { raw: true })?.lines ?? []).map((l) => l.text));
      let added = 0;
      for (const line of filed.lines) {
        const text = relink({ text: rename(line.text), cites: Object.fromEntries(Object.entries(filed.cites).map(([k, v]) => [rename(k), v])) }, from, to, find, result);
        const sources = opts.keepOrigin ? line.sources.map(rename).filter((s) => to === (find(s)?.pool) && (opts.arriving?.(s.slice(2).replace(/#\d+$/, "")) || exists(store, s))) : [];
        const id = store.importLine(page, text, { author: opts.author, sources, ...(opts.keepOrigin && line.origin ? { origin: line.origin } : {}), skip: held });
        if (id) { added++; result.lines++; } else result.duplicates++;
      }
      if (added || !there) result.imported.push({ pool: to, id: page });
    }
  };
  // One transaction per pool written: a refused cap leaves nothing half imported.
  o.general.atomic(() => o.private.atomic(run));
  return result;
}

/**
 * The text with each link resolved for its new pool: kept (as `general/…`
 * from private), or, when the memory isn't here or sits in a pool this one
 * can't cite, replaced by words. Words from a private memory never land in a
 * general one.
 */
function relink(item: { text: string; cites: Record<string, string> }, from: Pool, to: Pool, find: (ref: string) => MemoryRef | undefined, result: ImportResult): string {
  return item.text.replace(/ ?(?<!\[)\[([^[\]]+)\](?!\])/g, (whole, inside: string) => {
    const parts = inside.split(/[,;]\s*/);
    if (!parts.every((p) => splitId(p))) return whole;
    const kept: string[] = [], words: string[] = [];
    for (const raw of parts) {
      const ref = raw.trim();
      const s = splitId(ref)!;
      const here = find(ref);
      const cited = here?.pool ?? s.pool ?? from;
      if (here && (here.pool === to || here.pool === "general")) {
        kept.push(here.pool === to ? here.id : `general/${here.id}`);
        result.linksKept++;
      } else if (cited === "private" && to === "general") {
        words.push(`a private ${KIND_WORD[kindOf(s.id) ?? "line"]}`);
        result.linksWorded++;
      } else {
        words.push(item.cites[ref] ?? `a ${KIND_WORD[kindOf(s.id) ?? "line"]} that isn't here`);
        result.linksWorded++;
      }
    }
    return `${kept.length ? ` [${kept.join(", ")}]` : ""}${words.length ? ` (from ${words.join("; from ")})` : ""}`;
  }).trim();
}
