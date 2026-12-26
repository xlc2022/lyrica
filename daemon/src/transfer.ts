import { createHash, randomBytes } from "node:crypto";
import { Readable, type Writable } from "node:stream";
import { createGunzip, createGzip } from "node:zlib";
import {
  BUNDLE_FORMAT, BUNDLE_THREADS, bundleThreads, conversationEntries, exportBundle, exportMemories, importBundle, importMemories, PERMISSION_MODES,
  type BundleContents, type BundledArtifact, type BundledEntry, type BundledFiles, type BundledThread, type BundleImport, type CommandRule, type OwnerView, type PermissionMode, type Pool, type Thread,
  stricterMode, type ThreadRecord, type User,
} from "@lyrica/core";
import { localOnlyWords } from "@lyrica/extension";
import type * as Api from "./api.ts";
import { HttpError } from "./http.ts";
import { BUILD, type Lyricad } from "./lyricad.ts";
import { toMessages } from "./messages.ts";

// Thread and project export and import (docs/daemon.md,
// "Export and import of threads and projects"). A thread leaves as Markdown, the
// conversation alone, or as a Lyrica file: gzip-compressed JSON Lines that
// carry the thread or project whole (its threads, entries, memories,
// settings, artifacts and files). Both are built in memory and streamed to
// the browser; an import is read as a stream into the encrypted stores and
// the encrypted home. Nothing here writes a plain file or logs any text.

/** The most one line of a file may hold once unpacked: an artifact version is at most 16 MiB, base64 twice over. */
const LINE_LIMIT = 64 * 1024 * 1024;
/** The most a file's records (everything but its files) may hold once unpacked: they wait in memory for the one transaction. */
const RECORDS_LIMIT = 256 * 1024 * 1024;
/** The most a file's files may hold once unpacked. */
const FILES_LIMIT = 64 * 1024 * 1024 * 1024;
/** How long an import waits for more of its file: past it, the sender is gone. */
const IDLE_MS = 120_000;
/** The bytes of a thread's files one line carries. */
const CHUNK = 256 * 1024;

/** What a thread has outside its pool, in the user's settings: carried beside its row. */
interface ThreadMore {
  /** Kept off cloud models (a general thread's switch; a private thread always is). */
  localOnly: boolean;
  /** It works in a folder of its own, rather than its parent's. */
  ownFolder: boolean;
  pinned?: boolean;
  /** A project's thread: resolved, and the entry of the project chat it hangs at. */
  resolved?: boolean;
  anchor?: number;
  settings: { internet: boolean | null; services: boolean | null; hosts: string[] | null; uploads: boolean | null; pageReader: boolean | null; mullvad: boolean | null; mode: PermissionMode; webSearch: boolean; images: boolean };
  /** A project's own settings; its model, pause and drafts stay behind. */
  project?: { watch: boolean; checkIn: boolean; askFirst: boolean; starts?: number; commandRules: CommandRule[]; checks: string[] };
}

type Line =
  | ({ t: "lyrica" } & Api.LyricaFileHeader)
  | ({ t: "thread"; more: ThreadMore } & ThreadRecord)
  | { t: "entry"; thread: string; entry: BundledEntry }
  | { t: "memories"; markdown: string; count: number }
  | { t: "artifact"; artifact: Omit<BundledArtifact, "versions"> }
  | { t: "version"; artifact: string; n: number; author: string; createdAt: string; bytes: string; built?: string }
  | { t: "files"; thread: string; dir: BundledFiles["dir"] }
  | { t: "chunk"; data: string }
  | { t: "files-end" }
  | { t: "end"; lines: number; sha256: string };

const services = (d: Lyricad) => d.services!;
const owner = <T>(d: Lyricad, user: User, fn: (o: OwnerView) => T): T => {
  const o = services(d).memory.openOwnerView(user.id);
  try { return fn(o); } finally { o.close(); }
};
const fileName = (title: string | undefined, ext: string) => `${[...(title ?? "").replace(/[\\/:*?"<>|\x00-\x1f]+/g, " ").replace(/\s+/g, " ").trim()].slice(0, 80).join("") || "Untitled"}.${ext}`;
const isMessage = (e: BundledEntry) => e.role === "user" || e.role === "assistant";

// --- Markdown ---

/** One line for a tool the agent used: what a reader needs, never its arguments or its output. */
const TOOL_WORDS: Record<string, string> = {
  bash: "Ran a command", read: "Read a file", write: "Wrote a file", edit: "Edited a file", web_search: "Searched the web", web_fetch: "Read a web page", browse: "Used the browser",
  image: "Made an image", look: "Looked at an image", delegate: "Handed work to a subagent", threads: "Worked with other threads", page: "Published a page", ask: "Asked a question",
};

/**
 * A thread as Markdown: the conversation alone, as a share sends it (the agent's thinking, its per-turn context, memory
 * lookups and citations stay behind), each message under who spoke and when, the agent's tools as one line each, and
 * images, clips and artifacts by name.
 */
export function threadMarkdown(d: Lyricad, user: User, pool: Pool, threadId: string, at = new Date()): Api.ThreadMarkdown {
  const name = d.name();
  return owner(d, user, (o) => {
    const store = o[pool];
    const thread = store.getThread(threadId);
    if (!thread) throw new HttpError(404, "no such thread");
    const entries = conversationEntries(store.wholeEntries(threadId)).map((e, i) => ({ n: i + 1, data: e.data, createdAt: e.createdAt }));
    const out = [`# ${thread.title ?? "Untitled"}`, "", `Exported ${at.toISOString().slice(0, 10)}`];
    for (const m of toMessages(threadId, pool, entries)) {
      const lines: string[] = [];
      for (const p of m.parts) {
        if (p.type === "text" && p.text.trim()) lines.push(p.text.trim());
        else if (p.type === "tool") lines.push(`*${TOOL_WORDS[p.name] ?? `Used ${p.name}`}*`);
        else if (p.type === "image") lines.push(...p.paths.map((path) => `*Image: ${path.split("/").pop()}*`));
        else if (p.type === "video") lines.push(`*Clip: ${p.path.split("/").pop()}*`);
        else if (p.type === "artifact") lines.push(`*Artifact: ${p.title}*`);
        else if (p.type === "delegation" && p.text.trim()) lines.push(p.text.trim());
        else if (p.type === "compacted") lines.push("*Earlier messages were summarized here.*");
      }
      if (!lines.length) continue;
      const who = m.role === "user" ? (m.from?.kind === "user" ? m.from.name : m.from ? name : "You") : m.role === "assistant" ? name : "Note";
      out.push("", `## ${who} · ${m.createdAt.slice(0, 16).replace("T", " ")} UTC`, "", lines.join("\n\n"));
    }
    return { name: fileName(thread.title, "md"), markdown: `${out.join("\n")}\n` };
  });
}

// --- Export ---

/** `root`: the thread the file is of. Its parent stays behind, so it carries what applies to it now, its family's limits included. */
function moreOf(d: Lyricad, user: User, pool: Pool, t: Thread, o: OwnerView, root: boolean): ThreadMore {
  const s = services(d), ws = s.workspace.settings(user.id);
  const w = root && t.parent ? { ...ws.effective(t.id), ...ws.network(t.id, pool) } : ws.thread(t.id);
  const row = !!t.child && !!t.parent && !!o[pool].getThread(t.parent)?.project;
  const anchor = row ? s.children.anchorOf(user.id, pool, t.id) : undefined;
  const p = t.project ? s.projects.settings(user.id, pool, t.id) : undefined;
  return {
    localOnly: s.models.callContext(user.id, pool, t.id).localOnly,
    ownFolder: ws.folderThread(t.id) === t.id,
    ...(s.projects.pinned(user.id).has(`${pool}/${t.id}`) ? { pinned: true } : {}),
    ...(row && s.children.resolved(user.id, pool, t.id) ? { resolved: true } : {}), ...(anchor !== undefined ? { anchor } : {}),
    settings: {
      internet: w.internet, services: w.services, hosts: w.hosts, uploads: w.uploads ?? null, pageReader: w.pageReader ?? null, mullvad: w.mullvad ?? null,
      // Bypass is each server's own to allow: the file carries Auto instead.
      mode: w.mode === "bypass" ? "auto" : w.mode, webSearch: w.webSearch, images: w.images,
    },
    ...(p ? { project: {
      watch: p.watch, checkIn: p.checkIn, askFirst: p.askFirst, ...(p.starts ? { starts: p.starts } : {}),
      commandRules: ws.commandRules(pool, t.id), checks: ws.checks(pool, t.id),
    } } : {}),
  };
}

const UNREADABLE = () => new HttpError(409, "Files unreadable now. Export without Files.");

interface Gathered { header: Api.LyricaFileHeader; contents: BundleContents; more: Map<string, ThreadMore>; files: { thread: string; part: BundledFiles }[] }

/** What a file of the thread would hold, and how large: the dialog's numbers, and the export's start. */
async function gather(d: Lyricad, user: User, pool: Pool, threadId: string, opts: Api.ThreadExportOptions, folders = opts.files): Promise<Gathered> {
  const s = services(d);
  if (folders && !s.workspace.homeMounted(user.id)) throw UNREADABLE();
  const g = owner(d, user, (o) => {
    if (!o[pool].getThread(threadId)) throw new HttpError(404, "no such thread");
    let contents: ReturnType<typeof exportBundle>;
    try { contents = exportBundle(o, pool, threadId, { children: opts.children, memories: opts.memories, artifacts: opts.files }); } catch (err) { throw new HttpError(400, (err as Error).message); }
    const more = new Map(contents.threads.map((r) => [r.thread.id, moreOf(d, user, pool, o[pool].getThread(r.thread.id)!, o, r.thread.id === threadId)]));
    // Without memories the messages are numbered again: a thread hangs under the same one in the file.
    for (const { thread } of contents.threads) {
      const m = more.get(thread.id)!;
      if (m.anchor === undefined || thread.id === threadId || !thread.parent) continue;
      m.anchor = contents.renumbered(thread.parent, m.anchor);
      if (m.anchor === undefined) delete m.anchor;
    }
    const mentioned = new Map(folders ? contents.threads.map((r) => [r.thread.id, o[pool].pathsMentioned(r.thread.id)]) : []);
    return { contents, more, mentioned };
  });
  const ids = new Set(g.contents.threads.map((r) => r.thread.id));
  const files = folders
    ? g.contents.threads.flatMap((r) => s.workspace.bundleFiles({ userId: user.id, pool, threadId: r.thread.id }, g.mentioned.get(r.thread.id) ?? [], (id) => ids.has(id)).map((part) => ({ thread: r.thread.id, part })))
    : [];
  let bytes = 0;
  for (const f of files) bytes += await f.part.size();
  for (const a of g.contents.artifacts ?? []) for (const v of a.versions) bytes += v.bytes.length;
  const root = g.contents.threads[0]!.thread;
  const header: Api.LyricaFileHeader = {
    format: BUNDLE_FORMAT, kind: root.project ? "project" : "thread", pool, root: root.id, ...(root.title ? { title: root.title } : {}), whole: opts.memories,
    localOnly: g.more.get(root.id)!.localOnly, exportedAt: new Date().toISOString(), user: user.id, version: BUILD.version ?? "0",
    threads: g.contents.threads.length, messages: [...g.contents.entries.values()].reduce((n, list) => n + list.filter(isMessage).length, 0),
    memories: g.contents.memories?.count ?? 0, artifacts: g.contents.artifacts?.length ?? 0, bytes,
  };
  return { header, contents: g.contents, more: g.more, files };
}

/** The counts Export dialogs wait on, by user, pool and thread: what GET …/export/counting answers while one runs. */
const counting = new Map<string, Api.ThreadExportCounting>();
const countKey = (user: User, pool: Pool, threadId: string) => `${user.id}\0${pool}\0${threadId}`;

/** GET …/export/counting: how far the Export dialog's count is, while it runs. */
export function exportCounting(user: User, pool: Pool, threadId: string): Api.ThreadExportCounting {
  const now = counting.get(countKey(user, pool, threadId));
  if (!now) throw new HttpError(404, "nothing is being counted");
  return { ...now };
}

/**
 * GET …/export: what the Export dialog shows before anything is sent. It reads no messages: the threads, the
 * memories, then each thread's artifacts and files in turn, giving the event loop back between threads so the
 * dialog's GET …/export/counting is answered.
 */
export async function exportInfo(d: Lyricad, user: User, pool: Pool, threadId: string): Promise<Api.ThreadExportInfo> {
  const s = services(d);
  // With the home workspace not mounted (a failed mount) the rest still exports: its folders are left uncounted.
  const files = s.workspace.homeMounted(user.id);
  const first = owner(d, user, (o) => {
    const root = o[pool].getThread(threadId);
    if (!root) throw new HttpError(404, "no such thread");
    let threads: Thread[];
    try { threads = bundleThreads(o[pool], threadId, { children: true }); } catch (err) { throw new HttpError(400, (err as Error).message); }
    return {
      // The dialog counts a thread's lines, or a project's pages.
      kind: (root.project ? "project" : "thread") as Api.ThreadExportInfo["kind"], ids: threads.map((t) => t.id),
      memories: root.project ? o[pool].pageIndex([root.id]).length : o[pool].linesFrom(threads.map((t) => t.id)).length,
      children: o[pool].listThreads({ includeHidden: true, parent: threadId, children: true }).length,
    };
  });
  const key = countKey(user, pool, threadId);
  const progress: Api.ThreadExportCounting = { done: 0, of: first.ids.length };
  counting.set(key, progress);
  try {
    const covered = new Set(first.ids);
    let bytes = 0;
    for (const id of first.ids) {
      await new Promise((resolve) => setImmediate(resolve));
      const { artifacts, mentioned } = owner(d, user, (o) => ({ artifacts: o[pool].artifacts.bundledBytes(id), mentioned: files ? o[pool].pathsMentioned(id) : [] }));
      bytes += artifacts;
      if (files) for (const part of s.workspace.bundleFiles({ userId: user.id, pool, threadId: id }, mentioned, (x) => covered.has(x))) bytes += await part.size();
      progress.done++;
    }
    const localOnly = s.models.callContext(user.id, pool, threadId).localOnly;
    return { kind: first.kind, private: pool === "private", localOnly, children: first.children, memories: first.memories, files, bytes };
  } finally {
    if (counting.get(key) === progress) counting.delete(key);
  }
}

/** The file's lines before its files. */
function* recordLines(g: Gathered): Generator<Line> {
  yield { t: "lyrica", ...g.header };
  for (const r of g.contents.threads) yield { t: "thread", ...r, more: g.more.get(r.thread.id)! };
  for (const [thread, entries] of g.contents.entries) for (const entry of entries) yield { t: "entry", thread, entry };
  if (g.contents.memories) yield { t: "memories", ...g.contents.memories };
  for (const { versions, ...artifact } of g.contents.artifacts ?? []) {
    yield { t: "artifact", artifact };
    for (const v of versions) yield { t: "version", artifact: artifact.id, n: v.n, author: v.author, createdAt: v.createdAt, bytes: v.bytes.toString("base64"), ...(v.built ? { built: v.built.toString("base64") } : {}) };
  }
}

/** Refuses a file whose records are more than an import takes (`RECORDS_LIMIT`), so none is saved that can't be read again. */
async function checkRecords(g: Gathered): Promise<void> {
  let bytes = 0, turn = 0;
  for (const line of recordLines(g)) {
    if ((bytes += Buffer.byteLength(JSON.stringify(line)) + 1) > RECORDS_LIMIT) {
      throw new HttpError(413, "Too large: a Lyrica file holds at most 256 MiB of messages and artifacts. Export without Files, or one thread at a time.");
    }
    // The event loop's turn now and then: a file at the limit takes about a second to count.
    if (bytes - turn > 4 * 1024 * 1024) { turn = bytes; await new Promise((go) => setImmediate(go)); }
  }
}

async function* lines(g: Gathered): AsyncGenerator<Line> {
  yield* recordLines(g);
  for (const f of g.files) {
    yield { t: "files", thread: f.thread, dir: f.part.dir };
    const child = await f.part.read();
    const closed = new Promise<number | null>((resolve) => (child.exitCode !== null || child.signalCode !== null ? resolve(child.exitCode) : child.once("close", resolve)));
    try {
      for await (const buf of child.stdout as AsyncIterable<Buffer>) for (let i = 0; i < buf.length; i += CHUNK) yield { t: "chunk", data: buf.subarray(i, i + CHUNK).toString("base64") };
      if ((await closed) !== 0) throw new Error("reading the thread's files failed");
    } finally {
      child.kill("SIGKILL");
    }
    yield { t: "files-end" };
  }
}

/**
 * A thread or project as a Lyrica file, built as it streams: each record a line of JSON, the last one the count and
 * SHA-256 of all before it, so a reader refuses a file that was cut off; gzip over the whole.
 */
export async function lyricaFile(d: Lyricad, user: User, pool: Pool, threadId: string, opts: Api.ThreadExportOptions): Promise<{ name: string; stream: Readable }> {
  const g = await gather(d, user, pool, threadId, opts);
  await checkRecords(g);
  return { name: fileName(g.header.title, "lyrica"), stream: fileStream(lines(g)) };
}

/** Whether the export would be refused, asked before the browser starts a download that could only fail: throws what `lyricaFile` would. */
export async function checkLyricaFile(d: Lyricad, user: User, pool: Pool, threadId: string, opts: Api.ThreadExportOptions): Promise<void> {
  if (opts.files && !services(d).workspace.homeMounted(user.id)) throw UNREADABLE();
  await checkRecords(await gather(d, user, pool, threadId, opts, false));
}

/**
 * A pool's pages outside projects as a Lyrica file of pages only (kind `memory`): the header, then the pages as the
 * Memory format holds them. A project's pages travel in its own file.
 */
export function memoryLyricaFile(d: Lyricad, user: User, pool: Pool): { name: string; stream: Readable } {
  const exported = owner(d, user, (o) => exportMemories(o, o[pool].pageIndex([null]).map((p) => ({ pool, id: p.id }))));
  const header: Api.LyricaFileHeader = {
    format: BUNDLE_FORMAT, kind: "memory", pool, root: "", whole: true, localOnly: pool === "private", exportedAt: new Date().toISOString(), user: user.id,
    version: BUILD.version ?? "0", threads: 0, messages: 0, memories: exported.count, pages: exported.pages, artifacts: 0, bytes: 0,
  };
  async function* records(): AsyncGenerator<Line> {
    yield { t: "lyrica", ...header };
    if (exported.count) yield { t: "memories", markdown: exported.markdown, count: exported.count };
  }
  return { name: `${pool === "private" ? "Private" : "General"} memory ${header.exportedAt.slice(0, 10)}.lyrica`, stream: fileStream(records()) };
}

/** How many of a pool's lines outside projects are kept from cloud models now, as words of local-only threads: a file doesn't carry that. */
export function memoryExportInfo(d: Lyricad, user: User, pool: Pool): Api.MemoryExportInfo {
  const view = services(d).memory.openThreadView(user.id, pool);
  try {
    const local = localOnlyWords(view, services(d).models.localOnlyThreads(user.id));
    if (!local) return { localOnly: 0 };
    return { localOnly: view.own.pageIndex([null]).flatMap((p) => view.own.get(p.id, { raw: true })?.lines ?? []).filter((l) => local(l.id)).length };
  } finally { view.close(); }
}

/** Records as a Lyrica file: a line of JSON each, the last one the count and SHA-256 of all before it, gzip over the whole. */
function fileStream(records: AsyncIterable<Line>): Readable {
  const hash = createHash("sha256");
  let n = 0;
  async function* text() {
    for await (const line of records) {
      const s = `${JSON.stringify(line)}\n`;
      hash.update(s);
      n++;
      yield s;
    }
    yield `${JSON.stringify({ t: "end", lines: n, sha256: hash.digest("hex") } satisfies Line)}\n`;
  }
  const source = Readable.from(text());
  const gzip = createGzip();
  source.on("error", (err) => gzip.destroy(err));
  gzip.on("close", () => source.destroy());
  return source.pipe(gzip);
}

// --- Import ---

const cutOff = () => new HttpError(400, "File is cut off.");
const notOne = () => new HttpError(400, "Not a Lyrica file.");

/** The file's lines, unpacked and parsed one at a time, each with its exact text for the hash. A file that isn't gzip, or ends early, is refused in words. */
async function* parsed(body: Readable): AsyncGenerator<{ line: Line; text: Buffer }> {
  const gunzip = createGunzip();
  body.on("error", (err) => gunzip.destroy(err));
  body.pipe(gunzip);
  // Paused is this side's own work on what came so far, not a sender that stopped.
  let heard = Date.now();
  body.on("data", () => { heard = Date.now(); });
  const watch = setInterval(() => {
    if (body.isPaused()) heard = Date.now();
    else if (Date.now() - heard > IDLE_MS) gunzip.destroy(new HttpError(400, "Upload stopped before the end of the file."));
  }, IDLE_MS / 4);
  watch.unref();
  let held: Buffer[] = [], size = 0;
  try {
    for await (const buf of gunzip as AsyncIterable<Buffer>) {
      let from = 0;
      for (let nl = buf.indexOf(10, from); nl !== -1; nl = buf.indexOf(10, from)) {
        const text = held.length ? Buffer.concat([...held, buf.subarray(from, nl + 1)]) : buf.subarray(from, nl + 1);
        held = [];
        size = 0;
        from = nl + 1;
        let line: Line;
        try { line = JSON.parse(text.toString("utf8")) as Line; } catch { throw notOne(); }
        if (!line || typeof line !== "object" || typeof line.t !== "string") throw notOne();
        yield { line, text };
      }
      if (from < buf.length) {
        held.push(buf.subarray(from));
        size += buf.length - from;
        if (size > LINE_LIMIT) throw new HttpError(413, "A record in the file is too large.");
      }
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    // zlib's own errors: not gzip at all, or the stream ended early.
    throw (err as NodeJS.ErrnoException).code === "Z_BUF_ERROR" ? cutOff() : notOne();
  } finally {
    clearInterval(watch);
    body.unpipe(gunzip);
    gunzip.destroy();
  }
  if (held.length) throw cutOff();
}

const bool = (v: unknown) => v === true;
const optional = (v: unknown) => (v === true ? true : v === false ? false : null);

/** A thread record as the store takes it, whatever the file says: known fields only, each of its own type. */
function threadRecord(raw: Extract<Line, { t: "thread" }>): { record: ThreadRecord; more: ThreadMore } {
  const t = raw.thread ?? ({} as ThreadRecord["thread"]), m = raw.more ?? ({} as ThreadMore), w = m.settings ?? ({} as ThreadMore["settings"]);
  if (typeof t.id !== "string" || typeof t.createdAt !== "string") throw notOne();
  const mode = PERMISSION_MODES.includes(w.mode) && w.mode !== "bypass" ? w.mode : "auto";
  const p = t.project === true ? m.project : undefined;
  return {
    record: {
      thread: {
        id: t.id, interface: t.interface, ...(typeof t.parent === "string" ? { parent: t.parent } : {}), subagent: bool(t.subagent), child: bool(t.child), project: bool(t.project),
        ...(typeof t.title === "string" ? { title: t.title } : {}), hidden: bool(t.hidden), unlogged: bool(t.unlogged),
        cut: Number.isInteger(t.cut) ? t.cut : 0, createdAt: t.createdAt,
      },
      ...(Array.isArray(raw.steps) ? { steps: raw.steps } : {}),
      ...(typeof raw.instructions === "string" ? { instructions: raw.instructions } : {}),
    },
    more: {
      localOnly: bool(m.localOnly), ownFolder: bool(m.ownFolder), ...(m.pinned === true ? { pinned: true } : {}), ...(m.resolved === true ? { resolved: true } : {}),
      ...(Number.isInteger(m.anchor) ? { anchor: m.anchor } : {}),
      settings: {
        internet: optional(w.internet), services: optional(w.services), hosts: Array.isArray(w.hosts) ? w.hosts.filter((h): h is string => typeof h === "string").slice(0, 200) : null,
        uploads: optional(w.uploads), pageReader: optional(w.pageReader), mullvad: optional(w.mullvad), mode, webSearch: w.webSearch !== false, images: w.images !== false,
      },
      ...(p ? { project: {
        watch: p.watch !== false, checkIn: p.checkIn !== false, askFirst: bool(p.askFirst),
        ...(Number.isInteger(p.starts) && p.starts! >= 1 ? { starts: p.starts } : {}), commandRules: Array.isArray(p.commandRules) ? p.commandRules : [], checks: Array.isArray(p.checks) ? p.checks : [],
      } } : {}),
    },
  };
}

/** Which import a user has running, and its step: the dialog polls it (GET …/threads/import). */
const importing = new WeakMap<Lyricad, Map<string, Api.ThreadImporting>>();
export function importingOf(d: Lyricad): Map<string, Api.ThreadImporting> {
  let m = importing.get(d);
  if (!m) importing.set(d, (m = new Map()));
  return m;
}

/**
 * Imports a Lyrica file from the request's body into one of the user's pools. The records wait in memory until the
 * last line's count and hash have been checked, then go into the pool in one transaction; the files are unpacked
 * into the new threads' folders as they arrive, and removed again if anything is refused, so an import that fails
 * leaves nothing. A private file goes only to Private; each thread's local-only switch is set before its first
 * entry is stored, so no cloud model embeds or recalls its words on the way in.
 */
export async function importLyricaFile(d: Lyricad, user: User, body: Readable, opts: { pool?: Pool; memories: boolean }): Promise<{ pool: Pool; result: BundleImport; header: Api.LyricaFileHeader }> {
  const s = services(d);
  const progress = importingOf(d);
  if (progress.has(user.id)) throw new HttpError(409, "an import is already running");
  progress.set(user.id, { step: "reading" });
  const hash = createHash("sha256");
  let count = 0, records = 0, fileBytes = 0;
  let header: Api.LyricaFileHeader | undefined, pool: Pool | undefined;
  const threads: { record: ThreadRecord; more: ThreadMore }[] = [];
  const entries = new Map<string, BundledEntry[]>();
  const artifacts = new Map<string, BundledArtifact>();
  let memories: BundleContents["memories"];
  let ids: Map<string, string> | undefined, attachTo: string | undefined;
  let unpack: { stdin: Writable; done: Promise<void> } | undefined;
  const folders = new Set<string>();
  let stored = false, ended = false;

  /** Each thread's ID here: its own where no thread of either pool has it (folders and settings are named by ID alone), else a new one. */
  const assign = () => owner(d, user, (o) => {
    const taken = (id: string) => !!o.general.getThread(id) || !!o.private.getThread(id);
    const out = new Map<string, string>();
    for (const { record } of threads) {
      let id = record.thread.id;
      const iface = ["web", "cli", "matrix", "forum"].includes(record.thread.interface) ? record.thread.interface : "web";
      while (taken(id) || [...out.values()].includes(id) || !/^[a-z]+\/[0-9a-f]{8}$/.test(id)) id = `${iface}/${randomBytes(4).toString("hex")}`;
      out.set(record.thread.id, id);
    }
    // A project's thread exported on its own goes back into its project when that is here.
    const root = threads[0]!.record.thread;
    const parent = root.child && root.parent ? o[pool!].getThread(root.parent) : undefined;
    attachTo = parent?.project ? parent.id : undefined;
    return out;
  });

  try {
    for await (const { line, text } of parsed(body)) {
      if (ended) throw notOne();
      if (line.t === "end") {
        if (line.lines !== count || line.sha256 !== hash.digest("hex")) throw cutOff();
        ended = true;
        continue;
      }
      hash.update(text);
      count++;
      if (line.t === "chunk") {
        if (!unpack || typeof line.data !== "string") throw notOne();
        const bytes = Buffer.from(line.data, "base64");
        if ((fileBytes += bytes.length) > FILES_LIMIT) throw new HttpError(413, "Files in the export are too large.");
        if (!unpack.stdin.write(bytes)) await Promise.race([new Promise((go) => unpack!.stdin.once("drain", go)), unpack.done]);
        continue;
      }
      if ((records += text.length) > RECORDS_LIMIT) throw new HttpError(413, "File too large.");
      if (!header) {
        if (line.t !== "lyrica" || !Number.isInteger(line.format)) throw notOne();
        if (line.format > BUNDLE_FORMAT) throw new HttpError(400, "File from a newer release.");
        if (line.format < BUNDLE_FORMAT) throw new HttpError(400, "File from an older release.");
        if (line.pool !== "general" && line.pool !== "private") throw notOne();
        if (line.kind === "memory") throw new HttpError(400, "A memory file. Import it from the Memory page.");
        header = line;
        pool = opts.pool ?? line.pool;
        if (line.pool === "private" && pool !== "private") throw new HttpError(409, "A private thread is imported only into Private.");
        continue;
      }
      if (line.t === "thread") {
        if (ids) throw notOne();
        if (threads.length >= BUNDLE_THREADS) throw new HttpError(413, `A file holds at most ${BUNDLE_THREADS} threads.`);
        const t = threadRecord(line);
        if (threads.some((x) => x.record.thread.id === t.record.thread.id) || (threads.length && !threads.some((x) => x.record.thread.id === t.record.thread.parent))) throw notOne();
        threads.push(t);
        entries.set(t.record.thread.id, []);
        continue;
      }
      if (!threads.length) throw notOne();
      ids ??= assign();
      if (line.t === "entry") {
        const list = entries.get(line.thread);
        if (!list || !line.entry || typeof line.entry !== "object") throw notOne();
        list.push(line.entry);
      } else if (line.t === "memories") {
        if (typeof line.markdown !== "string") throw notOne();
        memories = { markdown: line.markdown, count: Number(line.count) || 0 };
      } else if (line.t === "artifact") {
        const a = line.artifact;
        if (!a || typeof a.id !== "string" || !entries.has(a.thread)) throw notOne();
        artifacts.set(a.id, { ...a, versions: [] });
      } else if (line.t === "version") {
        const a = artifacts.get(line.artifact);
        if (!a || typeof line.bytes !== "string") throw notOne();
        a.versions.push({ n: line.n, author: line.author as "lyrica" | "user", createdAt: line.createdAt, bytes: Buffer.from(line.bytes, "base64"), ...(typeof line.built === "string" ? { built: Buffer.from(line.built, "base64") } : {}) });
      } else if (line.t === "files") {
        const id = ids.get(line.thread);
        if (unpack || !id || (line.dir !== "" && line.dir !== "shared")) throw notOne();
        progress.set(user.id, { step: "files" });
        folders.add(id);
        unpack = await s.workspace.unbundleFiles({ userId: user.id, pool: pool!, threadId: id }, line.dir);
      } else if (line.t === "files-end") {
        if (!unpack) throw notOne();
        unpack.stdin.end();
        try { await unpack.done; } catch (err) { throw new HttpError(400, (err as Error).message); }
        unpack = undefined;
      } else throw notOne();
    }
    // Threads with nothing in them yet have no line past their own.
    if (ended && threads.length) ids ??= assign();
    if (!ended || !header || !pool || !ids || unpack) throw cutOff();

    progress.set(user.id, { step: "messages" });
    // Yields first, so the dialog's next look sees this step before the store holds lyricad for it.
    await new Promise((go) => setImmediate(go));
    const idOf = (was: string) => ids!.get(was)!;
    // Local-only is set before the entries exist. A thread and all under it share its switch (docs/contracts.md, Local-only
    // threads), so one such thread in the file keeps the whole file off the cloud, and a local-only thread whose
    // project here isn't comes in as a thread of its own rather than loosening either.
    const local = threads.some((t) => t.more.localOnly);
    const here = !!attachTo && s.models.callContext(user.id, pool, attachTo).localOnly;
    if (local && !here) attachTo = undefined;
    if (local || here) for (const { record } of threads) s.models.setLocalOnly(user.id, pool, idOf(record.thread.id), true);
    let result: BundleImport;
    try {
      result = owner(d, user, (o) => importBundle(o, pool!, { threads: threads.map((t) => t.record), entries, ...(memories ? { memories } : {}), artifacts: [...artifacts.values()] },
        { ids: ids!, memories: opts.memories && header!.whole === true, author: `user:${user.id}`, ...(attachTo ? { attachTo } : {}) }));
    } catch (err) {
      throw err instanceof HttpError ? err : new HttpError(400, `File can't be imported: ${(err as Error).message}`);
    }
    stored = true;
    // Entries stored without memories were numbered again; the root's anchor is a message of the project it goes back into.
    for (const { record: { thread }, more } of threads.slice(1)) if (more.anchor !== undefined) more.anchor = result.renumbered(thread.parent!, more.anchor);
    settle(d, user, pool, threads, idOf, attachTo, folders);
    return { pool, result, header };
  } finally {
    progress.delete(user.id);
    if (unpack) { unpack.stdin.destroy(); await unpack.done.catch(() => {}); }
    if (!stored) {
      // Nothing was stored: the switches set ahead of it and the folders unpacked so far go again.
      for (const id of ids?.values() ?? []) { try { s.models.forgetThread(user.id, pool!, id); } catch { /* locked meanwhile */ } }
      for (const id of folders) await s.workspace.dropThreadFolder(user.id, id).catch(() => {});
    }
  }
}

/**
 * Imports a Lyrica file of pages only (kind `memory`) into one of the user's pools, through the owner view: each line
 * the user's, a page with the same title gaining only the lines it lacks (docs/memory.md, "Import"). The whole file
 * is checked (its count and hash) before anything is written. A private file goes only to Private.
 */
export async function importMemoryFile(d: Lyricad, user: User, body: Readable, opts: { pool?: Pool }): Promise<Api.MemoryImportResult> {
  const hash = createHash("sha256");
  let count = 0, records = 0, ended = false;
  let header: Api.LyricaFileHeader | undefined, markdown = "";
  for await (const { line, text } of parsed(body)) {
    if (ended) throw notOne();
    if (line.t === "end") {
      if (line.lines !== count || line.sha256 !== hash.digest("hex")) throw cutOff();
      ended = true;
      continue;
    }
    hash.update(text);
    count++;
    if ((records += text.length) > RECORDS_LIMIT) throw new HttpError(413, "File too large.");
    if (!header) {
      if (line.t !== "lyrica" || !Number.isInteger(line.format)) throw notOne();
      if (line.format > BUNDLE_FORMAT) throw new HttpError(400, "File from a newer release.");
      if (line.format < BUNDLE_FORMAT) throw new HttpError(400, "File from an older release.");
      if (line.pool !== "general" && line.pool !== "private") throw notOne();
      if (line.kind !== "memory") throw new HttpError(400, "Not a memory file. Import a thread or project from the thread list.");
      header = line;
      continue;
    }
    if (line.t !== "memories" || markdown || typeof line.markdown !== "string") throw notOne();
    markdown = line.markdown;
  }
  if (!ended || !header) throw cutOff();
  const pool = opts.pool ?? header.pool;
  if (header.pool === "private" && pool !== "private") throw new HttpError(409, "A private file is imported only into Private.");
  if (!markdown) return { imported: [], lines: 0, duplicates: 0, renamed: 0, linksKept: 0, linksWorded: 0, skipped: 0 };
  try {
    return owner(d, user, (o) => importMemories(o, [{ name: "", text: markdown }], { pool, author: `user:${user.id}` }));
  } catch (err) {
    throw err instanceof HttpError ? err : new HttpError(400, `File can't be imported: ${(err as Error).message}`);
  }
}

/**
 * What an imported thread has outside its pool: its workspace switches (a daughter's are its parent's or stricter;
 * no folder on the host, machine, repository, MCP server or Bypass comes with a file), its place and state in its
 * project, its pin and a project's settings. The threads are stored by now, so a setting this server refuses is
 * left at its default rather than failing the import.
 */
function settle(d: Lyricad, user: User, pool: Pool, threads: { record: ThreadRecord; more: ThreadMore }[], idOf: (was: string) => string, attachTo: string | undefined, unpacked: ReadonlySet<string>): void {
  const s = services(d), ws = s.workspace.settings(user.id);
  const attempt = (fn: () => void) => { try { fn(); } catch (err) { d.log(`an imported thread's setting was left at its default: ${(err as Error).name}`); } };
  threads.forEach(({ record, more }, i) => {
    const t = record.thread, id = idOf(t.id);
    const parent = i === 0 ? attachTo : idOf(t.parent ?? "");
    const w = more.settings;
    if (parent) {
      attempt(() => ws.inheritSettings(parent, id, pool, {}));
      // Only what narrows: a switch the file has off (Page reader and Mullvad narrow by being on), the hosts both have, the stricter mode.
      const { hosts } = ws.network(parent, pool);
      attempt(() => ws.setThread(id, pool, {
        ...(w.internet === false ? { internet: false } : {}), ...(w.services === false ? { services: false } : {}), ...(w.uploads === false ? { uploads: false } : {}),
        ...(w.hosts ? { hosts: hosts.filter((h) => w.hosts!.includes(h)) } : {}), ...(w.pageReader ? { pageReader: true } : {}), ...(w.mullvad ? { mullvad: true } : {}),
        ...(w.webSearch ? {} : { webSearch: false }), ...(w.images ? {} : { images: false }), mode: stricterMode(w.mode, ws.effective(parent).mode),
      }));
      attempt(() => s.models.inheritContext(s.models.callContext(user.id, pool, parent), id));
      // Files that came for it were unpacked into a folder of its own: a thread going back into its project keeps that
      // folder, or it would work in the project's and never see them.
      if (more.ownFolder || unpacked.has(id)) attempt(() => ws.setThreadWork(id, { base: true, worktrees: [] }));
      if (!t.subagent) {
        attempt(() => s.children.adopt(user.id, pool, id, parent, more.anchor));
        if (more.resolved) attempt(() => void s.children.setResolved(user.id, pool, id, true));
      }
    } else {
      attempt(() => ws.startThread(id, pool));
      attempt(() => ws.setThread(id, pool, { internet: w.internet, services: w.services, hosts: w.hosts, uploads: w.uploads, pageReader: w.pageReader, mullvad: w.mullvad, mode: w.mode, webSearch: w.webSearch, images: w.images }));
    }
    if (more.pinned) attempt(() => s.projects.pin(user.id, pool, id, true));
    const p = more.project;
    if (p && !parent) {
      attempt(() => s.projects.set(user.id, pool, id, { watch: p.watch, checkIn: p.checkIn, askFirst: p.askFirst, ...(p.starts ? { starts: p.starts } : {}) }));
      attempt(() => ws.setCommandRules(pool, id, p.commandRules));
      attempt(() => ws.setChecks(pool, id, p.checks));
    }
  });
}
